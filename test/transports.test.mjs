// Transport contract tests. Run with `npm test` (builds first, then node:test).
//
// The same initialize / tools/list / tools/call must give the same answers
// over Streamable HTTP (/mcp), the older HTTP+SSE transport (/sse + /message)
// and the stdio bridge (`moonsurf --stdio`). Servers run from dist/index.js in
// child processes on spare ports outside 3300-3400 with a throwaway home.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

import { defaultSettingsPath, resolveToken } from '../dist/stdio-bridge.js';
import { toolDefinitions } from '../dist/tool-definitions.js';
import { VERSION } from '../dist/version.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const TOKEN = 'transport-test-token';
const BEARER = { authorization: `Bearer ${TOKEN}` };
const JSON_CT = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

const MAIN = { port: 3290, wsStart: 3291, wsEnd: 3294, tasks: 3490 };
const LAUNCH_OFF = { port: 3260, wsStart: 3261, wsEnd: 3264, tasks: 3460 };
const RESTART = { port: 3240, wsStart: 3241, wsEnd: 3244, tasks: 3440 };
const NOTHING_PORT = 3250; // nothing listens here

const PROTOCOL = '2025-06-18';
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'transport-test', version: '1' } } };
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
const CALL = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_instance', arguments: { action: 'list' } } };
const NEW = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_instance', arguments: { action: 'new' } } };
const CLOSE = { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_instance', arguments: { action: 'close', instanceId: 'x' } } };

const children = new Set();
const homes = [];

function tempHome() {
    const home = mkdtempSync(join(tmpdir(), 'moonsurf-transport-'));
    homes.push(home);
    return home;
}

function cleanEnv(extra) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (/^(REMOTE_MODE|HOST|PUBLIC_URL|AUTH_|CORS_|RATE_LIMIT_|TASKS_|WS_PORT_|MOONSURF_|EXTENSION_PATH|XDG_CONFIG_HOME)/.test(key)) {
            delete env[key];
        }
    }
    const home = tempHome();
    // APPDATA too, so the bridge never finds the real desktop app's settings.json.
    return { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), XDG_CONFIG_HOME: join(home, '.config'), ...extra };
}

function startServer(ports, extraEnv = {}) {
    const env = cleanEnv({
        PORT: String(ports.port),
        WS_PORT_START: String(ports.wsStart),
        WS_PORT_END: String(ports.wsEnd),
        TASKS_WS_PORT: String(ports.tasks),
        SELF_HEALING_ENABLED: 'false',
        AUTH_ENABLED: 'true',
        AUTH_TOKENS: TOKEN,
        ...extraEnv,
    });
    const child = spawn(process.execPath, [ENTRY], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    children.add(child);
    child.on('exit', () => children.delete(child));
    let log = '';
    child.stderr.on('data', d => { log += d; });
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not start:\n${log}`)), 15000);
        const poll = () => {
            const req = http.get({ host: 'localhost', port: ports.port, path: '/health' }, res => {
                res.resume();
                clearTimeout(timer);
                resolve(child);
            });
            req.on('error', () => setTimeout(poll, 150));
        };
        poll();
    });
}

function stopServer(child) {
    return new Promise(resolve => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
    });
}

function request(port, { method = 'GET', path = '/', headers = {}, body }) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: 'localhost', port, method, path, headers: { host: `localhost:${port}`, ...headers } }, res => {
            let data = '';
            res.on('data', d => { data += d; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data, json: data ? safeJson(data) : undefined }));
        });
        req.on('error', reject);
        if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
    });
}

function safeJson(text) {
    try { return JSON.parse(text); } catch { return undefined; }
}

// ---------------------------------------------------------------------------
// Clients for each transport
// ---------------------------------------------------------------------------

async function mcpSession(port) {
    const init = await request(port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER }, body: INIT });
    assert.equal(init.status, 200, init.body);
    const sessionId = init.headers['mcp-session-id'];
    assert.ok(sessionId, 'initialize returns Mcp-Session-Id');
    const headers = { ...JSON_CT, ...BEARER, 'mcp-session-id': sessionId, 'mcp-protocol-version': init.json.result.protocolVersion };
    const send = msg => request(port, { method: 'POST', path: '/mcp', headers, body: msg });
    return { init, sessionId, headers, send };
}

/** Opens /sse, reads the endpoint event, and returns a function that POSTs to it. */
function sseSession(port) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: 'localhost', port, path: '/sse', headers: { ...BEARER, accept: 'text/event-stream' } }, res => {
            assert.equal(res.statusCode, 200);
            let buffer = '';
            res.setEncoding('utf8');
            res.on('data', chunk => {
                buffer += chunk;
                const match = /event: endpoint\ndata: (.+)\n\n/.exec(buffer);
                if (match && !resolve.done) {
                    resolve.done = true;
                    const endpoint = new URL(match[1]);
                    resolve({
                        send: msg => request(port, { method: 'POST', path: endpoint.pathname + endpoint.search, headers: { ...JSON_CT, ...BEARER }, body: msg }),
                        close: () => req.destroy(),
                    });
                }
            });
        });
        req.on('error', err => { if (!resolve.done) reject(err); });
    });
}

/** A long-lived bridge process. send() writes a line; next(id) waits for the answer with that id. */
function startBridge(env) {
    const child = spawn(process.execPath, [ENTRY, '--stdio'], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    const answers = [];
    const rawLines = [];
    const waiters = [];
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
        stdout += chunk;
        let nl;
        while ((nl = stdout.indexOf('\n')) >= 0) {
            const line = stdout.slice(0, nl);
            stdout = stdout.slice(nl + 1);
            rawLines.push(line);
            const msg = JSON.parse(line); // stdout must be JSON-RPC only
            answers.push(msg);
            for (const w of [...waiters]) {
                if (w.id === msg.id) {
                    waiters.splice(waiters.indexOf(w), 1);
                    w.resolve(msg);
                }
            }
        }
    });
    child.stderr.on('data', d => { stderr += d; });
    const exited = new Promise(resolve => child.on('exit', (code, signal) => { children.delete(child); resolve({ code, signal }); }));
    return {
        send: msg => child.stdin.write(JSON.stringify(msg) + '\n'),
        next: id => {
            const found = answers.find(a => a.id === id);
            if (found) return Promise.resolve(found);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`no answer for id ${id}; stderr:\n${stderr}`)), 15000);
                waiters.push({ id, resolve: m => { clearTimeout(timer); resolve(m); } });
            });
        },
        end: async () => { child.stdin.end(); return exited; },
        answers,
        rawLines,
        get stderr() { return stderr; },
    };
}

async function bridgeRoundTrip(env) {
    const bridge = startBridge(env);
    bridge.send(INIT);
    bridge.send(INITIALIZED);
    bridge.send(LIST);
    bridge.send(CALL);
    const [init, list, call] = [await bridge.next(1), await bridge.next(2), await bridge.next(3)];
    const exit = await bridge.end();
    return { init, list, call, exit, bridge };
}

const NOT_RUNNING = "Moonsurf isn't running. Open Moonsurf Desktop.";
const LAUNCH_OFF_TEXT = 'Moonsurf Desktop uses your own Chrome. Open Chrome to connect it.';

// ---------------------------------------------------------------------------

before(async () => {
    await Promise.all([
        startServer(MAIN),
        startServer(LAUNCH_OFF, { MOONSURF_BROWSER_LAUNCH: 'off' }),
    ]);
});

after(async () => {
    await Promise.all([...children].map(stopServer));
    for (const home of homes) {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
    }
});

describe('same answers over /mcp, /sse and --stdio', () => {
    let viaMcp;
    let viaSse;
    let viaStdio;

    before(async () => {
        const mcp = await mcpSession(MAIN.port);
        assert.equal((await mcp.send(INITIALIZED)).status, 202);
        viaMcp = { init: mcp.init.json, list: (await mcp.send(LIST)).json, call: (await mcp.send(CALL)).json };

        const sse = await sseSession(MAIN.port);
        viaSse = { init: (await sse.send(INIT)).json, list: (await sse.send(LIST)).json, call: (await sse.send(CALL)).json };
        sse.close();

        viaStdio = await bridgeRoundTrip({ MOONSURF_PORT: String(MAIN.port), MOONSURF_TOKEN: TOKEN });
    });

    test('initialize', () => {
        assert.deepEqual(viaMcp.init.result, {
            protocolVersion: PROTOCOL,
            serverInfo: { name: 'moonsurf-mcp', version: VERSION },
            capabilities: { tools: {} },
        });
        assert.deepEqual(viaSse.init, viaMcp.init);
        assert.deepEqual(viaStdio.init, viaMcp.init);
    });

    test('tools/list', () => {
        assert.ok(viaMcp.list.result.tools.length > 5);
        assert.deepEqual(viaSse.list, viaMcp.list);
        assert.deepEqual(viaStdio.list, viaMcp.list);
    });

    test('tools/call browser_instance list', () => {
        assert.deepEqual(JSON.parse(viaMcp.call.result.content[0].text), { instances: [] });
        assert.deepEqual(viaSse.call, viaMcp.call);
        assert.deepEqual(viaStdio.call, viaMcp.call);
    });

    test('bridge: stdout is JSON-RPC only, one answer per request, clean exit', () => {
        assert.equal(viaStdio.bridge.rawLines.length, 3); // no answer to notifications/initialized
        assert.equal(viaStdio.exit.code, 0);
        assert.match(viaStdio.bridge.stderr, /\[Bridge\]/);
    });

    test('/health and /info report the package version', async () => {
        const health = await request(MAIN.port, { path: '/health' });
        assert.equal(health.json.version, VERSION);
        const info = await request(MAIN.port, { path: '/info' });
        assert.equal(info.json.version, VERSION);
        assert.match(info.json.endpoints.mcp, /\/mcp$/);
    });

    test('/clients lists the client on each transport, behind the token', async () => {
        const denied = await request(MAIN.port, { path: '/clients' });
        assert.equal(denied.status, 401);

        const seen = await request(MAIN.port, { path: '/clients', headers: BEARER });
        assert.equal(seen.status, 200);
        const byTransport = new Map(seen.json.clients
            .filter(c => c.name === 'transport-test')
            .map(c => [c.transport, c]));
        for (const transport of ['mcp', 'sse', 'stdio-bridge']) {
            const client = byTransport.get(transport);
            assert.ok(client, `expected transport-test over ${transport}`);
            assert.equal(client.version, '1');
            assert.ok(client.lastSeen >= client.firstSeen);
        }
    });
});

describe('/mcp transport rules', () => {
    test('no token -> 401', async () => {
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: JSON_CT, body: INIT });
        assert.equal(res.status, 401);
    });

    test('Origin: https://example.com -> 403 from the local guard', async () => {
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, origin: 'https://example.com' }, body: INIT });
        assert.equal(res.status, 403);
        assert.equal(res.json.error, 'Forbidden');
    });

    test('unknown session -> 404', async () => {
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, 'mcp-session-id': 'no-such-session' }, body: LIST });
        assert.equal(res.status, 404);
    });

    test('no session and no modern _meta -> 400 without a modern error code (a dual-era client falls back to initialize)', async () => {
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER }, body: LIST });
        assert.equal(res.status, 400);
        assert.equal(res.json.error.code, -32600);
        const legacyHeader = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, 'mcp-protocol-version': '2025-06-18' }, body: LIST });
        assert.equal(legacyHeader.status, 400);
        assert.equal(legacyHeader.json.error.code, -32600);
    });

    test('unsupported MCP-Protocol-Version -> 400; missing header is accepted', async () => {
        const s = await mcpSession(MAIN.port);
        const bad = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...s.headers, 'mcp-protocol-version': '1999-01-01' }, body: LIST });
        assert.equal(bad.status, 400);
        const { 'mcp-protocol-version': _omit, ...noVersion } = s.headers;
        const ok = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: noVersion, body: LIST });
        assert.equal(ok.status, 200);
    });

    test('unknown requested version negotiates to the latest supported one', async () => {
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER }, body: { ...INIT, params: { ...INIT.params, protocolVersion: '2099-01-01' } } });
        assert.equal(res.json.result.protocolVersion, '2025-11-25');
    });

    test('batch answers every request, skips notifications', async () => {
        const s = await mcpSession(MAIN.port);
        const res = await s.send([INITIALIZED, LIST, CALL]);
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.map(r => r.id), [2, 3]);
    });

    test('GET -> 405, DELETE ends the session', async () => {
        const s = await mcpSession(MAIN.port);
        const get = await request(MAIN.port, { path: '/mcp', headers: { ...BEARER, 'mcp-session-id': s.sessionId } });
        assert.equal(get.status, 405);
        const del = await request(MAIN.port, { method: 'DELETE', path: '/mcp', headers: { ...BEARER, 'mcp-session-id': s.sessionId } });
        assert.equal(del.status, 204);
        assert.equal((await s.send(LIST)).status, 404);
    });

    test('/sse and /message still work as before', async () => {
        const sse = await sseSession(MAIN.port);
        const res = await sse.send({ jsonrpc: '2.0', id: 9, method: 'ping' });
        assert.deepEqual(res.json, { jsonrpc: '2.0', id: 9, result: {} });
        sse.close();
    });
});

describe('stdio bridge with no server', () => {
    test('answers initialize and tools/list locally; tools/call says Moonsurf isn\'t running', async () => {
        const { init, list, call, exit } = await bridgeRoundTrip({ MOONSURF_PORT: String(NOTHING_PORT), MOONSURF_TOKEN: TOKEN });
        assert.deepEqual(init.result, {
            protocolVersion: PROTOCOL,
            serverInfo: { name: 'moonsurf-mcp', version: VERSION },
            capabilities: { tools: {} },
        });
        assert.deepEqual(list.result.tools, JSON.parse(JSON.stringify(toolDefinitions)));
        assert.deepEqual(call.result, { content: [{ type: 'text', text: NOT_RUNNING }], isError: true });
        assert.equal(exit.code, 0);
    });

    test('picks the server up once it starts, and re-initializes after a restart', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(RESTART.port), MOONSURF_TOKEN: TOKEN });
        bridge.send(INIT);
        await bridge.next(1);
        bridge.send({ ...CALL, id: 10 });
        assert.equal((await bridge.next(10)).result.content[0].text, NOT_RUNNING);

        let server = await startServer(RESTART);
        bridge.send({ ...CALL, id: 11 });
        assert.deepEqual(JSON.parse((await bridge.next(11)).result.content[0].text), { instances: [] });

        await stopServer(server);
        bridge.send({ ...CALL, id: 12 });
        assert.equal((await bridge.next(12)).result.content[0].text, NOT_RUNNING);

        server = await startServer(RESTART); // forgets every session: the bridge gets 404 and starts over
        bridge.send({ ...CALL, id: 13 });
        assert.deepEqual(JSON.parse((await bridge.next(13)).result.content[0].text), { instances: [] });
        assert.match(bridge.stderr, /opening a new one/);

        assert.equal((await bridge.end()).code, 0);
        await stopServer(server);
    });

    test('a wrong token gives a tool error, not a crash', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(MAIN.port), MOONSURF_TOKEN: 'wrong' });
        bridge.send(INIT);
        bridge.send(CALL);
        const call = await bridge.next(3);
        assert.equal(call.result.isError, true);
        assert.match(call.result.content[0].text, /token/);
        assert.equal((await bridge.end()).code, 0);
    });
});

describe('bridge token sources', () => {
    test('MOONSURF_TOKEN wins, then MOONSURF_SETTINGS, then the desktop settings.json', () => {
        const home = tempHome();
        const settings = join(home, 'custom.json');
        writeFileSync(settings, '\uFEFF{"token":"from-settings","startAtLogin":true}');
        assert.equal(resolveToken({ MOONSURF_TOKEN: 'from-env', MOONSURF_SETTINGS: settings }), 'from-env');
        assert.equal(resolveToken({ MOONSURF_SETTINGS: settings }), 'from-settings');
        assert.equal(resolveToken({ MOONSURF_SETTINGS: join(home, 'missing.json') }), undefined);
    });

    test('desktop settings path per platform', () => {
        assert.equal(defaultSettingsPath('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a'),
            join('C:\\Users\\a\\AppData\\Roaming', 'ai.moonsurf.desktop', 'settings.json'));
        assert.equal(defaultSettingsPath('darwin', {}, '/Users/a'),
            join('/Users/a', 'Library', 'Application Support', 'ai.moonsurf.desktop', 'settings.json'));
        assert.equal(defaultSettingsPath('linux', {}, '/home/a'), join('/home/a', '.config', 'ai.moonsurf.desktop', 'settings.json'));
        assert.equal(defaultSettingsPath('linux', { XDG_CONFIG_HOME: '/x' }, '/home/a'), join('/x', 'ai.moonsurf.desktop', 'settings.json'));
    });

    test('the bridge reads the token from the desktop app settings.json', async () => {
        const appData = join(tempHome(), 'Roaming');
        const configHome = join(tempHome(), 'config');
        for (const dir of [join(appData, 'ai.moonsurf.desktop'), join(configHome, 'ai.moonsurf.desktop')]) {
            await import('node:fs').then(fs => fs.mkdirSync(dir, { recursive: true }));
            writeFileSync(join(dir, 'settings.json'), JSON.stringify({ token: TOKEN }));
        }
        // macOS reads ~/Library/Application Support; cover it via HOME.
        const home = tempHome();
        const macDir = join(home, 'Library', 'Application Support', 'ai.moonsurf.desktop');
        await import('node:fs').then(fs => fs.mkdirSync(macDir, { recursive: true }));
        writeFileSync(join(macDir, 'settings.json'), JSON.stringify({ token: TOKEN }));

        const bridge = startBridge({ MOONSURF_PORT: String(MAIN.port), APPDATA: appData, XDG_CONFIG_HOME: configHome, HOME: home, USERPROFILE: home });
        bridge.send(INIT);
        bridge.send(CALL);
        assert.deepEqual(JSON.parse((await bridge.next(3)).result.content[0].text), { instances: [] });
        await bridge.end();
    });
});

describe('MOONSURF_BROWSER_LAUNCH=off', () => {
    test('browser_instance new and close answer with the own-Chrome message; list and profiles still work', async () => {
        const s = await mcpSession(LAUNCH_OFF.port);
        for (const msg of [NEW, CLOSE]) {
            const res = await s.send(msg);
            assert.equal(res.status, 200);
            assert.deepEqual(res.json.result, { content: [{ type: 'text', text: LAUNCH_OFF_TEXT }], isError: true });
        }
        const list = await s.send(CALL);
        assert.deepEqual(JSON.parse(list.json.result.content[0].text), { instances: [] });
        const profiles = await s.send({ ...CALL, params: { name: 'browser_instance', arguments: { action: 'profiles' } } });
        assert.ok(Array.isArray(JSON.parse(profiles.json.result.content[0].text).profiles));
    });

    test('the REST API gives the same answer', async () => {
        const res = await request(LAUNCH_OFF.port, { method: 'POST', path: '/api/tools/browser_instance', headers: { ...JSON_CT, ...BEARER }, body: { action: 'new' } });
        assert.equal(res.status, 400);
        assert.equal(res.json.error.message, LAUNCH_OFF_TEXT);
    });

    test('a task for a profile with no browser fails instead of launching one', async () => {
        const res = await request(LAUNCH_OFF.port, { method: 'POST', path: '/tasks', headers: { ...JSON_CT, ...BEARER }, body: { task_name: 't', task_intention: 't', profile: 'default', commands: [{ tool_name: 'sleep', intention: 'wait', args: { duration: 1 } }] } });
        assert.equal(res.status, 400, res.body);
        assert.match(res.json.error, /MOONSURF_BROWSER_LAUNCH=off|does not start browsers/);
    });
});

// ============================================================================
// 2026-07-28 (modern, stateless) alongside the initialize-based revisions
// ============================================================================

const MODERN = '2026-07-28';
const ALL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'moonsurf-mcp', version: VERSION };

function modern(id, method, params = {}, meta = {}) {
    return {
        jsonrpc: '2.0',
        id,
        method,
        params: {
            ...params,
            _meta: {
                'io.modelcontextprotocol/protocolVersion': MODERN,
                'io.modelcontextprotocol/clientInfo': { name: 'transport-test', version: '1' },
                'io.modelcontextprotocol/clientCapabilities': {},
                ...meta,
            },
        },
    };
}

/** The headers a conforming client mirrors from the body. */
function modernHeaders(msg) {
    const headers = {
        ...JSON_CT,
        ...BEARER,
        'mcp-protocol-version': msg.params._meta['io.modelcontextprotocol/protocolVersion'],
        'mcp-method': msg.method,
    };
    if (msg.method === 'tools/call') headers['mcp-name'] = msg.params.name;
    return headers;
}

function postModern(port, msg, overrides = {}) {
    const headers = { ...modernHeaders(msg), ...overrides };
    for (const [k, v] of Object.entries(headers)) if (v === undefined) delete headers[k];
    return request(port, { method: 'POST', path: '/mcp', headers, body: msg });
}

const M_DISCOVER = modern('d1', 'server/discover');
const M_LIST = modern('l1', 'tools/list');
const M_CALL = modern('c1', 'tools/call', { name: 'browser_instance', arguments: { action: 'list' } });

describe('2026-07-28 over /mcp (stateless)', () => {
    test('server/discover', async () => {
        const res = await postModern(MAIN.port, M_DISCOVER);
        assert.equal(res.status, 200, res.body);
        assert.equal(res.headers['mcp-session-id'], undefined, 'no session is minted');
        assert.deepEqual(res.json, {
            jsonrpc: '2.0',
            id: 'd1',
            result: {
                resultType: 'complete',
                supportedVersions: ALL_VERSIONS,
                capabilities: { tools: {} },
                ttlMs: 300000,
                cacheScope: 'public',
                _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
            },
        });
    });

    test('tools/list and tools/call without a session give the legacy content in 2026-07-28 shape', async () => {
        const legacy = await mcpSession(MAIN.port);
        const legacyList = (await legacy.send(LIST)).json.result;
        const legacyCall = (await legacy.send(CALL)).json.result;

        const list = await postModern(MAIN.port, M_LIST);
        assert.equal(list.status, 200, list.body);
        assert.equal(list.headers['mcp-session-id'], undefined);
        assert.deepEqual(list.json.result, {
            ...legacyList,
            resultType: 'complete',
            ttlMs: 300000,
            cacheScope: 'public',
            _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        });

        const call = await postModern(MAIN.port, M_CALL);
        assert.equal(call.status, 200, call.body);
        assert.deepEqual(call.json.result, {
            ...legacyCall,
            resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        });

        // The legacy session still works after modern traffic on the same endpoint.
        assert.equal((await legacy.send(LIST)).status, 200);
    });

    test('an Mcp-Session-Id header on a modern request is ignored', async () => {
        const res = await postModern(MAIN.port, M_LIST, { 'mcp-session-id': 'not-a-session' });
        assert.equal(res.status, 200);
    });

    test('Mcp-Name may use the Base64 sentinel', async () => {
        const encoded = `=?base64?${Buffer.from('browser_instance').toString('base64')}?=`;
        const res = await postModern(MAIN.port, M_CALL, { 'mcp-name': encoded });
        assert.equal(res.status, 200, res.body);
    });

    test('unknown version -> 400 UnsupportedProtocolVersionError (-32022)', async () => {
        const msg = modern('v1', 'tools/list', {}, { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' });
        const res = await postModern(MAIN.port, msg);
        assert.equal(res.status, 400);
        assert.deepEqual(res.json, {
            jsonrpc: '2.0',
            id: 'v1',
            error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ALL_VERSIONS, requested: '1900-01-01' } },
        });
    });

    const headerCases = [
        ['MCP-Protocol-Version missing', M_LIST, { 'mcp-protocol-version': undefined }],
        ['MCP-Protocol-Version differs from _meta', M_LIST, { 'mcp-protocol-version': '2025-11-25' }],
        ['Mcp-Method missing', M_LIST, { 'mcp-method': undefined }],
        ['Mcp-Method differs from method', M_LIST, { 'mcp-method': 'server/discover' }],
        ['Mcp-Name missing on tools/call', M_CALL, { 'mcp-name': undefined }],
        ['Mcp-Name differs from params.name', M_CALL, { 'mcp-name': 'browser_tab' }],
        ['Mcp-Name with broken Base64', M_CALL, { 'mcp-name': '=?base64?***?=' }],
    ];
    for (const [name, msg, overrides] of headerCases) {
        test(`${name} -> 400 HeaderMismatch (-32020)`, async () => {
            const res = await postModern(MAIN.port, msg, overrides);
            assert.equal(res.status, 400, res.body);
            assert.equal(res.json.error.code, -32020);
            assert.equal(res.json.id, msg.id);
        });
    }

    test('required _meta fields missing -> 400 Invalid params (-32602)', async () => {
        const noCaps = modern('p1', 'tools/list');
        delete noCaps.params._meta['io.modelcontextprotocol/clientCapabilities'];
        const res = await postModern(MAIN.port, noCaps);
        assert.equal(res.status, 400);
        assert.equal(res.json.error.code, -32602);

        // Modern header, no _meta at all.
        const bare = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' }, body: { jsonrpc: '2.0', id: 'p2', method: 'tools/list' } });
        assert.equal(bare.status, 400);
        assert.equal(bare.json.error.code, -32602);
    });

    test('a method this server does not implement in 2026-07-28 -> 404 Method not found (-32601)', async () => {
        const res = await postModern(MAIN.port, modern('x1', 'ping'));
        assert.equal(res.status, 404);
        assert.equal(res.json.error.code, -32601);
    });

    test('unknown tool -> -32602', async () => {
        const res = await postModern(MAIN.port, modern('t1', 'tools/call', { name: 'no_such_tool', arguments: {} }));
        assert.equal(res.json.error.code, -32602);
    });

    test('a modern notification -> 202; a modern request in a batch -> 400', async () => {
        const note = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'gone', _meta: M_LIST.params._meta } };
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, 'mcp-protocol-version': MODERN }, body: note });
        assert.equal(res.status, 202);
        const batch = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, 'mcp-protocol-version': MODERN }, body: [M_LIST] });
        assert.equal(batch.status, 400);
    });

    test('a legacy version in _meta is served the legacy way (needs initialize)', async () => {
        const msg = modern('lg', 'tools/list', {}, { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' });
        const res = await postModern(MAIN.port, msg);
        assert.equal(res.status, 400);
        assert.equal(res.json.error.code, -32600);
    });

    test('launch off answers in 2026-07-28 shape too', async () => {
        const res = await postModern(LAUNCH_OFF.port, modern('n1', 'tools/call', { name: 'browser_instance', arguments: { action: 'new' } }));
        assert.deepEqual(res.json.result, {
            content: [{ type: 'text', text: LAUNCH_OFF_TEXT }],
            isError: true,
            resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        });
    });
});

describe('2026-07-28 over --stdio', () => {
    test('server up: server/discover, tools/list and tools/call match /mcp', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(MAIN.port), MOONSURF_TOKEN: TOKEN });
        for (const msg of [M_DISCOVER, M_LIST, M_CALL]) bridge.send(msg);
        const viaStdio = [await bridge.next('d1'), await bridge.next('l1'), await bridge.next('c1')];
        assert.equal((await bridge.end()).code, 0);
        const viaHttp = [(await postModern(MAIN.port, M_DISCOVER)).json, (await postModern(MAIN.port, M_LIST)).json, (await postModern(MAIN.port, M_CALL)).json];
        assert.deepEqual(viaStdio, viaHttp);
    });

    test('server down: answers server/discover, tools/list and tools/call locally', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(NOTHING_PORT), MOONSURF_TOKEN: TOKEN });
        for (const msg of [M_DISCOVER, M_LIST, M_CALL, modern('x', 'resources/list')]) bridge.send(msg);
        const meta = { 'io.modelcontextprotocol/serverInfo': SERVER_INFO };
        assert.deepEqual((await bridge.next('d1')).result, {
            resultType: 'complete', supportedVersions: ALL_VERSIONS, capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'public', _meta: meta,
        });
        assert.deepEqual((await bridge.next('l1')).result, {
            resultType: 'complete', tools: JSON.parse(JSON.stringify(toolDefinitions)), ttlMs: 0, cacheScope: 'public', _meta: meta,
        });
        assert.deepEqual((await bridge.next('c1')).result, {
            resultType: 'complete', content: [{ type: 'text', text: NOT_RUNNING }], isError: true, _meta: meta,
        });
        assert.equal((await bridge.next('x')).error.code, -32601);
        assert.equal((await bridge.end()).code, 0);
    });

    test('unknown version -> -32022, missing capabilities -> -32602 (no server needed)', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(NOTHING_PORT), MOONSURF_TOKEN: TOKEN });
        bridge.send(modern('v', 'server/discover', {}, { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' }));
        const noCaps = modern('c', 'tools/list');
        delete noCaps.params._meta['io.modelcontextprotocol/clientCapabilities'];
        bridge.send(noCaps);
        assert.deepEqual((await bridge.next('v')).error, { code: -32022, message: 'Unsupported protocol version', data: { supported: ALL_VERSIONS, requested: '1900-01-01' } });
        assert.equal((await bridge.next('c')).error.code, -32602);
        await bridge.end();
    });

    test('notifications/cancelled aborts a modern request: nothing is written for it', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(MAIN.port), MOONSURF_TOKEN: TOKEN });
        bridge.send(modern('slow', 'tools/call', { name: 'sleep', arguments: { duration: 1500 } }));
        await new Promise(r => setTimeout(r, 300));
        bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'slow', _meta: M_LIST.params._meta } });
        bridge.send(M_LIST);
        await bridge.next('l1');
        await new Promise(r => setTimeout(r, 1800));
        assert.equal(bridge.answers.find(a => a.id === 'slow'), undefined);
        await bridge.end();
    });

    test('legacy and modern clients share one bridge process', async () => {
        const bridge = startBridge({ MOONSURF_PORT: String(MAIN.port), MOONSURF_TOKEN: TOKEN });
        bridge.send(INIT);
        bridge.send(INITIALIZED);
        bridge.send(M_CALL);
        bridge.send(CALL);
        const [legacy, modernAnswer] = [await bridge.next(3), await bridge.next('c1')];
        assert.equal(legacy.result.resultType, undefined);
        assert.equal(modernAnswer.result.resultType, 'complete');
        assert.deepEqual(legacy.result.content, modernAnswer.result.content);
        await bridge.end();
    });
});
