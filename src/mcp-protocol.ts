/**
 * MCP protocol constants and helpers shared by the server (mcp-handler.ts,
 * both HTTP transports) and the stdio bridge. Kept free of server imports so
 * the bridge can load it without starting anything.
 *
 * Moonsurf is "dual-era" in the sense of the 2026-07-28 specification
 * (basic/versioning, "Backward Compatibility with Initialization-Based
 * Versions"):
 * - modern (2026-07-28): every request carries its protocol version and
 *   client capabilities in params._meta and is served statelessly; there is
 *   no initialize and no session. server/discover advertises what we support.
 * - legacy (2024-11-05 to 2025-11-25): an initialize handshake selects the
 *   version, scoped to the session (HTTP) or the process (stdio).
 * A request carrying modern _meta selects modern behaviour; initialize
 * selects legacy behaviour. Both are served concurrently.
 */

import { VERSION } from './version.js';

/** Initialization-based revisions, newest first. The first is offered when initialize asks for one we do not know. */
export const LEGACY_PROTOCOL_VERSIONS = [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
] as const;

/** Per-request-metadata revisions, newest first. */
export const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'] as const;

/** Everything we speak, newest first: DiscoverResult.supportedVersions and UnsupportedProtocolVersionError data.supported. */
export const ALL_PROTOCOL_VERSIONS: readonly string[] = [...MODERN_PROTOCOL_VERSIONS, ...LEGACY_PROTOCOL_VERSIONS];

export const LATEST_LEGACY_PROTOCOL_VERSION = LEGACY_PROTOCOL_VERSIONS[0];
export const LATEST_MODERN_PROTOCOL_VERSION = MODERN_PROTOCOL_VERSIONS[0];

/**
 * What a legacy Streamable HTTP request without an MCP-Protocol-Version
 * header is taken to be (clients older than 2025-06-18 did not send one).
 */
export const DEFAULT_HTTP_PROTOCOL_VERSION = '2025-03-26';

/** Reserved _meta keys (2026-07-28 basic/index, "_meta"). */
export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

/** JSON-RPC error codes. -32020 to -32022 are defined by the MCP specification (2026-07-28). */
export const ERROR_PARSE = -32700;
export const ERROR_INVALID_REQUEST = -32600;
export const ERROR_METHOD_NOT_FOUND = -32601;
export const ERROR_INVALID_PARAMS = -32602;
export const ERROR_INTERNAL = -32603;
export const ERROR_HEADER_MISMATCH = -32020;
export const ERROR_UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Caching hint for server/discover and tools/list (utilities/caching). The tool list only changes with the server version. */
export const CACHE_TTL_MS = 5 * 60 * 1000;

export const SERVER_INFO = {
    name: 'moonsurf-mcp',
    version: VERSION,
};

export const SERVER_CAPABILITIES = {
    tools: {},
};

export function isLegacyProtocolVersion(version: unknown): boolean {
    return typeof version === 'string' && (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

export function isModernProtocolVersion(version: unknown): boolean {
    return typeof version === 'string' && (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

/** Version negotiation for initialize: echo the client's version when it is a legacy one we support, else offer our latest. */
export function negotiateProtocolVersion(requested: unknown): string {
    return isLegacyProtocolVersion(requested) ? (requested as string) : LATEST_LEGACY_PROTOCOL_VERSION;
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

export interface JsonRpcError {
    code: number;
    message: string;
    data?: unknown;
}

export interface JsonRpcMessage {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: JsonRpcError;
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

// ---------------------------------------------------------------------------
// Modern (2026-07-28) requests
// ---------------------------------------------------------------------------

export function requestMeta(message: unknown): Record<string, unknown> | undefined {
    const params = (message as JsonRpcMessage | null)?.params;
    const meta = params && typeof params === 'object' ? (params as Record<string, unknown>)._meta : undefined;
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta as Record<string, unknown> : undefined;
}

/** The per-request protocol version from params._meta, when the message carries one. */
export function metaProtocolVersion(message: unknown): string | undefined {
    const value = requestMeta(message)?.[META_PROTOCOL_VERSION];
    return typeof value === 'string' ? value : undefined;
}

/**
 * True when the message asks for modern semantics: it carries a per-request
 * protocol version that is not one of the initialize-based revisions. A
 * legacy version in _meta is served the legacy way.
 */
export function isModernMessage(message: unknown): boolean {
    const requestMetaObj = requestMeta(message);
    if (!requestMetaObj || !(META_PROTOCOL_VERSION in requestMetaObj)) return false;
    return !isLegacyProtocolVersion(requestMetaObj[META_PROTOCOL_VERSION]);
}

/**
 * Validates the required per-request fields (basic/index, "Per-request
 * protocol fields") and the version. Returns the JSON-RPC error to answer
 * with, or null. Missing required fields: -32602. Unknown version:
 * UnsupportedProtocolVersionError (-32022) with data.supported/requested.
 */
export function validateModernMeta(message: unknown): JsonRpcError | null {
    const meta = requestMeta(message);
    const version = meta?.[META_PROTOCOL_VERSION];
    if (typeof version !== 'string') {
        return { code: ERROR_INVALID_PARAMS, message: `Invalid params: params._meta["${META_PROTOCOL_VERSION}"] is required` };
    }
    const capabilities = meta?.[META_CLIENT_CAPABILITIES];
    if (typeof capabilities !== 'object' || capabilities === null || Array.isArray(capabilities)) {
        return { code: ERROR_INVALID_PARAMS, message: `Invalid params: params._meta["${META_CLIENT_CAPABILITIES}"] is required` };
    }
    if (!isModernProtocolVersion(version) && !isLegacyProtocolVersion(version)) {
        return unsupportedProtocolVersionError(version);
    }
    return null;
}

export function unsupportedProtocolVersionError(requested: string): JsonRpcError {
    return {
        code: ERROR_UNSUPPORTED_PROTOCOL_VERSION,
        message: 'Unsupported protocol version',
        data: { supported: [...ALL_PROTOCOL_VERSIONS], requested },
    };
}

/** Error codes a dual-era client recognizes as coming from a modern server. */
export function isModernErrorCode(code: unknown): boolean {
    return code === ERROR_HEADER_MISMATCH || code === -32021 || code === ERROR_UNSUPPORTED_PROTOCOL_VERSION;
}

/**
 * Turns a result into a 2026-07-28 Result: resultType (default "complete")
 * and io.modelcontextprotocol/serverInfo in _meta, plus `extra` fields.
 */
export function modernResult(result: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const base = (typeof result === 'object' && result !== null ? result : {}) as Record<string, unknown>;
    const meta = (typeof base._meta === 'object' && base._meta !== null ? base._meta : {}) as Record<string, unknown>;
    return {
        ...base,
        ...extra,
        resultType: typeof base.resultType === 'string' ? base.resultType : 'complete',
        _meta: { ...meta, [META_SERVER_INFO]: SERVER_INFO },
    };
}

/** DiscoverResult (server/discover). */
export function discoverResult(ttlMs: number = CACHE_TTL_MS): Record<string, unknown> {
    return modernResult({
        supportedVersions: [...ALL_PROTOCOL_VERSIONS],
        capabilities: SERVER_CAPABILITIES,
    }, { ttlMs, cacheScope: 'public' });
}

/** ListToolsResult with caching hints. The list is the same for every caller, so "public". */
export function modernListToolsResult(tools: unknown, ttlMs: number = CACHE_TTL_MS): Record<string, unknown> {
    return modernResult({ tools }, { ttlMs, cacheScope: 'public' });
}

/** A CallToolResult reporting a tool execution error. */
export function modernToolError(text: string): Record<string, unknown> {
    return modernResult({ content: [{ type: 'text', text }], isError: true });
}

// ---------------------------------------------------------------------------
// Streamable HTTP header values (transports/streamable-http, "Value Encoding")
// ---------------------------------------------------------------------------

const BASE64_SENTINEL = /^=\?base64\?(.*)\?=$/;

/** True when `value` can travel as a plain header value: visible ASCII, space or tab, no leading/trailing whitespace, not sentinel-shaped. */
function isPlainHeaderSafe(value: string): boolean {
    if (value !== value.trim()) return false;
    if (!/^[\x20-\x7E\t]*$/.test(value)) return false;
    return !BASE64_SENTINEL.test(value);
}

export function encodeHeaderValue(value: string): string {
    return isPlainHeaderSafe(value)
        ? value
        : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** Decodes the Base64 sentinel form; returns null when the encoded part is not valid Base64. */
export function decodeHeaderValue(value: string): string | null {
    const match = BASE64_SENTINEL.exec(value);
    if (!match) return value;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(match[1]) || match[1].length % 4 !== 0) return null;
    return Buffer.from(match[1], 'base64').toString('utf8');
}

/** Methods whose params.name (or params.uri) must be mirrored into Mcp-Name. */
export const METHODS_WITH_NAME_HEADER: Record<string, 'name' | 'uri'> = {
    'tools/call': 'name',
    'prompts/get': 'name',
    'resources/read': 'uri',
};
