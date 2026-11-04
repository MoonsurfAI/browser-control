/**
 * Which MCP clients have talked to this server, so Moonsurf Desktop can tell
 * when an AI app it just connected has actually started calling (the plan's
 * "Restart Claude to finish" note).
 *
 * Fed from the client's own identity: `initialize` params.clientInfo on the
 * session-based revisions, `_meta["io.modelcontextprotocol/clientInfo"]` on
 * 2026-07-28. Requests forwarded by the stdio bridge are marked with the
 * X-Moonsurf-Bridge header. Served at GET /clients (token-protected).
 *
 * Nothing here is persisted; a server restart forgets every client.
 */

import type { IncomingMessage } from 'http';

export type ClientTransport = 'mcp' | 'sse' | 'stdio-bridge';

export interface SeenClient {
    name: string;
    version?: string;
    transport: ClientTransport;
    firstSeen: number;
    lastSeen: number;
}

/** Header the stdio bridge adds to every upstream request. */
export const BRIDGE_HEADER = 'x-moonsurf-bridge';

const MAX_CLIENTS = 50;
const MAX_FIELD_LENGTH = 100;

const clients = new Map<string, SeenClient>();

function clean(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim().slice(0, MAX_FIELD_LENGTH);
    return trimmed.length > 0 ? trimmed : undefined;
}

/** The transport a request arrived on, given the HTTP route it used. */
export function transportFor(req: IncomingMessage, route: 'mcp' | 'sse'): ClientTransport {
    return req.headers[BRIDGE_HEADER] ? 'stdio-bridge' : route;
}

/**
 * Record a client from a clientInfo-shaped value ({ name, version }).
 * Values that are not objects with a name are ignored.
 */
export function recordClient(clientInfo: unknown, transport: ClientTransport, now: number = Date.now()): void {
    if (typeof clientInfo !== 'object' || clientInfo === null) return;
    const info = clientInfo as Record<string, unknown>;
    const name = clean(info.name);
    if (!name) return;
    const version = clean(info.version);

    const key = `${transport}\u0000${name}`;
    const existing = clients.get(key);
    if (existing) {
        existing.lastSeen = now;
        if (version) existing.version = version;
        // Re-insert so the map stays ordered by most recent use.
        clients.delete(key);
        clients.set(key, existing);
        return;
    }

    clients.set(key, { name, version, transport, firstSeen: now, lastSeen: now });
    while (clients.size > MAX_CLIENTS) {
        const oldest = clients.keys().next().value;
        if (oldest === undefined) break;
        clients.delete(oldest);
    }
}

/** Most recently seen first. */
export function listClients(): SeenClient[] {
    return [...clients.values()].reverse().map(c => ({ ...c }));
}

/** For tests. */
export function resetClients(): void {
    clients.clear();
}
