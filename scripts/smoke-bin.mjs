#!/usr/bin/env node
// Smoke test for a single-executable build (S3). Used by binaries.yml and
// locally: `node scripts/smoke-bin.mjs [path-to-binary]` (default: this
// platform's bin/moonsurf-server-<triple>). Checks, with a throwaway home:
//   --version prints the package version
//   the server starts and answers /health with that version (spare port)
//   and a 2026-07-28 server/discover on /mcp
//   --install-skill writes the embedded skill, --uninstall-skill removes it
//   --stdio answers initialize, tools/list, tools/call and server/discover
//   with no server running
// Every process it starts is stopped before it exits.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TRIPLES = {
    'win32-x64': 'x86_64-pc-windows-msvc',
    'win32-arm64': 'aarch64-pc-windows-msvc',
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
};
const triple = TRIPLES[`${process.platform}-${process.arch}`];
const exe = process.argv[2] || join(ROOT, 'bin', `moonsurf-server-${triple}${process.platform === 'win32' ? '.exe' : ''}`);
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const PORT = Number(process.env.SMOKE_PORT) || 3290;
const MODERN_META = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'smoke', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
};

const home = mkdtempSync(join(tmpdir(), 'moonsurf-smoke-'));
const baseEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    XDG_CONFIG_HOME: join(home, '.config'),
};
let server;
let failed = false;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
    if (!ok) failed = true;
}

function getHealth() {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: 'localhost', port: PORT, path: '/health' }, res => {
            let body = '';
            res.on('data', d => { body += d; });
            res.on('end', () => resolve(body));
        });
        req.on('error', reject);
    });
}

try {
    if (!existsSync(exe)) throw new Error(`binary not found: ${exe}`);

    const v = spawnSync(exe, ['--version'], { env: baseEnv, encoding: 'utf8' });
    check('--version', v.status === 0 && v.stdout.trim() === `Moonsurf Browser Control v${version}`, v.stdout.trim() || v.stderr.trim());

    server = spawn(exe, [], {
        env: {
            ...baseEnv,
            PORT: String(PORT),
            WS_PORT_START: String(PORT + 1),
            WS_PORT_END: String(PORT + 9),
            TASKS_WS_PORT: String(PORT + 200),
            SELF_HEALING_ENABLED: 'false',
            MOONSURF_BROWSER_LAUNCH: 'off',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    server.stderr.on('data', d => { log += d; });
    let health = null;
    for (let i = 0; i < 100 && !health; i++) {
        try { health = JSON.parse(await getHealth()); } catch { await new Promise(r => setTimeout(r, 150)); }
    }
    check('/health', health?.status === 'ok' && health?.version === version, health ? JSON.stringify(health) : log.slice(-500));

    // 2026-07-28: stateless server/discover over /mcp, headers mirrored from the body.
    const discoverBody = { jsonrpc: '2.0', id: 'd', method: 'server/discover', params: { _meta: MODERN_META } };
    let discover;
    try {
        const response = await fetch(`http://localhost:${PORT}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream',
                'MCP-Protocol-Version': '2026-07-28',
                'Mcp-Method': 'server/discover',
            },
            body: JSON.stringify(discoverBody),
        });
        discover = await response.json();
    } catch (error) {
        discover = { error: String(error) };
    }
    check('/mcp server/discover (2026-07-28)', discover?.result?.supportedVersions?.includes('2026-07-28')
        && discover.result._meta?.['io.modelcontextprotocol/serverInfo']?.version === version, JSON.stringify(discover?.result?.supportedVersions ?? discover));
    server.kill();

    const install = spawnSync(exe, ['--install-skill'], { env: baseEnv, encoding: 'utf8' });
    const skill = join(home, '.claude', 'skills', 'moonsurf-browser', 'SKILL.md');
    const same = existsSync(skill) && readFileSync(skill).equals(readFileSync(join(ROOT, 'skills', 'moonsurf-browser', 'SKILL.md')));
    check('--install-skill', install.status === 0 && same && /embedded in this executable/.test(install.stderr), install.stderr.split('\n').find(l => l.includes('Source')) || install.stderr.slice(-300));
    const uninstall = spawnSync(exe, ['--uninstall-skill'], { env: baseEnv, encoding: 'utf8' });
    check('--uninstall-skill', uninstall.status === 0 && !existsSync(join(home, '.claude', 'skills', 'moonsurf-browser')));

    const input = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_instance', arguments: { action: 'list' } } },
        { jsonrpc: '2.0', id: 4, method: 'server/discover', params: { _meta: MODERN_META } },
    ].map(m => JSON.stringify(m)).join('\n') + '\n';
    const stdio = spawnSync(exe, ['--stdio'], { env: { ...baseEnv, MOONSURF_PORT: String(PORT + 100), MOONSURF_TOKEN: 'smoke' }, input, encoding: 'utf8', timeout: 20000 });
    const answers = stdio.stdout.trim().split('\n').map(line => JSON.parse(line));
    const init = answers.find(a => a.id === 1);
    check('--stdio initialize (no server)', stdio.status === 0 && init?.result?.serverInfo?.version === version, JSON.stringify(init?.result ?? stdio.stderr));
    check('--stdio tools/list (no server)', (answers.find(a => a.id === 2)?.result?.tools?.length ?? 0) > 0);
    check('--stdio tools/call (no server)', answers.find(a => a.id === 3)?.result?.content?.[0]?.text === "Moonsurf isn't running. Open Moonsurf Desktop.");
    const offlineDiscover = answers.find(a => a.id === 4)?.result;
    check('--stdio server/discover (2026-07-28, no server)', offlineDiscover?.resultType === 'complete'
        && offlineDiscover.supportedVersions?.[0] === '2026-07-28' && offlineDiscover.ttlMs === 0, JSON.stringify(offlineDiscover?.supportedVersions));
} catch (error) {
    check('smoke', false, error instanceof Error ? error.message : String(error));
} finally {
    if (server && server.exitCode === null) server.kill();
    try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
}

process.exitCode = failed ? 1 : 0;
