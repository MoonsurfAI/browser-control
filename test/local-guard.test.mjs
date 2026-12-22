// Local guard tests. Run with `npm test` (builds first, then node:test).
//
// Unit tests import the compiled module; integration tests start the real
// server (dist/index.js) in child processes on spare ports with a throwaway
// home directory, so nothing touches ~/.moonsurf or ports 3300/3400.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import WebSocket from 'ws';

import {
    generateExtensionId,
    unpackedExtensionIdForPath,
    unpackedExtensionIdCandidates,
    isLocalGuardActive,
    checkHttp,
    WEB_STORE_EXTENSION_ID,
} from '../dist/local-guard.js';
import { loadConfig } from '../dist/config.js';
import { instanceManager, normalizeBrowserBrand } from '../dist/instance-manager.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT_ORIGIN = `chrome-extension://${WEB_STORE_EXTENSION_ID}`;
const EVIL_ORIGIN = 'https://example.com';
const TOKEN = 'test-token-123';

// ============================================================================
// Unpacked extension id
// ============================================================================

describe('unpacked extension id', () => {
    // Vectors from Chromium's components/crx_file/id_util_unittest.cc
    // (IDUtilTest.GenerateID).
    for (const [input, expected] of [
        ['test', 'jpignaibiiemhngfjkcpokkamffknabf'],
        ['_', 'ncocknphbhhlhkikpnnlmbcnbgdempcd'],
        ['this_string_is_longer_than_a_single_sha256_hash_digest', 'jimneklojkjdibfkgiiophfhjhbdgcfi'],
    ]) {
        test(`GenerateId(${JSON.stringify(input)})`, () => {
            assert.equal(generateExtensionId(input), expected);
        });
    }

    // Observed on Windows 11 with Chrome for Testing 157.0.8103.38: an
    // unpacked extension loaded with --load-extension reported these ids via
    // chrome.runtime.id (and as its Origin). The second folder name has a
    // non-ASCII letter, which separates UTF-16LE hashing from UTF-8. The first
    // was passed to Chrome as "c:/moonsurf-idtest/ext" (lower-case drive,
    // forward slashes), which Chrome normalised to the form below before
    // hashing; the second as "C:\moonsurf-idtest\ext-ü".
    const base = 'C:\\moonsurf-idtest\\';
    for (const [path, expected] of [
        [base + 'ext', 'pfpodmohdjnffobopdgmmnkmenlbcjna'],
        [base + 'ext-\u00fc', 'ioogjmncegbipljiohpgjecldmlppbpg'],
    ]) {
        test(`Windows path ${path.slice(-8)}`, () => {
            assert.equal(unpackedExtensionIdForPath(path, 'win32'), expected);
            // Lower-case drive letter is normalised like Chromium's MaybeNormalizePath.
            assert.equal(unpackedExtensionIdForPath('c' + path.slice(1), 'win32'), expected);
            // Forward slashes are resolved to backslashes before hashing.
            assert.ok(unpackedExtensionIdCandidates('c' + path.slice(1).replace(/\\/g, '/'), 'win32').includes(expected));
        });
    }

    test('POSIX hashes the UTF-8 path bytes', () => {
        assert.equal(unpackedExtensionIdForPath('/a/b', 'linux'), generateExtensionId(Buffer.from('/a/b', 'utf8')));
    });
});

// ============================================================================
// Browser brand reported at /register (unit)
// ============================================================================

describe('browser brand normalisation', () => {
    test('a valid brand is kept unchanged', () => {
        assert.deepEqual(normalizeBrowserBrand({ name: 'Microsoft Edge', version: '142' }), { name: 'Microsoft Edge', version: '142' });
        assert.deepEqual(normalizeBrowserBrand({ name: 'Brave' }), { name: 'Brave' });
        assert.deepEqual(normalizeBrowserBrand({ name: 'x'.repeat(50), version: '1'.repeat(20) }), { name: 'x'.repeat(50), version: '1'.repeat(20) });
    });
    test('unknown fields are dropped', () => {
        assert.deepEqual(normalizeBrowserBrand({ name: 'Opera', version: '124', channel: 'beta', extra: { a: 1 } }), { name: 'Opera', version: '124' });
    });
    test('an invalid version is dropped, the name kept', () => {
        for (const version of ['1'.repeat(21), '', '   ', 142, null, ['142'], { major: 142 }]) {
            assert.deepEqual(normalizeBrowserBrand({ name: 'Vivaldi', version }), { name: 'Vivaldi' }, JSON.stringify(version));
        }
    });
    test('an invalid name drops the whole brand', () => {
        for (const value of [{ name: 'x'.repeat(51) }, { name: '' }, { name: '  ' }, { name: 42 }, { version: '142' }, {}, 'Google Chrome', 142, null, undefined, [{ name: 'Brave' }]]) {
            assert.equal(normalizeBrowserBrand(value), undefined, JSON.stringify(value));
        }
    });
});

// ============================================================================
// Mode selection (unit)
// ============================================================================

function configWith(env) {
    const saved = { ...process.env };
    for (const key of ['REMOTE_MODE', 'HOST', 'PORT', 'PUBLIC_URL', 'MOONSURF_ALLOWED_EXTENSION_IDS', 'CORS_ENABLED']) {
        delete process.env[key];
    }
    Object.assign(process.env, env);
    try {
        return loadConfig();
    } finally {
        process.env = saved;
    }
}

function fakeReq({ method = 'GET', url = '/', headers = {} }) {
    return { method, url, headers };
}

describe('one entry per browser profile', () => {
    test('two connections from one window count once, the newest', () => {
        const chrome = { name: 'Google Chrome' };
        const connect = (windowId, browser = chrome) => {
            const { id } = instanceManager.register({ userAgent: 'probe', windowId, browser });
            instanceManager.setWebSocket(id, { readyState: 1 });
            return id;
        };
        const ids = [];
        const listed = () => instanceManager.getConnectedBrowsers().map(i => i.id).sort();
        try {
            const spare = connect(7);
            const current = connect(7);
            const otherProfile = connect(8);
            const otherBrowser = connect(7, { name: 'Brave' });
            const noWindow = [connect(0), connect(0)];
            ids.push(spare, current, otherProfile, otherBrowser, ...noWindow);
            assert.deepEqual(listed(), [current, otherProfile, otherBrowser, ...noWindow].sort());
            assert.ok(instanceManager.getInstance(spare), 'the spare can still be called by id');
            // When the current one goes, the spare is what is left of the profile.
            instanceManager.unregister(current);
            assert.ok(listed().includes(spare));
        } finally {
            ids.forEach(id => instanceManager.unregister(id));
        }
    });
});

describe('guard mode', () => {
    test('active by default (local, loopback bind)', () => {
        assert.equal(isLocalGuardActive(configWith({})), true);
    });
    test('off with REMOTE_MODE=true', () => {
        assert.equal(isLocalGuardActive(configWith({ REMOTE_MODE: 'true' })), false);
        assert.equal(isLocalGuardActive(configWith({ REMOTE_MODE: 'true', HOST: '127.0.0.1' })), false);
    });
    test('off on a non-loopback bind', () => {
        assert.equal(isLocalGuardActive(configWith({ HOST: '0.0.0.0' })), false);
    });
    test('::1 and 127.0.0.1 binds are loopback', () => {
        assert.equal(isLocalGuardActive(configWith({ HOST: '::1' })), true);
        assert.equal(isLocalGuardActive(configWith({ HOST: '127.0.0.1' })), true);
    });

    const cfg = configWith({ PORT: '4555', PUBLIC_URL: 'https://moonsurf.example.org', MOONSURF_ALLOWED_EXTENSION_IDS: 'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP' });
    const cases = [
        ['localhost host passes', { headers: { host: 'localhost:4555' } }, true],
        ['[::1] host passes', { headers: { host: '[::1]:4555' } }, true],
        ['wrong port refused', { headers: { host: 'localhost:9999' } }, false],
        ['PUBLIC_URL host passes', { headers: { host: 'moonsurf.example.org' } }, true],
        ['rebinding host refused', { headers: { host: 'attacker.example:4555' } }, false],
        ['missing host refused', { headers: {} }, false],
        ['env-listed extension id passes (case-insensitive)', { headers: { host: 'localhost:4555', origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } }, true],
        ['unknown extension id refused', { headers: { host: 'localhost:4555', origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }, false],
        ['Origin: null refused', { headers: { host: 'localhost:4555', origin: 'null' } }, false],
        ['form-encoded /oauth/token passes', { method: 'POST', url: '/oauth/token', headers: { host: 'localhost:4555', 'content-type': 'application/x-www-form-urlencoded' } }, true],
        ['body-less /tasks/x/cancel passes', { method: 'POST', url: '/tasks/x/cancel', headers: { host: 'localhost:4555' } }, true],
        ['form-encoded /oauth/register refused', { method: 'POST', url: '/oauth/register', headers: { host: 'localhost:4555', 'content-type': 'application/x-www-form-urlencoded' } }, false],
        ['json with charset passes', { method: 'POST', url: '/api/tools/x', headers: { host: 'localhost:4555', 'content-type': 'application/json; charset=utf-8' } }, true],
        ['POST with no content-type refused', { method: 'POST', url: '/api/tools/x', headers: { host: 'localhost:4555' } }, false],
    ];
    for (const [name, req, ok] of cases) {
        test(name, () => {
            assert.equal(checkHttp(fakeReq(req), cfg) === null, ok);
        });
    }
});

// ============================================================================
// Integration: real server processes
// ============================================================================

// Spare ports outside 3300-3400, which a real Moonsurf server may be using.
const LOCAL = { port: 3280, wsStart: 3281, wsEnd: 3284, tasks: 3480 };
const REMOTE = { port: 3270, wsStart: 3271, wsEnd: 3274, tasks: 3470 };
const children = [];
const homes = [];

function startServer(ports, extraEnv) {
    const home = mkdtempSync(join(tmpdir(), 'moonsurf-test-'));
    homes.push(home);
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (/^(REMOTE_MODE|HOST|PUBLIC_URL|AUTH_|CORS_|RATE_LIMIT_|TASKS_|WS_PORT_|MOONSURF_|EXTENSION_PATH)/.test(key)) {
            delete env[key];
        }
    }
    Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        PORT: String(ports.port),
        WS_PORT_START: String(ports.wsStart),
        WS_PORT_END: String(ports.wsEnd),
        TASKS_WS_PORT: String(ports.tasks),
        SELF_HEALING_ENABLED: 'false',
        ...extraEnv,
    });
    const child = spawn(process.execPath, [join(ROOT, 'dist', 'index.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(child);
    let log = '';
    child.stderr.on('data', d => { log += d; });
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not start:\n${log}`)), 15000);
        const poll = () => {
            const req = http.get({ host: 'localhost', port: ports.port, path: '/health', headers: { host: `localhost:${ports.port}` } }, res => {
                res.resume();
                clearTimeout(timer);
                resolve(child);
            });
            req.on('error', () => setTimeout(poll, 150));
        };
        poll();
    });
}

function request(port, { method = 'GET', path = '/', headers = {}, body }) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: 'localhost', port, method, path, headers: { host: `localhost:${port}`, ...headers } }, res => {
            let data = '';
            res.on('data', d => { data += d; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

/** Resolves to 'open' or the HTTP status the upgrade was refused with. */
/** Retries connection errors briefly: a socket handed out by /register starts listening asynchronously. */
async function wsOutcome(port, headers = {}, attempts = 20) {
    for (let i = 0; ; i++) {
        const outcome = await new Promise(resolve => {
            const ws = new WebSocket(`ws://localhost:${port}`, { headers: { host: `localhost:${port}`, ...headers } });
            ws.on('open', () => { ws.close(); resolve('open'); });
            ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
            ws.on('error', err => resolve(`error: ${err.code || err.message}`));
        });
        if (typeof outcome !== 'string' || !outcome.startsWith('error') || i >= attempts) {
            return outcome;
        }
        await new Promise(r => setTimeout(r, 100));
    }
}

const JSON_CT = { 'content-type': 'application/json' };
const BEARER = { authorization: `Bearer ${TOKEN}` };
const LIST_BODY = JSON.stringify({ action: 'list' });
const REGISTER_BODY = JSON.stringify({ userAgent: 'probe', windowId: 1 });

before(async () => {
    await Promise.all([
        startServer(LOCAL, { AUTH_ENABLED: 'true', AUTH_TOKENS: TOKEN }),
        startServer(REMOTE, { REMOTE_MODE: 'true', HOST: '127.0.0.1', AUTH_ENABLED: 'true', AUTH_TOKENS: TOKEN }),
    ]);
});

after(() => {
    for (const child of children) child.kill();
    for (const home of homes) {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
    }
});

const allResponses = [];
async function local(opts) {
    const res = await request(LOCAL.port, opts);
    allResponses.push(res);
    return res;
}

describe('local mode: the four probes are refused', () => {
    const probes = [
        ['1. cross-origin text/plain tool call', { method: 'POST', path: '/api/tools/browser_instance', headers: { origin: EVIL_ORIGIN, 'content-type': 'text/plain', ...BEARER }, body: LIST_BODY }],
        ['2. text/plain body without Origin', { method: 'POST', path: '/api/tools/browser_instance', headers: { 'content-type': 'text/plain', ...BEARER }, body: LIST_BODY }],
        ['3. DNS-rebinding Host', { method: 'GET', path: '/health', headers: { host: `attacker.example:${LOCAL.port}` } }],
        ['3b. DNS-rebinding Host on a tool call', { method: 'POST', path: '/api/tools/browser_instance', headers: { host: `attacker.example:${LOCAL.port}`, ...JSON_CT, ...BEARER }, body: LIST_BODY }],
        ['4. /register from a web page', { method: 'POST', path: '/register', headers: { origin: EVIL_ORIGIN, 'content-type': 'text/plain' }, body: REGISTER_BODY }],
        ['4b. /register from a web page with JSON', { method: 'POST', path: '/register', headers: { origin: EVIL_ORIGIN, ...JSON_CT }, body: REGISTER_BODY }],
        ['preflight from a web page', { method: 'OPTIONS', path: '/api/tools/browser_instance', headers: { origin: EVIL_ORIGIN, 'access-control-request-method': 'POST' } }],
        ['/info from a web page', { method: 'GET', path: '/info', headers: { origin: EVIL_ORIGIN } }],
    ];
    for (const [name, opts] of probes) {
        test(name, async () => {
            const res = await local(opts);
            assert.equal(res.status, 403, res.body);
            assert.equal(res.headers['access-control-allow-origin'], undefined);
            assert.equal(JSON.parse(res.body).error, 'Forbidden');
        });
    }
});

describe('local mode: legitimate callers succeed', () => {
    const cases = [
        ['/health with no Origin', { path: '/health' }, 200],
        ['/health via 127.0.0.1 Host', { path: '/health', headers: { host: `127.0.0.1:${LOCAL.port}` } }, 200],
        ['tool call with Bearer, no Origin', { method: 'POST', path: '/api/tools/browser_instance', headers: { ...JSON_CT, ...BEARER }, body: LIST_BODY }, 200],
        ['tool call with Bearer from the extension', { method: 'POST', path: '/api/tools/browser_instance', headers: { origin: EXT_ORIGIN, ...JSON_CT, ...BEARER }, body: LIST_BODY }, 200],
        ['tool call without token is still 401', { method: 'POST', path: '/api/tools/browser_instance', headers: { origin: EXT_ORIGIN, ...JSON_CT }, body: LIST_BODY }, 401],
        ['/instances without token is 401', { path: '/instances' }, 401],
        ['/instances with Bearer', { path: '/instances', headers: BEARER }, 200],
        ['/tasks without token is 401', { path: '/tasks' }, 401],
        ['/sse without token is 401', { path: '/sse?x=1', headers: {} }, 401],
        ['/message without token is 401', { method: 'POST', path: '/message', headers: JSON_CT, body: '{}' }, 401],
        ['body-less cancel with Bearer', { method: 'POST', path: '/tasks/nope/cancel', headers: BEARER }, 200],
        ['form-encoded /oauth/token', { method: 'POST', path: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code&code=x' }, 200],
    ];
    for (const [name, opts, status] of cases) {
        test(name, async () => {
            const res = await local(opts);
            assert.equal(res.status, status, res.body);
        });
    }

    test('/register from the extension (loopback, no token) hands out a port; its socket accepts the extension and refuses a web page', async () => {
        const res = await local({ method: 'POST', path: '/register', headers: { origin: EXT_ORIGIN, ...JSON_CT }, body: REGISTER_BODY });
        assert.equal(res.status, 200, res.body);
        const { port } = JSON.parse(res.body);
        assert.ok(port >= LOCAL.wsStart && port <= LOCAL.wsEnd);

        assert.equal(await wsOutcome(port, { origin: EVIL_ORIGIN }), 403);
        assert.equal(await wsOutcome(port, { host: `attacker.example:${port}` }), 403);
        assert.equal(await wsOutcome(port, { origin: EXT_ORIGIN }), 'open');
    });

    test('task socket refuses a web page and accepts a token holder', async () => {
        assert.equal(await wsOutcome(LOCAL.tasks, { origin: EVIL_ORIGIN, ...BEARER }), 403);
        assert.equal(await wsOutcome(LOCAL.tasks, { host: `attacker.example:${LOCAL.tasks}`, ...BEARER }), 403);
        assert.equal(await wsOutcome(LOCAL.tasks, {}), 401);
        assert.equal(await wsOutcome(LOCAL.tasks, BEARER), 'open');
    });

    test('no response carried Access-Control-Allow-Origin: * (CORS off)', () => {
        assert.ok(allResponses.length > 10);
        for (const res of allResponses) {
            assert.notEqual(res.headers['access-control-allow-origin'], '*');
        }
    });
});

describe('REMOTE_MODE=true: guard off, behaviour as before', () => {
    test('rebinding Host reaches /health', async () => {
        const res = await request(REMOTE.port, { path: '/health', headers: { host: 'attacker.example' } });
        assert.equal(res.status, 200);
    });
    test('cross-origin text/plain tool call gets the auth answer, not the guard', async () => {
        const res = await request(REMOTE.port, { method: 'POST', path: '/api/tools/browser_instance', headers: { origin: EVIL_ORIGIN, 'content-type': 'text/plain' }, body: LIST_BODY });
        assert.equal(res.status, 401);
        const ok = await request(REMOTE.port, { method: 'POST', path: '/api/tools/browser_instance', headers: { origin: EVIL_ORIGIN, 'content-type': 'text/plain', ...BEARER }, body: LIST_BODY });
        assert.equal(ok.status, 200);
    });
    test('/register from any origin still works over loopback', async () => {
        const res = await request(REMOTE.port, { method: 'POST', path: '/register', headers: { origin: EVIL_ORIGIN, 'content-type': 'text/plain' }, body: REGISTER_BODY });
        assert.equal(res.status, 200, res.body);
        const { port } = JSON.parse(res.body);
        assert.equal(await wsOutcome(port, { origin: EVIL_ORIGIN }), 'open');
    });
    test('task socket: Origin not checked, token still required', async () => {
        assert.equal(await wsOutcome(REMOTE.tasks, { origin: EVIL_ORIGIN }), 401);
        assert.equal(await wsOutcome(REMOTE.tasks, { origin: EVIL_ORIGIN, ...BEARER }), 'open');
    });
});

// ============================================================================
// Browser brand: /register -> /instances (integration)
// ============================================================================

describe('browser brand and profile label reach /instances', () => {
    /**
     * Registers like the extension does, completes the hello handshake so the
     * instance counts as connected, reads its /instances entry, then closes the
     * socket (which unregisters it and frees the port for the next case).
     */
    async function registerAndList(registration, labels = []) {
        const res = await local({ method: 'POST', path: '/register', headers: { origin: EXT_ORIGIN, ...JSON_CT }, body: JSON.stringify(registration) });
        assert.equal(res.status, 200, res.body);
        const { instanceId, port } = JSON.parse(res.body);

        let ws;
        for (let i = 0; ; i++) {
            try {
                ws = await new Promise((resolve, reject) => {
                    const socket = new WebSocket(`ws://localhost:${port}`, { headers: { host: `localhost:${port}`, origin: EXT_ORIGIN } });
                    socket.on('open', () => resolve(socket));
                    socket.on('error', reject);
                });
                break;
            } catch (err) {
                if (i >= 20) throw err;
                await new Promise(r => setTimeout(r, 100));
            }
        }
        try {
            const welcome = new Promise(resolve => ws.once('message', d => resolve(JSON.parse(d.toString()))));
            ws.send(JSON.stringify({ type: 'hello', instanceId }));
            assert.equal((await welcome).type, 'welcome');
            for (const profileLabel of labels) {
                ws.send(JSON.stringify({ type: 'profile_label', profileLabel }));
            }
            if (labels.length > 0) {
                // The server has handled every message before a ping's pong.
                const pong = new Promise(resolve => ws.once('pong', resolve));
                ws.ping();
                await pong;
            }

            const list = await local({ path: '/instances', headers: BEARER });
            assert.equal(list.status, 200, list.body);
            const entry = JSON.parse(list.body).instances.find(inst => inst.id === instanceId);
            assert.ok(entry, list.body);
            return entry;
        } finally {
            const closed = new Promise(resolve => ws.once('close', resolve));
            ws.close();
            await closed;
        }
    }

    test('a valid browser is returned unchanged', async () => {
        const entry = await registerAndList({ userAgent: 'probe', windowId: 1, browser: { name: 'Microsoft Edge', version: '142' } });
        assert.deepEqual(entry.browser, { name: 'Microsoft Edge', version: '142' });
    });

    test('oversized or invalid values are dropped', async () => {
        const entry = await registerAndList({ userAgent: 'probe', windowId: 1, browser: { name: 'Brave', version: 'v'.repeat(21), extra: 'x' } });
        assert.deepEqual(entry.browser, { name: 'Brave' });
        const oversized = await registerAndList({ userAgent: 'probe', windowId: 1, browser: { name: 'n'.repeat(51), version: '142' } });
        assert.equal('browser' in oversized, false);
        const notAnObject = await registerAndList({ userAgent: 'probe', windowId: 1, browser: 'Google Chrome' });
        assert.equal('browser' in notAnObject, false);
    });

    test('no browser (extensions before 2.1.2) leaves the field absent', async () => {
        const entry = await registerAndList({ userAgent: 'probe', windowId: 1 });
        assert.equal('browser' in entry, false);
        assert.equal(entry.userAgent, 'probe');
    });

    test('the profile label is trimmed, replaced by a later one, and cleared by an empty one', async () => {
        const probe = { userAgent: 'probe', windowId: 1 };
        assert.equal('profileLabel' in await registerAndList(probe), false);
        assert.equal((await registerAndList(probe, ['  Work '])).profileLabel, 'Work');
        const renamed = await registerAndList(probe, ['Work', 'Büro 🏠']);
        assert.equal(renamed.profileLabel, 'Büro 🏠');
        assert.equal('profileName' in renamed, false, 'a label is not a managed profile name');
        assert.equal('profileLabel' in await registerAndList(probe, ['Work', '']), false);
    });

    test('an invalid profile label is dropped', async () => {
        for (const bad of ['x'.repeat(41), 'a\nb', '\u202Ekrow', 7, null, { a: 1 }]) {
            const entry = await registerAndList({ userAgent: 'probe', windowId: 1 }, [bad]);
            assert.equal('profileLabel' in entry, false, JSON.stringify(bad));
        }
    });
});
