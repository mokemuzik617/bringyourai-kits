// Weekly kit check: every project kit's source, at its pinned commit, still has a permissive LICENSE, installs and builds.
//   node check.mjs [sourceKey ...]
// A kit that fails here must not move its pin.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { sources: KIT_SOURCES } = JSON.parse(readFileSync(new URL('./kits.json', import.meta.url), 'utf8'));

// What "builds" means where the plain build script needs a live service or an app store.
const CHECK = {
  chatbot: ['npx', ['next', 'build']], // its build script runs database migrations first
  obytes: ['npx', ['tsc', '--noEmit']], // native builds run on Expo's servers
  saas: ['npx', ['tsc', '--noEmit']], // its pricing page reads the client's live Stripe prices while building
  payloadSite: ['npx', ['tsc', '--noEmit']], // next build reads pages from the client's database
  // The server builds with Medusa's own compiler; the storefront needs a live Medusa server to build.
  medusa: ['sh', ['-c', 'npx --yes pnpm@10 --filter @dtc/backend build && npx --yes pnpm@10 --filter @dtc/storefront exec tsc --noEmit']],
  slackBolt: ['npm', ['test']], // a plain Node app with no build step
  tauri: ['npx', ['tsc', '--noEmit']], // native builds need Rust and each system's toolchain
};
// Where upstream's lockfile trails its package.json (Phaser 4 bump): install from the ranges, as the client would.
const LOOSE_INSTALL = new Set(['phaser']);
// Placeholder settings a build reads; no real service is reached.
const ENV = {
  saas: { POSTGRES_URL: 'postgres://kit:kit@127.0.0.1:5432/kit', STRIPE_SECRET_KEY: 'sk_test_kitcheck', STRIPE_WEBHOOK_SECRET: 'whsec_kitcheck', BASE_URL: 'http://localhost:3000', AUTH_SECRET: 'kit-check-only-not-a-secret' },
  chatbot: { POSTGRES_URL: 'postgres://kit:kit@127.0.0.1:5432/kit', AUTH_SECRET: 'kit-check-only-not-a-secret' },
};
const LICENSE_OK = { MIT: /MIT License|Permission is hereby granted, free of charge/i, 'Apache-2.0': /Apache License[\s\S]*Version 2\.0/i, 'BSD-2-Clause': /Redistribution and use in source and binary forms/i, 'BSD-3-Clause': /Redistribution and use in source and binary forms/i, ISC: /ISC License|Permission to use, copy, modify, and\/or distribute/i,
  'OSL-3.0': /Open Software License/i };
/** Which GNU license a text is under: the first GNU license it names, and the version right after that name. A plain
 *  "GNU General Public License" match is not enough, because the GPL text itself names the Affero and Lesser licenses
 *  (and an Affero text names the GPL). The Affero license only ever had a GNU version 3. */
function gnuLicense(text) {
  const m = /GNU\s+(Affero\s+|Lesser\s+|Library\s+)?General\s+Public\s+License/i.exec(text);
  if (!m) return null;
  const kind = { affero: 'AGPL', lesser: 'LGPL', library: 'LGPL' }[(m[1] ?? '').trim().toLowerCase()] ?? 'GPL';
  const v = /(?:version|v)\s*([23])/i.exec(text.slice(m.index, m.index + m[0].length + 200));
  return v ? `${kind}-${v[1]}.0` : kind === 'AGPL' ? 'AGPL-3.0' : null;
}
const licenseReads = (license, text) => /GPL/.test(license) ? gnuLicense(text) === license : !!LICENSE_OK[license]?.test(text);

const run = (cmd, args, cwd, env = {}) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, CI: '1', NEXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1', ...env }, timeout: 20 * 60_000 });
const install = (dir, loose = false) => {
  const has = f => !loose && existsSync(join(dir, f));
  if (has('pnpm-lock.yaml')) return run('npx', ['--yes', 'pnpm@10', 'install', '--frozen-lockfile=false'], dir);
  if (has('package-lock.json')) return run('npm', ['ci', '--no-audit', '--no-fund'], dir);
  // bun.lock or no lockfile: npm resolves the same ranges. An example written for a pnpm workspace can trip npm's
  // strict peer check, so one retry with the legacy resolver (what the kit's own docs tell people to do).
  try { return run('npm', ['install', '--no-audit', '--no-fund'], dir); }
  catch { return run('npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps'], dir); }
};

// A template from a monorepo names its sibling packages as workspace:*; set them to the released versions, as the
// setup task tells the AI to.
function setWorkspaceVersions(file, versions) {
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    for (const [name, v] of Object.entries(pkg[field] ?? {})) {
      if (typeof v === 'string' && /^(workspace|catalog):/.test(v)) {
        const pinned = versions[name] ?? versions['*'];
        if (!pinned) throw new Error(`no released version for ${name}`);
        pkg[field][name] = pinned;
      }
    }
  }
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}

// A self-hosted app: read its license at the pinned commit (one commit, no blobs but that file: some of these repos are
// huge), and check the pinned image tag still exists in its registry. The compose file is written per client.
function checkDocker(src, work) {
  run('git', ['init', '--quiet', 'src'], work);
  const repo = join(work, 'src');
  run('git', ['fetch', '--quiet', '--depth', '1', '--filter=blob:none', `https://github.com/${src.repo}`, src.ref], repo);
  const files = execFileSync('git', ['ls-tree', '--name-only', src.ref], { cwd: repo, encoding: 'utf8' }).split('\n');
  const lic = src.licenseFile ?? files.find(f => /^(licen[cs]e|copying)(\.md|\.txt)?$/i.test(f));
  const text = lic ? execFileSync('git', ['show', `${src.ref}:${lic}`], { cwd: repo, encoding: 'utf8', maxBuffer: 8 << 20 }) : '';
  if (!licenseReads(src.license, text)) throw new Error(`LICENSE no longer reads as ${src.license}`);
  // Pinned as `repo:tag@sha256:digest`: the digest is what runs; the tag names the release.
  const pin = /^(.+:([A-Za-z0-9._-]+))@(sha256:[0-9a-f]{64})$/.exec(src.image);
  if (!pin || /^(latest|stable|nightly|develop|main)$/.test(pin[2])) throw new Error(`image ${src.image} is not pinned to a version and digest`);
  run('docker', ['buildx', 'imagetools', 'inspect', src.image], work);
  // A tag can be pushed again. If it now points somewhere else, someone reads the release notes before the pin moves.
  const now = JSON.parse(execFileSync('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', pin[1]], { cwd: work, encoding: 'utf8' })).digest;
  if (now !== pin[3]) throw new Error(`tag ${pin[1]} now points to ${now}, not the pinned ${pin[3]}: review the release and update the pin`);
}

const keys = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(KIT_SOURCES);
const results = [];
for (const key of keys) {
  const src = KIT_SOURCES[key];
  if (!src) { results.push([key, 'unknown kit source']); continue; }
  const work = mkdtempSync(join(tmpdir(), `kit-${key}-`));
  try {
    console.log(`\n=== ${key}: ${src.repo}@${src.ref.slice(0, 7)}${src.path ? `/${src.path}` : ''}${src.image ? ` (${src.image})` : ''}`);
    if (src.runtime === 'docker') { checkDocker(src, work); results.push([key, 'ok']); continue; }
    run('git', ['clone', '--quiet', '--filter=blob:none', `https://github.com/${src.repo}`, 'src'], work);
    const repo = join(work, 'src');
    run('git', ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', src.ref], repo);
    const lic = readdirSync(repo).find(f => /^licen[cs]e(\.md|\.txt)?$/i.test(f));
    if (!lic || !licenseReads(src.license, readFileSync(join(repo, lic), 'utf8'))) throw new Error(`LICENSE no longer reads as ${src.license}`);
    // A kit from a folder of a bigger repo is copied out first, exactly as the setup task does for a client.
    const dir = src.path ? join(work, 'kit') : repo;
    if (src.path) cpSync(join(repo, src.path), dir, { recursive: true });
    if (src.runtime === 'static') {
      // Nothing to build: the page (or Upptime's config) must be there.
      if (!['index.html', '.upptimerc.yml'].some(f => existsSync(join(dir, f)))) throw new Error('no index.html or .upptimerc.yml');
    } else if (src.runtime === 'python') {
      const py = readdirSync(dir).filter(f => f.endsWith('.py'));
      if (!py.length) throw new Error('no Python files');
      run('python3', ['-m', 'py_compile', ...py], dir);
    } else {
      if (src.workspaceVersions) setWorkspaceVersions(join(dir, 'package.json'), src.workspaceVersions);
      const at = dir;
      if (!existsSync(join(at, 'package.json'))) throw new Error('no package.json at the kit folder');
      install(at, LOOSE_INSTALL.has(key));
      const [cmd, args] = CHECK[key] ?? ['npm', ['run', 'build']];
      run(cmd, args, at, ENV[key]);
    }
    results.push([key, 'ok']);
  } catch (error) {
    results.push([key, `FAILED: ${error instanceof Error ? error.message.split('\n')[0] : error}`]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
console.log('\nKit check');
for (const [key, result] of results) console.log(`- ${key}: ${result}`);
if (results.some(([, r]) => r !== 'ok')) process.exitCode = 1;
