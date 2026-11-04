/**
 * Streamable HTTP transport at /mcp (D6), next to the older HTTP+SSE
 * transport at /sse + /message. Both feed handleMCPRequest().
 *
 * Dual-era, as the 2026-07-28 specification defines it (basic/versioning,
 * "Backward Compatibility"): the era is chosen per request.
 *
 * Modern (2026-07-28), selected by a request whose params._meta carries
 * io.modelcontextprotocol/protocolVersion (or, without one, by a
 * non-legacy MCP-Protocol-Version header and no session):
 * - stateless: no initialize, no session; an Mcp-Session-Id header is ignored;
 * - one JSON-RPC request or notification per POST (no batches);
 * - headers validated against the body (transports/streamable-http, "Server
 *   Validation"): MCP-Protocol-Version and Mcp-Method on every request,
 *   Mcp-Name on tools/call; missing or different -> 400 HeaderMismatch
 *   (-32020);
 * - required _meta fields missing -> 400 Invalid params (-32602);
 * - an unknown version -> 400 UnsupportedProtocolVersionError (-32022) with
 *   data.supported / data.requested;
 * - server/discover, tools/list, tools/call; anything else -> 404 with
 *   Method not found (-32601);
 * - results carry resultType, _meta["io.modelcontextprotocol/serverInfo"],
 *   and ttlMs/cacheScope where caching applies.
 *
 * Legacy (2025-03-26 to 2025-11-25), selected by initialize:
 * - one JSON-RPC message or a batch per POST; notifications alone -> 202;
 * - initialize mints an Mcp-Session-Id that every later request must carry:
 *   missing -> 400, unknown or ended -> 404 (a server restart forgets them);
 * - MCP-Protocol-Version must be a legacy revision (400 otherwise); absent
 *   means 2025-03-26;
 * - DELETE /mcp ends a session.
 * The 400 for a missing session uses -32600, not a modern code, so a
 * dual-era client that did not send modern _meta reads it as "legacy" and
 * falls back to initialize, as the spec intends.
 *
 * GET /mcp answers 405 in both eras: this server sends nothing unprompted.
 *
 * Host/Origin checks (the local guard) and token auth run in http-server.ts
 * before this handler is reached.
 */

import { randomUUID } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { handleMCPRequest } from './mcp-handler.js';
import { recordClient, transportFor } from './client-registry.js';
import { toolDefinitions, actionToToolMap } from './tool-definitions.js';
import {
    DEFAULT_HTTP_PROTOCOL_VERSION,
    ERROR_HEADER_MISMATCH,
    ERROR_INVALID_PARAMS,
    ERROR_INVALID_REQUEST,
    ERROR_METHOD_NOT_FOUND,
    ERROR_PARSE,
    LEGACY_PROTOCOL_VERSIONS,
    META_CLIENT_INFO,
    METHODS_WITH_NAME_HEADER,
    decodeHeaderValue,
    discoverResult,
    isJsonRpcNotification,
    isJsonRpcRequest,
    isLegacyProtocolVersion,
    isModernMessage,
    metaProtocolVersion,
    modernListToolsResult,
    modernResult,
    negotiateProtocolVersion,
    validateModernMeta,
    type JsonRpcError,
    type JsonRpcMessage,
} from './mcp-protocol.js';

export const MCP_PATH = '/mcp';

interface Session {
    id: string;
    protocolVersion: string;
    createdAt: number;
    lastSeen: number;
}

/** Legacy sessions hold no resources, only an id; the cap stops a misbehaving client from growing the map forever. */
const MAX_SESSIONS = 1000;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const sessions = new Map<string, Session>();

/** Consolidated tool names and the original per-action names, which tools/call also accepts. */
const KNOWN_TOOL_NAMES = new Set<string>([
    ...toolDefinitions.map(tool => tool.name),
    ...Object.values(actionToToolMap).flatMap(actions => Object.values(actions)),
]);

export function getStreamableSessionCount(): number {
    return sessions.size;
}

function pruneSessions(now: number): void {
    for (const [id, session] of sessions) {
        if (now - session.lastSeen > SESSION_IDLE_MS) {
            sessions.delete(id);
        }
    }
    // Map iteration is insertion order, so this drops the oldest first.
    while (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest === undefined) break;
        sessions.delete(oldest);
    }
}

function header(req: IncomingMessage, name: string): string | undefined {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
}

type ExtraHeaders = Record<string, string>;
type Id = string | number | null;

function send(res: ServerResponse, status: number, body: unknown, extra: ExtraHeaders): void {
    if (body === undefined) {
        res.writeHead(status, extra);
        res.end();
        return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
    res.end(JSON.stringify(body));
}

function errorResponse(error: JsonRpcError, id?: Id) {
    // The schema makes `id` optional on error responses; leave it out when the request had none.
    return id === undefined || id === null
        ? { jsonrpc: '2.0', error }
        : { jsonrpc: '2.0', id, error };
}

function rpcError(code: number, message: string, id: Id = null) {
    return { jsonrpc: '2.0', id, error: { code, message } };
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

/** True when the client can take a JSON answer. A missing Accept header is taken as yes. */
function acceptsJson(req: IncomingMessage): boolean {
    const accept = header(req, 'accept');
    if (!accept) return true;
    return accept.split(',').some(part => {
        const type = part.split(';')[0].trim().toLowerCase();
        return type === 'application/json' || type === 'application/*' || type === '*/*';
    });
}

/**
 * Handle a request to /mcp. `corsHeaders` are added to every answer (empty
 * unless CORS is enabled). Returns once the response is sent.
 */
export async function handleStreamableHttp(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: ExtraHeaders = {},
): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET') {
        send(res, 405, rpcError(-32000, 'Method Not Allowed: this server does not offer a standalone SSE stream'), {
            ...corsHeaders,
            Allow: 'POST, DELETE',
        });
        return;
    }

    if (method === 'DELETE') {
        handleDelete(req, res, corsHeaders);
        return;
    }

    if (method !== 'POST') {
        send(res, 405, rpcError(-32000, 'Method Not Allowed'), { ...corsHeaders, Allow: 'POST, DELETE' });
        return;
    }

    if (!acceptsJson(req)) {
        send(res, 406, rpcError(-32000, 'Not Acceptable: client must accept application/json'), corsHeaders);
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(await readBody(req));
    } catch {
        send(res, 400, rpcError(ERROR_PARSE, 'Parse error'), corsHeaders);
        return;
    }

    const isBatch = Array.isArray(parsed);
    const messages: unknown[] = isBatch ? parsed as unknown[] : [parsed];
    if (messages.length === 0 || messages.some(m => typeof m !== 'object' || m === null || Array.isArray(m))) {
        send(res, 400, rpcError(ERROR_INVALID_REQUEST, 'Invalid Request'), corsHeaders);
        return;
    }

    if (messages.some(isModernMessage)) {
        if (isBatch) {
            send(res, 400, rpcError(ERROR_INVALID_REQUEST, 'Invalid Request: a 2026-07-28 request must be the only message in its POST body'), corsHeaders);
            return;
        }
        await handleModern(req, res, messages[0] as JsonRpcMessage, corsHeaders);
        return;
    }

    const initialize = messages.find(m => isJsonRpcRequest(m) && m.method === 'initialize');
    if (initialize) {
        if (messages.length > 1) {
            send(res, 400, rpcError(ERROR_INVALID_REQUEST, 'Invalid Request: initialize must not be part of a batch'), corsHeaders);
            return;
        }
        await handleInitialize(req, initialize as { id: string | number; method: string; params?: Record<string, unknown> }, res, corsHeaders);
        return;
    }

    // Neither era is explicit: no modern _meta and no initialize. With no
    // session and a non-legacy MCP-Protocol-Version header the client meant
    // a modern request but left out the required _meta.
    const versionHeader = header(req, 'mcp-protocol-version');
    if (!isBatch && !header(req, 'mcp-session-id') && versionHeader !== undefined && !isLegacyProtocolVersion(versionHeader)) {
        await handleModern(req, res, messages[0] as JsonRpcMessage, corsHeaders);
        return;
    }

    await handleLegacy(req, res, messages, isBatch, corsHeaders);
}

// ---------------------------------------------------------------------------
// Modern (2026-07-28)
// ---------------------------------------------------------------------------

function validateHeaders(req: IncomingMessage, message: JsonRpcMessage, bodyVersion: string): JsonRpcError | null {
    const mismatch = (text: string): JsonRpcError => ({ code: ERROR_HEADER_MISMATCH, message: `Header mismatch: ${text}` });

    const versionHeader = header(req, 'mcp-protocol-version');
    if (versionHeader === undefined) return mismatch('MCP-Protocol-Version header is required');
    if (versionHeader !== bodyVersion) {
        return mismatch(`MCP-Protocol-Version header value '${versionHeader}' does not match body value '${bodyVersion}'`);
    }

    // Header requirements for notification POSTs are not defined by 2026-07-28.
    if (!isJsonRpcRequest(message)) return null;

    const methodHeader = header(req, 'mcp-method');
    if (methodHeader === undefined) return mismatch('Mcp-Method header is required');
    if (methodHeader !== message.method) {
        return mismatch(`Mcp-Method header value '${methodHeader}' does not match body value '${message.method}'`);
    }

    const nameField = METHODS_WITH_NAME_HEADER[message.method];
    if (nameField) {
        const rawName = header(req, 'mcp-name');
        if (rawName === undefined) return mismatch('Mcp-Name header is required');
        const name = decodeHeaderValue(rawName);
        if (name === null) return mismatch('Mcp-Name header value is not valid Base64');
        const bodyName = message.params?.[nameField];
        if (name !== bodyName) {
            return mismatch(`Mcp-Name header value '${name}' does not match body value '${String(bodyName)}'`);
        }
    }

    // Mcp-Param-* headers: none of our tools declares x-mcp-header, so
    // there are none to recognize; unrecognized ones are ignored.
    return null;
}

async function handleModern(
    req: IncomingMessage,
    res: ServerResponse,
    message: JsonRpcMessage,
    corsHeaders: ExtraHeaders,
): Promise<void> {
    const id = isJsonRpcRequest(message) ? message.id : undefined;
    const fail = (status: number, error: JsonRpcError) => send(res, status, errorResponse(error, id), corsHeaders);

    if (typeof message.method !== 'string') {
        fail(400, { code: ERROR_INVALID_REQUEST, message: 'Invalid Request: clients must not send responses' });
        return;
    }

    // Required _meta fields (protocol version, client capabilities). A
    // missing one makes the request malformed; an unknown version gets
    // UnsupportedProtocolVersionError. The version check runs after the
    // header checks so a header naming a different version is a mismatch.
    const bodyVersion = metaProtocolVersion(message);
    const metaError = validateModernMeta(message);
    if (metaError && metaError.code === ERROR_INVALID_PARAMS) {
        fail(400, metaError);
        return;
    }

    const headerError = validateHeaders(req, message, bodyVersion as string);
    if (headerError) {
        fail(400, headerError);
        return;
    }

    if (metaError) {
        fail(400, metaError);
        return;
    }

    if (!isJsonRpcRequest(message)) {
        // A notification: accepted, nothing to do (2026-07-28 defines no
        // client-to-server notifications over Streamable HTTP).
        console.error(`[MCP-HTTP] Notification (2026-07-28): ${message.method}`);
        send(res, 202, undefined, corsHeaders);
        return;
    }

    console.error(`[MCP-HTTP] Request (2026-07-28): ${message.method}`);
    const meta = (message.params as Record<string, unknown> | undefined)?._meta as Record<string, unknown> | undefined;
    recordClient(meta?.[META_CLIENT_INFO], transportFor(req, 'mcp'));
    const answer = await serveModernRequest(message);
    send(res, answer.status, answer.body, corsHeaders);
}

async function serveModernRequest(
    message: JsonRpcMessage & { id: string | number; method: string },
): Promise<{ status: number; body: unknown }> {
    const { id } = message;
    const ok = (result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id, result } });

    switch (message.method) {
        case 'server/discover':
            return ok(discoverResult());

        case 'tools/list': {
            const legacy = await handleMCPRequest({ jsonrpc: '2.0', id, method: 'tools/list' });
            return ok(modernListToolsResult((legacy.result as { tools: unknown }).tools));
        }

        case 'tools/call': {
            const name = message.params?.name;
            if (typeof name !== 'string' || !KNOWN_TOOL_NAMES.has(name)) {
                return {
                    status: 200,
                    body: errorResponse({ code: ERROR_INVALID_PARAMS, message: `Unknown tool: ${String(name)}` }, id),
                };
            }
            const { _meta: _ignored, ...params } = message.params ?? {};
            const answer = await handleMCPRequest({ jsonrpc: '2.0', id, method: 'tools/call', params });
            if (answer.error) {
                return { status: 200, body: errorResponse(answer.error, id) };
            }
            return ok(modernResult(answer.result));
        }

        default:
            // Includes initialize-era methods such as ping, which 2026-07-28 does not define.
            return {
                status: 404,
                body: errorResponse({ code: ERROR_METHOD_NOT_FOUND, message: `Method not found: ${message.method}` }, id),
            };
    }
}

// ---------------------------------------------------------------------------
// Legacy (initialize-based)
// ---------------------------------------------------------------------------

function handleDelete(req: IncomingMessage, res: ServerResponse, corsHeaders: ExtraHeaders): void {
    const sessionId = header(req, 'mcp-session-id');
    if (!sessionId) {
        send(res, 400, rpcError(ERROR_INVALID_REQUEST, 'Bad Request: Mcp-Session-Id header is required'), corsHeaders);
        return;
    }
    if (!sessions.delete(sessionId)) {
        send(res, 404, rpcError(-32001, 'Session not found'), corsHeaders);
        return;
    }
    console.error(`[MCP-HTTP] Session ended: ${sessionId}`);
    send(res, 204, undefined, corsHeaders);
}

async function handleLegacy(
    req: IncomingMessage,
    res: ServerResponse,
    messages: unknown[],
    isBatch: boolean,
    corsHeaders: ExtraHeaders,
): Promise<void> {
    const sessionId = header(req, 'mcp-session-id');
    if (!sessionId) {
        send(res, 400, rpcError(ERROR_INVALID_REQUEST, 'Bad Request: no session. Send initialize first, then the Mcp-Session-Id header it returns.'), corsHeaders);
        return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
        send(res, 404, rpcError(-32001, 'Session not found. Send initialize to start a new session.'), corsHeaders);
        return;
    }

    const protocolVersion = header(req, 'mcp-protocol-version') ?? DEFAULT_HTTP_PROTOCOL_VERSION;
    if (!isLegacyProtocolVersion(protocolVersion)) {
        send(res, 400, rpcError(ERROR_INVALID_REQUEST, `Bad Request: unsupported MCP-Protocol-Version "${protocolVersion}" for an initialize session. Supported: ${LEGACY_PROTOCOL_VERSIONS.join(', ')}`), corsHeaders);
        return;
    }

    session.lastSeen = Date.now();
    const extra = { ...corsHeaders, 'Mcp-Session-Id': session.id };

    const requests = messages.filter(isJsonRpcRequest);
    for (const m of messages) {
        if (isJsonRpcNotification(m)) {
            console.error(`[MCP-HTTP] Notification: ${m.method}`);
        }
    }

    // Only notifications and/or responses: accepted, no body.
    if (requests.length === 0) {
        send(res, 202, undefined, extra);
        return;
    }

    const responses = await Promise.all(requests.map(async request => {
        console.error(`[MCP-HTTP] Request: ${request.method}`);
        return handleMCPRequest({
            jsonrpc: '2.0',
            id: request.id,
            method: request.method,
            params: request.params,
        });
    }));

    send(res, 200, isBatch ? responses : responses[0], extra);
}

async function handleInitialize(
    req: IncomingMessage,
    request: { id: string | number; method: string; params?: Record<string, unknown> },
    res: ServerResponse,
    corsHeaders: ExtraHeaders,
): Promise<void> {
    const now = Date.now();
    pruneSessions(now);
    recordClient(request.params?.clientInfo, transportFor(req, 'mcp'), now);

    const response = await handleMCPRequest({
        jsonrpc: '2.0',
        id: request.id,
        method: 'initialize',
        params: request.params,
    });

    const session: Session = {
        id: randomUUID(),
        protocolVersion: negotiateProtocolVersion(request.params?.protocolVersion),
        createdAt: now,
        lastSeen: now,
    };
    sessions.set(session.id, session);
    console.error(`[MCP-HTTP] Session started: ${session.id} (protocol ${session.protocolVersion})`);

    send(res, 200, response, { ...corsHeaders, 'Mcp-Session-Id': session.id });
}

