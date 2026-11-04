/**
 * Streamable HTTP transport at /mcp (D6), next to the older HTTP+SSE
 * transport at /sse + /message. Both feed handleMCPRequest().
 *
 * Implements the initialize-based revisions 2025-03-26 to 2025-11-25:
 * - POST /mcp carries one JSON-RPC message or a batch (batches were part of
 *   2025-03-26 only, accepted for any version). Requests are answered with
 *   application/json; notifications and responses alone get 202 and no body.
 * - initialize mints an Mcp-Session-Id (response header). Every later request
 *   must carry it: missing -> 400, unknown or ended -> 404, so the client
 *   starts a new session (a server restart forgets every session).
 * - MCP-Protocol-Version must be a supported revision (400 otherwise); when
 *   absent, 2025-03-26 is assumed, as the spec allows.
 * - DELETE /mcp ends a session. GET /mcp answers 405: this server never sends
 *   server-initiated messages, so it offers no standalone SSE stream.
 *
 * A 2026-07-28 ("modern") client sends no initialize and no session. It gets a
 * 400 whose body is a plain -32600 error rather than a modern error code,
 * which is the signal the spec tells dual-era clients to fall back on.
 *
 * Host/Origin checks (the local guard) and token auth run in http-server.ts
 * before this handler is reached.
 */

import { randomUUID } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { handleMCPRequest } from './mcp-handler.js';
import {
    DEFAULT_HTTP_PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
    isJsonRpcNotification,
    isJsonRpcRequest,
    isSupportedProtocolVersion,
    negotiateProtocolVersion,
} from './mcp-protocol.js';

export const MCP_PATH = '/mcp';

interface Session {
    id: string;
    protocolVersion: string;
    createdAt: number;
    lastSeen: number;
}

/** Sessions hold no resources, only an id; the cap stops a misbehaving client from growing the map forever. */
const MAX_SESSIONS = 1000;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const sessions = new Map<string, Session>();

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

function send(res: ServerResponse, status: number, body: unknown, extra: ExtraHeaders): void {
    if (body === undefined) {
        res.writeHead(status, extra);
        res.end();
        return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
    res.end(JSON.stringify(body));
}

function rpcError(code: number, message: string, id: string | number | null = null) {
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
        const sessionId = header(req, 'mcp-session-id');
        if (!sessionId) {
            send(res, 400, rpcError(-32600, 'Bad Request: Mcp-Session-Id header is required'), corsHeaders);
            return;
        }
        if (!sessions.delete(sessionId)) {
            send(res, 404, rpcError(-32001, 'Session not found'), corsHeaders);
            return;
        }
        console.error(`[MCP-HTTP] Session ended: ${sessionId}`);
        send(res, 204, undefined, corsHeaders);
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
        send(res, 400, rpcError(-32700, 'Parse error'), corsHeaders);
        return;
    }

    const isBatch = Array.isArray(parsed);
    const messages: unknown[] = isBatch ? parsed as unknown[] : [parsed];
    if (messages.length === 0 || messages.some(m => typeof m !== 'object' || m === null || Array.isArray(m))) {
        send(res, 400, rpcError(-32600, 'Invalid Request'), corsHeaders);
        return;
    }

    const initialize = messages.find(m => isJsonRpcRequest(m) && m.method === 'initialize');
    if (initialize) {
        if (messages.length > 1) {
            send(res, 400, rpcError(-32600, 'Invalid Request: initialize must not be part of a batch'), corsHeaders);
            return;
        }
        await handleInitialize(initialize as { id: string | number; method: string; params?: Record<string, unknown> }, res, corsHeaders);
        return;
    }

    // Everything else needs a session.
    const sessionId = header(req, 'mcp-session-id');
    if (!sessionId) {
        send(res, 400, rpcError(-32600, 'Bad Request: no session. Send initialize first, then the Mcp-Session-Id header it returns.'), corsHeaders);
        return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
        send(res, 404, rpcError(-32001, 'Session not found. Send initialize to start a new session.'), corsHeaders);
        return;
    }

    const versionHeader = header(req, 'mcp-protocol-version');
    const protocolVersion = versionHeader ?? DEFAULT_HTTP_PROTOCOL_VERSION;
    if (!isSupportedProtocolVersion(protocolVersion)) {
        send(res, 400, rpcError(-32600, `Bad Request: unsupported MCP-Protocol-Version "${protocolVersion}". Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`), corsHeaders);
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
    request: { id: string | number; method: string; params?: Record<string, unknown> },
    res: ServerResponse,
    corsHeaders: ExtraHeaders,
): Promise<void> {
    const now = Date.now();
    pruneSessions(now);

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
