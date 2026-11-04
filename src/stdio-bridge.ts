/**
 * stdio bridge (D7): `moonsurf --stdio`.
 *
 * For AI apps that can only start a program (Claude Desktop). Reads
 * newline-delimited JSON-RPC from stdin, forwards each message to the local
 * server's Streamable HTTP endpoint and writes the answers to stdout. stdout
 * carries nothing but JSON-RPC; every log line goes to stderr.
 *
 * Server:  http://localhost:${MOONSURF_PORT || 3300}/mcp. "localhost", not
 *          127.0.0.1: the server's default HOST=localhost binds only ::1 on
 *          some systems (Windows with Node 24 does), and fetch tries both
 *          address families for "localhost".
 * Token:   MOONSURF_TOKEN, else "token" in the JSON file at MOONSURF_SETTINGS,
 *          else "token" in Moonsurf Desktop's settings.json:
 *            Windows  %APPDATA%\ai.moonsurf.desktop\settings.json
 *            macOS    ~/Library/Application Support/ai.moonsurf.desktop/settings.json
 *            Linux    ${XDG_CONFIG_HOME:-~/.config}/ai.moonsurf.desktop/settings.json
 *          Read again on every request, so a reset token takes effect at once.
 *
 * Dual-era on its stdio side, like the server (see mcp-protocol.ts):
 * - Modern (2026-07-28) requests, those carrying
 *   params._meta["io.modelcontextprotocol/protocolVersion"], are checked
 *   (-32602 for missing _meta fields, -32022 for an unknown version) and
 *   forwarded statelessly with the MCP-Protocol-Version, Mcp-Method and
 *   Mcp-Name headers. A notifications/cancelled for one of them aborts its
 *   HTTP request, which is how Streamable HTTP cancels, and nothing more is
 *   written for it.
 * - initialize starts the legacy mode: the client's initialize is forwarded,
 *   and an upstream session is (re)opened lazily by replaying it whenever the
 *   server has forgotten it (404 after a restart). Notifications are
 *   forwarded when a session exists and never answered.
 *
 * While the server is not reachable the bridge answers on its own, in the
 * client's era: server/discover and initialize with what the server would
 * say, tools/list from the static tool definitions, ping with {}, and every
 * tools/call with a tool error saying Moonsurf isn't running. Offline modern
 * answers carry ttlMs 0, so a client re-asks once the server is up.
 *
 * This module must not import anything that starts the server.
 */

import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { createInterface } from 'readline';
import { toolDefinitions } from './tool-definitions.js';
import {
    ERROR_INTERNAL,
    ERROR_METHOD_NOT_FOUND,
    ERROR_PARSE,
    METHODS_WITH_NAME_HEADER,
    SERVER_NOT_RUNNING_MESSAGE,
    discoverResult,
    encodeHeaderValue,
    initializeResult,
    isJsonRpcNotification,
    isJsonRpcRequest,
    isModernMessage,
    metaProtocolVersion,
    modernListToolsResult,
    modernToolError,
    negotiateProtocolVersion,
    validateModernMeta,
    type JsonRpcMessage,
} from './mcp-protocol.js';

export const DESKTOP_APP_IDENTIFIER = 'ai.moonsurf.desktop';

const TOKEN_REJECTED_MESSAGE = 'Moonsurf refused this connection (the token does not match). Open Moonsurf Desktop and connect this app again.';

function log(message: string): void {
    process.stderr.write(`[Bridge] ${message}\n`);
}

/** Where Moonsurf Desktop keeps settings.json (Tauri's app config dir for its identifier). */
export function defaultSettingsPath(
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir(),
): string {
    if (platform === 'win32') {
        const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
        return join(appData, DESKTOP_APP_IDENTIFIER, 'settings.json');
    }
    if (platform === 'darwin') {
        return join(home, 'Library', 'Application Support', DESKTOP_APP_IDENTIFIER, 'settings.json');
    }
    const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== ''
        ? env.XDG_CONFIG_HOME
        : join(home, '.config');
    return join(configHome, DESKTOP_APP_IDENTIFIER, 'settings.json');
}

function readTokenFromFile(path: string): string | undefined {
    try {
        const text = readFileSync(path, 'utf8').replace(/^﻿/, '');
        const token = (JSON.parse(text) as { token?: unknown }).token;
        return typeof token === 'string' && token.length > 0 ? token : undefined;
    } catch {
        return undefined;
    }
}

/** MOONSURF_TOKEN, else MOONSURF_SETTINGS, else the desktop app's settings.json. */
export function resolveToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (env.MOONSURF_TOKEN) {
        return env.MOONSURF_TOKEN;
    }
    if (env.MOONSURF_SETTINGS) {
        return readTokenFromFile(env.MOONSURF_SETTINGS);
    }
    return readTokenFromFile(defaultSettingsPath(process.platform, env));
}

type Id = string | number;
type Request = JsonRpcMessage & { id: Id; method: string };

class Unreachable extends Error {}
class Cancelled extends Error {}
class UpstreamRefused extends Error {
    constructor(status: number) {
        super(`Moonsurf server refused the bridge (HTTP ${status})`);
    }
}

interface UpstreamAnswer {
    status: number;
    sessionId?: string;
    messages: JsonRpcMessage[];
}

interface PostOptions {
    /** Send the legacy session headers. */
    session?: boolean;
    headers?: Record<string, string>;
    signal?: AbortSignal;
}

/** Parses either a JSON body or an SSE stream of JSON-RPC messages. */
function parseUpstreamBody(contentType: string, text: string): JsonRpcMessage[] {
    if (!text.trim()) return [];
    if (contentType.includes('text/event-stream')) {
        const messages: JsonRpcMessage[] = [];
        for (const event of text.split(/\r?\n\r?\n/)) {
            const data = event.split(/\r?\n/)
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).replace(/^ /, ''))
                .join('\n');
            if (data) {
                try { messages.push(JSON.parse(data)); } catch { /* skip */ }
            }
        }
        return messages;
    }
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
}

export class StdioBridge {
    private readonly url: string;
    private sessionId: string | undefined;
    private protocolVersion: string | undefined;
    /** The client's own initialize params, replayed whenever a new upstream session is needed. */
    private clientInitParams: Record<string, unknown> | undefined;
    private sessionPromise: Promise<void> | null = null;
    /** The client's initialize while it is being forwarded; legacy traffic waits for it. */
    private initializing: Promise<unknown> | null = null;
    private reachable: boolean | undefined;
    /** Modern requests in flight, by JSON-RPC id, so notifications/cancelled can abort them. */
    private readonly inFlight = new Map<Id, AbortController>();

    constructor(
        private readonly write: (message: unknown) => void,
        port: number = Number(process.env.MOONSURF_PORT) || 3300,
    ) {
        this.url = `http://localhost:${port}/mcp`;
    }

    private setReachable(reachable: boolean): void {
        if (this.reachable !== reachable) {
            log(reachable ? `Connected to ${this.url}` : `Moonsurf server not reachable at ${this.url}; answering locally`);
        }
        this.reachable = reachable;
    }

    private async post(body: unknown, options: PostOptions = {}): Promise<UpstreamAnswer> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            // Lets /clients show this traffic as coming through the bridge.
            'X-Moonsurf-Bridge': 'stdio',
            ...options.headers,
        };
        const token = resolveToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
        if (options.session && this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
        if (options.session && this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;

        let response: Response;
        let text: string;
        try {
            response = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: options.signal });
            text = await response.text();
        } catch (error) {
            if (options.signal?.aborted) throw new Cancelled();
            this.setReachable(false);
            throw new Unreachable(error instanceof Error ? error.message : String(error));
        }
        this.setReachable(true);

        let messages: JsonRpcMessage[] = [];
        try {
            messages = parseUpstreamBody(response.headers.get('content-type') || '', text);
        } catch {
            messages = [];
        }
        return {
            status: response.status,
            sessionId: response.headers.get('mcp-session-id') || undefined,
            messages,
        };
    }

    /** Handles one line from stdin. */
    async handleLine(line: string): Promise<void> {
        if (!line.trim()) return;
        let message: unknown;
        try {
            message = JSON.parse(line);
        } catch {
            this.write({ jsonrpc: '2.0', id: null, error: { code: ERROR_PARSE, message: 'Parse error' } });
            return;
        }
        // Batches over stdio are rare; handle each element and answer each request on its own line.
        const messages = Array.isArray(message) ? message : [message];
        await Promise.all(messages.map(m => this.handleMessage(m)));
    }

    async handleMessage(message: unknown): Promise<void> {
        if (isJsonRpcNotification(message)) {
            await this.handleNotification(message);
            return;
        }
        if (!isJsonRpcRequest(message)) {
            // A response from the client: the server never sends requests, so nothing to forward.
            return;
        }
        if (message.method !== 'initialize' && isModernMessage(message)) {
            await this.handleModern(message);
            return;
        }
        await this.handleLegacy(message);
    }

    // -----------------------------------------------------------------------
    // Modern (2026-07-28): stateless, one HTTP request per JSON-RPC request
    // -----------------------------------------------------------------------

    private async handleModern(message: Request): Promise<void> {
        const metaError = validateModernMeta(message);
        if (metaError) {
            this.write({ jsonrpc: '2.0', id: message.id, error: metaError });
            return;
        }

        const headers: Record<string, string> = {
            'MCP-Protocol-Version': metaProtocolVersion(message) as string,
            'Mcp-Method': message.method,
        };
        const nameField = METHODS_WITH_NAME_HEADER[message.method];
        const nameValue = nameField ? message.params?.[nameField] : undefined;
        if (typeof nameValue === 'string') {
            headers['Mcp-Name'] = encodeHeaderValue(nameValue);
        }

        const controller = new AbortController();
        this.inFlight.set(message.id, controller);
        try {
            const answer = await this.post(message, { headers, signal: controller.signal });
            if (controller.signal.aborted) return;
            const reply = answer.messages.find(m => m.id === message.id);
            if (reply) {
                this.write(reply);
            } else if (answer.status === 401 || answer.status === 403) {
                this.write(this.modernLocalAnswer(message, true));
            } else {
                this.write({
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: ERROR_INTERNAL, message: `Moonsurf server answered HTTP ${answer.status}` },
                });
            }
        } catch (error) {
            if (error instanceof Cancelled || controller.signal.aborted) return;
            this.write(this.modernLocalAnswer(message, false));
        } finally {
            this.inFlight.delete(message.id);
        }
    }

    /** Offline (or token refused) answers in 2026-07-28 shape. ttlMs 0: re-ask once the server is up. */
    private modernLocalAnswer(message: Request, refused: boolean): unknown {
        const text = refused ? TOKEN_REJECTED_MESSAGE : SERVER_NOT_RUNNING_MESSAGE;
        switch (message.method) {
            case 'server/discover':
                return { jsonrpc: '2.0', id: message.id, result: discoverResult(0) };
            case 'tools/list':
                return { jsonrpc: '2.0', id: message.id, result: modernListToolsResult(toolDefinitions, 0) };
            case 'tools/call':
                return { jsonrpc: '2.0', id: message.id, result: modernToolError(text) };
            default:
                return refused
                    ? { jsonrpc: '2.0', id: message.id, error: { code: ERROR_INTERNAL, message: text } }
                    : { jsonrpc: '2.0', id: message.id, error: { code: ERROR_METHOD_NOT_FOUND, message: `Method not found: ${message.method}` } };
        }
    }

    private async handleNotification(message: JsonRpcMessage & { method: string }): Promise<void> {
        if (message.method === 'notifications/cancelled') {
            const requestId = message.params?.requestId as Id | undefined;
            const controller = requestId !== undefined ? this.inFlight.get(requestId) : undefined;
            if (controller) {
                // Streamable HTTP cancels by closing the request's stream.
                controller.abort();
                return;
            }
        }
        if (isModernMessage(message)) {
            // 2026-07-28 defines no other client notifications over HTTP.
            return;
        }
        await this.forwardLegacyNotification(message);
    }

    // -----------------------------------------------------------------------
    // Legacy (initialize-based): one upstream session
    // -----------------------------------------------------------------------

    private async handleLegacy(message: Request): Promise<void> {
        try {
            let reply: unknown;
            if (message.method === 'initialize') {
                const init = this.handleInitialize(message);
                this.initializing = init;
                try {
                    reply = await init;
                } finally {
                    if (this.initializing === init) this.initializing = null;
                }
            } else {
                reply = await this.forwardLegacyRequest(message);
            }
            this.write(reply);
        } catch (error) {
            this.write(this.legacyLocalAnswer(message, error));
        }
    }

    /** Opens an upstream session by replaying the client's initialize. Concurrent callers share one attempt. */
    private async ensureSession(): Promise<void> {
        await this.waitForInitialize();
        if (this.sessionId) return;
        if (!this.sessionPromise) {
            this.sessionPromise = this.openSession().finally(() => { this.sessionPromise = null; });
        }
        return this.sessionPromise;
    }

    private async waitForInitialize(): Promise<void> {
        if (this.initializing) {
            await this.initializing.catch(() => undefined);
        }
    }

    private async openSession(): Promise<void> {
        const params = this.clientInitParams ?? {
            protocolVersion: negotiateProtocolVersion(undefined),
            capabilities: {},
            clientInfo: { name: 'moonsurf-stdio-bridge', version: '1' },
        };
        const answer = await this.post({ jsonrpc: '2.0', id: 'moonsurf-bridge-init', method: 'initialize', params });
        this.adoptSession(answer);
        await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { session: true }).catch(() => undefined);
    }

    private adoptSession(answer: UpstreamAnswer): void {
        if (answer.status === 401 || answer.status === 403) {
            throw new UpstreamRefused(answer.status);
        }
        if (answer.status !== 200 || !answer.sessionId) {
            throw new Error(`initialize failed with HTTP ${answer.status}`);
        }
        this.sessionId = answer.sessionId;
        const result = answer.messages[0]?.result as { protocolVersion?: string } | undefined;
        this.protocolVersion = result?.protocolVersion;
        log(`Session ${this.sessionId} (protocol ${this.protocolVersion})`);
    }

    private async handleInitialize(message: Request): Promise<unknown> {
        this.clientInitParams = message.params;
        // A client re-initializing gets a fresh upstream session too.
        this.sessionId = undefined;
        this.protocolVersion = undefined;
        try {
            const answer = await this.post({ jsonrpc: '2.0', id: message.id, method: 'initialize', params: message.params });
            this.adoptSession(answer);
            const reply = answer.messages.find(m => m.id === message.id);
            if (reply) return reply;
        } catch (error) {
            if (!(error instanceof Unreachable)) {
                log(`initialize forwarded with an error: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        // Not reachable (or refused): answer exactly as the server would, so the client can list tools.
        return { jsonrpc: '2.0', id: message.id, result: initializeResult(message.params) };
    }

    private async forwardLegacyRequest(message: Request): Promise<unknown> {
        for (let attempt = 0; attempt < 2; attempt++) {
            await this.ensureSession();
            const answer = await this.post(message, { session: true });
            if (answer.status === 404 || (answer.status === 400 && attempt === 0 && !answer.messages.some(m => m.id === message.id))) {
                // The server restarted (session unknown) or lost track of us: start over once.
                log(`Upstream session ended (HTTP ${answer.status}); opening a new one`);
                this.sessionId = undefined;
                continue;
            }
            if (answer.status === 401 || answer.status === 403) {
                throw new UpstreamRefused(answer.status);
            }
            const reply = answer.messages.find(m => m.id === message.id);
            if (reply) return reply;
            return {
                jsonrpc: '2.0',
                id: message.id,
                error: { code: ERROR_INTERNAL, message: `Moonsurf server answered HTTP ${answer.status}` },
            };
        }
        return { jsonrpc: '2.0', id: message.id, error: { code: ERROR_INTERNAL, message: 'Could not open a session with the Moonsurf server' } };
    }

    private async forwardLegacyNotification(message: JsonRpcMessage): Promise<void> {
        await this.waitForInitialize();
        if (!this.sessionId) return;
        try {
            await this.post(message, { session: true });
        } catch {
            /* notifications get no answer either way */
        }
    }

    /** What to answer a legacy request when the server could not be used for it. */
    private legacyLocalAnswer(message: Request, error: unknown): unknown {
        const refused = error instanceof UpstreamRefused;
        if (!refused && !(error instanceof Unreachable)) {
            log(`Request ${message.method} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const text = refused ? TOKEN_REJECTED_MESSAGE : SERVER_NOT_RUNNING_MESSAGE;
        switch (message.method) {
            case 'tools/list':
                return { jsonrpc: '2.0', id: message.id, result: { tools: toolDefinitions } };
            case 'tools/call':
                return {
                    jsonrpc: '2.0',
                    id: message.id,
                    result: { content: [{ type: 'text', text }], isError: true },
                };
            case 'ping':
                return { jsonrpc: '2.0', id: message.id, result: {} };
            default:
                return { jsonrpc: '2.0', id: message.id, error: { code: ERROR_INTERNAL, message: text } };
        }
    }
}

/** Runs the bridge on this process's stdin/stdout until stdin closes. */
export async function runStdioBridge(): Promise<void> {
    const bridge = new StdioBridge(message => {
        process.stdout.write(JSON.stringify(message) + '\n');
    });

    log(`Moonsurf stdio bridge forwarding to http://localhost:${Number(process.env.MOONSURF_PORT) || 3300}/mcp`);

    const pending = new Set<Promise<void>>();
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
        const p = bridge.handleLine(line).catch(error => {
            log(`Unexpected error: ${error instanceof Error ? error.stack : String(error)}`);
        });
        pending.add(p);
        void p.finally(() => pending.delete(p));
    });

    await new Promise<void>(resolve => rl.once('close', () => resolve()));
    await Promise.allSettled([...pending]);
}
