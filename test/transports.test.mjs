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

    test('no session on a non-initialize request -> 400 without a modern error code', async () => {
        const res = await request(MAIN.port, { method: 'POST', path: '/mcp', headers: { ...JSON_CT, ...BEARER, 'mcp-protocol-version': '2026-07-28' }, body: LIST });
        assert.equal(res.status, 400);
        assert.equal(res.json.error.code, -32600);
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
