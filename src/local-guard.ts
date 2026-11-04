/**
 * Local guard: Host, Origin and Content-Type checks for a server running on
 * someone's own computer.
 *
 * A web page open in the person's browser can reach http://localhost:PORT.
 * Without this guard it could drive their logged-in browser through the REST
 * API (a text/plain POST skips the CORS preflight and was JSON-parsed anyway),
 * reach the server through a DNS-rebinding hostname, or register itself as a
 * browser and take an extension WebSocket port.
 *
 * Active only in local mode: REMOTE_MODE is not true and the socket in
 * question is bound to a loopback address. Remote deployments (the Docker
 * image runs with REMOTE_MODE=true) keep their previous behaviour and rely on
 * AUTH_ENABLED / CORS_* instead.
 *
 * The rules, when active:
 *  - Host must be localhost, 127.0.0.1 or [::1] with the server's own port
 *    (or the host of PUBLIC_URL / TASKS_PUBLIC_URL when set). Closes DNS
 *    rebinding, where the page's own hostname resolves to 127.0.0.1.
 *  - An Origin header, when present, must be chrome-extension://<allowed id>.
 *    Requests without Origin pass: browsers always send Origin on cross-origin
 *    POSTs and on WebSocket upgrades, so a missing Origin means a non-browser
 *    caller (an AI app, the stdio bridge, curl, n8n).
 *  - A POST must carry Content-Type: application/json, except routes that
 *    never read their body (see BODYLESS_POST_ROUTES).
 */

import { createHash } from 'crypto';
import { existsSync, readdirSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join, posix, win32 } from 'path';
import type { IncomingMessage } from 'http';
import type { ServerConfig } from './config.js';

/** The Moonsurf extension as published on the Chrome Web Store. */
export const WEB_STORE_EXTENSION_ID = 'kkmkboholimclkkamngekgpijmbkdgha';

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

// ============================================================================
// Unpacked extension ids
// ============================================================================

/**
 * Chromium's crx_file::id_util::GenerateId: SHA-256 of the input, first 16
 * bytes, each hex digit 0-f mapped to a letter a-p.
 */
export function generateExtensionId(input: string | Buffer): string {
    const hex = createHash('sha256').update(input).digest().subarray(0, 16).toString('hex');
    let id = '';
    for (const ch of hex) {
        id += String.fromCharCode(97 + parseInt(ch, 16));
    }
    return id;
}

/**
 * Chromium's crx_file::id_util::GenerateIdForPath for an already-absolute
 * path, as --load-extension computes it.
 *
 * The hash covers the raw bytes of base::FilePath's native string: UTF-16LE
 * wchar_t on Windows (after upper-casing a lower-case drive letter, see
 * MaybeNormalizePath), UTF-8 bytes elsewhere. Verified on Windows against
 * Chrome for Testing 157 (see test/local-guard.test.mjs).
 */
export function unpackedExtensionIdForPath(absolutePath: string, platform: NodeJS.Platform = process.platform): string {
    if (platform === 'win32') {
        let p = absolutePath;
        if (p.length >= 2 && p[1] === ':' && p[0] >= 'a' && p[0] <= 'z') {
            p = p[0].toUpperCase() + p.slice(1);
        }
        return generateExtensionId(Buffer.from(p, 'utf16le'));
    }
    return generateExtensionId(Buffer.from(absolutePath, 'utf8'));
}

/**
 * Every id Chrome could plausibly derive for an extension loaded from `dir`.
 *
 * Chrome first makes the --load-extension path absolute: _wfullpath on
 * Windows (backslashes, keeps a trailing separator), realpath elsewhere
 * (resolves symlinks). We cover the resolved path, its realpath, and a
 * trailing-separator variant; extra ids for paths that are not loaded cost
 * nothing.
 */
export function unpackedExtensionIdCandidates(dir: string, platform: NodeJS.Platform = process.platform): string[] {
    const pathApi = platform === 'win32' ? win32 : posix;
    const sep = pathApi.sep;
    const paths = new Set<string>();

    const resolved = pathApi.resolve(dir);
    paths.add(resolved);
    if (platform === process.platform) {
        try {
            paths.add(realpathSync.native(resolved));
        } catch {
            // Not on disk yet (the extension may still be downloading).
        }
    }
    for (const p of [...paths]) {
        if (!p.endsWith(sep)) {
            paths.add(p + sep);
        }
    }

    return [...new Set([...paths].map(p => unpackedExtensionIdForPath(p, platform)))];
}

const unpackedIds = new Set<string>();
let defaultsLoaded = false;

/**
 * Accept the unpacked copy of the extension at `dir` as an Origin. Called by
 * the browser launcher and the profile manager for every copy they load.
 */
export function allowUnpackedExtensionPath(dir: string): void {
    for (const id of unpackedExtensionIdCandidates(dir)) {
        unpackedIds.add(id);
    }
}

/**
 * Copies the server may have loaded before this process started (a browser
 * launched by a previous run reconnects to the new server): the shared
 * extension folder and each managed profile's staged copy.
 */
function loadDefaultUnpackedPaths(): void {
    if (defaultsLoaded) return;
    defaultsLoaded = true;

    const moonsurfDir = join(homedir(), '.moonsurf');
    allowUnpackedExtensionPath(process.env.EXTENSION_PATH || join(moonsurfDir, 'extension'));

    const profilesRoot = join(moonsurfDir, 'profiles');
    if (existsSync(profilesRoot)) {
        try {
            for (const entry of readdirSync(profilesRoot, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    allowUnpackedExtensionPath(join(profilesRoot, entry.name, 'extension'));
                }
            }
        } catch (error) {
            console.error('[LocalGuard] Could not read managed profiles:', error);
        }
    }
}

export function getAllowedExtensionIds(config: ServerConfig): Set<string> {
    loadDefaultUnpackedPaths();
    return new Set([WEB_STORE_EXTENSION_ID, ...config.allowedExtensionIds, ...unpackedIds]);
}

// ============================================================================
// Mode
// ============================================================================

export function isLoopbackBindHost(host: string): boolean {
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/** True when the guard applies to a socket bound to `bindHost`. */
export function isLocalGuardActive(config: ServerConfig, bindHost: string = config.host): boolean {
    return !config.remoteMode && isLoopbackBindHost(bindHost);
}

export function describeLocalGuard(config: ServerConfig): string {
    if (isLocalGuardActive(config)) {
        const extra = config.allowedExtensionIds.length;
        return `[LocalGuard] Active: Host must be localhost:${config.port}, Origin must be an allowed chrome-extension:// id` +
            `${extra ? ` (${extra} extra from MOONSURF_ALLOWED_EXTENSION_IDS)` : ''}, POST bodies must be application/json`;
    }
    const why = config.remoteMode ? 'REMOTE_MODE=true' : `non-loopback bind HOST=${config.host}`;
    return `[LocalGuard] Off (${why}); relying on AUTH_ENABLED and CORS settings`;
}

// ============================================================================
// Checks
// ============================================================================

export interface GuardRefusal {
    status: 403;
    reason: string;
}

function headerValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
}

function allowedHosts(port: number, defaultPort: number, publicUrls: Array<string | undefined>): Set<string> {
    const hosts = new Set<string>();
    for (const name of ['localhost', '127.0.0.1', '[::1]']) {
        hosts.add(`${name}:${port}`);
        if (port === defaultPort) {
            hosts.add(name);
        }
    }
    for (const raw of publicUrls) {
        if (!raw) continue;
        try {
            hosts.add(new URL(raw).host.toLowerCase());
        } catch {
            // An unparseable PUBLIC_URL adds nothing.
        }
    }
    return hosts;
}

function checkHostAndOrigin(
    req: IncomingMessage,
    config: ServerConfig,
    port: number,
    publicUrls: Array<string | undefined>,
): GuardRefusal | null {
    const host = (headerValue(req.headers['host']) || '').trim().toLowerCase();
    const defaultPort = config.tls.enabled ? 443 : 80;
    if (!allowedHosts(port, defaultPort, publicUrls).has(host)) {
        return { status: 403, reason: `Host "${host || '(none)'}" is not allowed` };
    }

    const origin = headerValue(req.headers['origin']);
    if (origin !== undefined) {
        const match = /^chrome-extension:\/\/([a-z]+)\/?$/i.exec(origin.trim());
        const id = match?.[1].toLowerCase();
        if (!id || !EXTENSION_ID_PATTERN.test(id) || !getAllowedExtensionIds(config).has(id)) {
            return { status: 403, reason: `Origin "${origin}" is not allowed` };
        }
    }

    return null;
}

/**
 * POST routes that never read their body, so the Content-Type rule has
 * nothing to protect:
 *  - /oauth/token: an OAuth 2.0 token request is form-encoded by spec
 *    (RFC 6749 section 4.1.3), so MCP clients doing OAuth discovery send
 *    application/x-www-form-urlencoded. The handler returns a constant.
 *  - /tasks/<id>/cancel: documented as a body-less `curl -X POST`, which sends
 *    no Content-Type at all.
 * The Host and Origin rules still apply to both.
 */
const BODYLESS_POST_ROUTES: RegExp[] = [
    /^\/oauth\/token$/,
    /^\/tasks\/[^/]+\/cancel$/,
];

function isJsonContentType(value: string | undefined): boolean {
    if (!value) return false;
    return value.split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * Check an HTTP request. Returns null to let it through, or the refusal to
 * send. Runs before every route, including /health, /info and preflights.
 */
export function checkHttp(req: IncomingMessage, config: ServerConfig): GuardRefusal | null {
    if (!isLocalGuardActive(config)) {
        return null;
    }

    const refused = checkHostAndOrigin(req, config, config.port, [config.publicUrl]);
    if (refused) return refused;

    if ((req.method || '').toUpperCase() === 'POST') {
        const pathname = new URL(req.url || '/', 'http://localhost').pathname;
        const exempt = BODYLESS_POST_ROUTES.some(route => route.test(pathname));
        if (!exempt && !isJsonContentType(headerValue(req.headers['content-type']))) {
            return { status: 403, reason: 'POST requests must use Content-Type: application/json' };
        }
    }

    return null;
}

/**
 * Check a WebSocket upgrade on `port`, for a server bound to `bindHost`.
 * Same Host and Origin rules as HTTP.
 */
export function checkUpgrade(
    req: IncomingMessage,
    config: ServerConfig,
    port: number,
    bindHost: string,
    publicUrls: Array<string | undefined> = [],
): GuardRefusal | null {
    if (!isLocalGuardActive(config, bindHost)) {
        return null;
    }
    return checkHostAndOrigin(req, config, port, publicUrls);
}

/** One log line per refusal, without echoing request bodies. */
export function logRefusal(kind: string, req: IncomingMessage, refusal: GuardRefusal): void {
    console.error(`[LocalGuard] Refused ${kind} ${req.method || ''} ${(req.url || '').split('?')[0]}: ${refusal.reason}`);
}
