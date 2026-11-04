/**
 * MCP protocol constants shared by the server (mcp-handler.ts, both HTTP
 * transports) and the stdio bridge. Kept free of server imports so the
 * bridge can load it without starting anything.
 *
 * Moonsurf speaks the initialize-based ("legacy" in the 2026-07-28 spec)
 * protocol revisions. A client that also speaks 2026-07-28 detects that from
 * a 400 without a modern error body and falls back to initialize; see
 * streamable-http-transport.ts.
 */

import { VERSION } from './version.js';

/** Newest first. The first entry is offered when a client asks for a version we do not know. */
export const SUPPORTED_PROTOCOL_VERSIONS = [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
] as const;

export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

/**
 * What Streamable HTTP assumes when a request carries no MCP-Protocol-Version
 * header (clients older than 2025-06-18 did not send one).
 */
export const DEFAULT_HTTP_PROTOCOL_VERSION = '2025-03-26';

export const SERVER_INFO = {
    name: 'moonsurf-mcp',
    version: VERSION,
};

export const SERVER_CAPABILITIES = {
    tools: {},
};

export function isSupportedProtocolVersion(version: unknown): boolean {
    return typeof version === 'string'
        && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

/** Version negotiation for initialize: echo the client's version when we support it, else offer our latest. */
export function negotiateProtocolVersion(requested: unknown): string {
    return isSupportedProtocolVersion(requested) ? (requested as string) : LATEST_PROTOCOL_VERSION;
}

/** The result of an initialize request, identical on every transport and in the bridge's offline answer. */
export function initializeResult(params?: Record<string, unknown>) {
    return {
        protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
        serverInfo: SERVER_INFO,
        capabilities: SERVER_CAPABILITIES,
    };
}

/** D3: what browser_instance new/close answer when MOONSURF_BROWSER_LAUNCH=off. */
export const BROWSER_LAUNCH_OFF_MESSAGE = 'Moonsurf Desktop uses your own Chrome. Open Chrome to connect it.';

/** D7: what the stdio bridge answers to tool calls while the server is not reachable. */
export const SERVER_NOT_RUNNING_MESSAGE = "Moonsurf isn't running. Open Moonsurf Desktop.";

export interface JsonRpcMessage {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
}

/** A request has a method and an id; a notification has a method and no id. */
export function isJsonRpcRequest(message: unknown): message is JsonRpcMessage & { method: string; id: string | number } {
    if (typeof message !== 'object' || message === null) return false;
    const m = message as JsonRpcMessage;
    return typeof m.method === 'string' && m.id !== undefined && m.id !== null;
}

export function isJsonRpcNotification(message: unknown): message is JsonRpcMessage & { method: string } {
    if (typeof message !== 'object' || message === null) return false;
    const m = message as JsonRpcMessage;
    return typeof m.method === 'string' && (m.id === undefined || m.id === null);
}
