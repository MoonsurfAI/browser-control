#!/usr/bin/env node
// Builds the server into ONE executable for the current platform with Node's
// single executable application (SEA) feature (D1). Run via `npm run build:bin`,
// which compiles TypeScript first.
//
//   1. esbuild bundles dist/index.js (ESM) and its dependencies (ws, openai,
//      adm-zip) into one CommonJS file, build/sea/moonsurf.cjs. SEA only runs
//      CommonJS, so import.meta.url is shimmed from __filename.
//   2. Every file under skills/ is embedded as a SEA asset
//      ("skills/<path>"), which skill-installer.ts reads through node:sea.
//   3. The SEA blob is generated with `node --experimental-sea-config` (Node 24
//      has no --build-sea) and injected into a copy of this Node binary with
//      postject, using the documented sentinel fuse (and the NODE_SEA segment
//      on macOS, whose existing signature is removed first and replaced with
//      an ad-hoc one afterwards, so it runs before real signing in CI).
//   4. Output: bin/moonsurf-server-<rust target triple>[.exe], the Tauri
//      sidecar naming, plus its line in bin/SHA256SUMS.
//
// The binary is built from process.execPath, so run this with the Node that
// should ship (CI uses the official Node 24 LTS build from actions/setup-node).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync,
    rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SEA_DIR = join(ROOT, 'build', 'sea');
const BIN_DIR = join(ROOT, 'bin');
const ENTRY = join(ROOT, 'dist', 'index.js');
const SKILLS_DIR = join(ROOT, 'skills');
const SENTINEL_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const TRIPLES = {
    'win32-x64': 'x86_64-pc-windows-msvc',
    'win32-arm64': 'aarch64-pc-windows-msvc',
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
};

function step(tag, message) {
    console.log(`[${tag}] ${message}`);
}

function fail(message) {
    console.error(`build-sea: ${message}`);
    process.exit(1);
}

function run(cmd, args, options = {}) {
    execFileSync(cmd, args, { stdio: 'inherit', ...options });
}

function walk(dir) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

const target = `${process.platform}-${process.arch}`;
const triple = TRIPLES[target];
if (!triple) fail(`no target triple for ${target}`);
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const exeName = `moonsurf-server-${triple}${isWindows ? '.exe' : ''}`;
const exePath = join(BIN_DIR, exeName);

if (!existsSync(ENTRY)) fail('dist/index.js not found; run `npm run build` first (npm run build:bin does)');

const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
rmSync(SEA_DIR, { recursive: true, force: true });
mkdirSync(SEA_DIR, { recursive: true });
mkdirSync(BIN_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// 1. Bundle
// ---------------------------------------------------------------------------

const esbuild = require('esbuild');
const bundlePath = join(SEA_DIR, 'moonsurf.cjs');
await esbuild.build({
    entryPoints: [ENTRY],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    // ws loads these optional native speed-ups inside try/catch; SEA's require
    // only loads built-ins, so they fall back to the JS paths.
    external: ['bufferutil', 'utf-8-validate'],
    define: { 'import.meta.url': '__moonsurf_import_meta_url' },
    banner: { js: 'var __moonsurf_import_meta_url = require("node:url").pathToFileURL(__filename).href;' },
    logLevel: 'warning',
    legalComments: 'none',
});
// A hashbang is only valid at the very start of a script; SEA wraps the main
// script, so drop the one carried over from dist/index.js.
const bundled = readFileSync(bundlePath, 'utf8').replace(/^#![^\n]*\n/, '');
writeFileSync(bundlePath, bundled);
step('bundle', `dist/index.js -> ${relative(ROOT, bundlePath)} (${(statSync(bundlePath).size / 1024 / 1024).toFixed(1)} MB; ws, openai, adm-zip inlined)`);

// ---------------------------------------------------------------------------
// 2. Assets
// ---------------------------------------------------------------------------

const assets = {};
for (const file of walk(SKILLS_DIR)) {
    const key = 'skills/' + relative(SKILLS_DIR, file).split(sep).join('/');
    assets[key] = file;
}
step('assets', `skills/ -> ${Object.keys(assets).length} files (${Object.keys(assets).join(', ')})`);

// ---------------------------------------------------------------------------
// 3. SEA blob + injection
// ---------------------------------------------------------------------------

const blobPath = join(SEA_DIR, 'sea-prep.blob');
const seaConfigPath = join(SEA_DIR, 'sea-config.json');
writeFileSync(seaConfigPath, JSON.stringify({
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    // The binary is built on the platform it targets, so V8's code cache is
    // valid and saves parsing the 10 MB bundle at every start.
    useCodeCache: true,
    useSnapshot: false,
    assets,
}, null, 2));
run(process.execPath, ['--experimental-sea-config', seaConfigPath], { cwd: ROOT });

rmSync(exePath, { force: true });
copyFileSync(process.execPath, exePath);
if (!isWindows) chmodSync(exePath, 0o755);

if (isMac) {
    run('codesign', ['--remove-signature', exePath]);
} else if (isWindows) {
    // node.exe carries Microsoft's/the Node.js Authenticode signature, which
    // injection invalidates. Strip it when signtool is around; otherwise the
    // stale signature stays until CI signs the file properly.
    try {
        execFileSync('signtool', ['remove', '/s', exePath], { stdio: 'ignore' });
        step('sea', 'removed the Node.js signature with signtool');
    } catch {
        step('sea', 'signtool not found; the copied Node.js signature is left in place (invalid until signed)');
    }
}

const postjectArgs = [
    require.resolve('postject/dist/cli.js'),
    exePath,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse', SENTINEL_FUSE,
];
if (isMac) postjectArgs.push('--macho-segment-name', 'NODE_SEA');
run(process.execPath, postjectArgs, { cwd: ROOT });

if (isMac) {
    // Apple silicon refuses to run unsigned code; CI re-signs with the
    // Developer ID and hardened runtime when the secrets are present.
    run('codesign', ['--sign', '-', '--force', exePath]);
}

step('sea', `node ${process.version} -> ${relative(ROOT, exePath)} (${(statSync(exePath).size / 1024 / 1024).toFixed(1)} MB, v${version})`);

// ---------------------------------------------------------------------------
// 4. Checksum
// ---------------------------------------------------------------------------

const hash = createHash('sha256').update(readFileSync(exePath)).digest('hex');
const sumsPath = join(BIN_DIR, 'SHA256SUMS');
const lines = existsSync(sumsPath)
    ? readFileSync(sumsPath, 'utf8').split('\n').filter(line => line.trim() && !line.endsWith(`  ${exeName}`))
    : [];
lines.push(`${hash}  ${exeName}`);
writeFileSync(sumsPath, lines.sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join('\n') + '\n');
step('sha256', `${hash}  ${exeName}`);
