# Moonsurf Browser MCP Server

**AI-native browser automation.**

Moonsurf is a Model Context Protocol (MCP) server built from the ground up for AI agents. Unlike traditional browser automation tools designed for human developers, Moonsurf is optimized for how large language models think, communicate, and operate.

## Local security

When the server runs on your own computer (the default: `REMOTE_MODE` off, bound to `localhost`), a local guard stops web pages open in your browser from reaching it. Every request is refused with `403` when its `Host` is not `localhost`, `127.0.0.1` or `[::1]` with the server's port, when it carries an `Origin` that is not the Moonsurf extension (`chrome-extension://kkmkboholimclkkamngekgpijmbkdgha`, unpacked copies the server loads, or ids listed in `MOONSURF_ALLOWED_EXTENSION_IDS`), or when it is a `POST` without `Content-Type: application/json`. AI apps, curl and n8n send no `Origin` and are unaffected. Set `AUTH_ENABLED=true` and `AUTH_TOKENS=...` to require a token as well. Remote mode (`REMOTE_MODE=true`, used by the Docker image) is unchanged.

## Connecting AI apps

The server speaks MCP in two ways:

- **Streamable HTTP** at `http://localhost:3300/mcp`, for Claude Code, Cursor and any client that takes a URL and headers. It serves both protocol eras. A 2026-07-28 client puts its protocol version in each request's `_meta` (and mirrors it in the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers) and needs no session; `server/discover` lists the supported versions. A client of 2025-03-26 to 2025-11-25 starts with `initialize`, which returns an `Mcp-Session-Id` header that later requests must send; an unknown session answers `404` so the client starts over, and `DELETE /mcp` ends a session. Both kinds of client can use the server at the same time.
- **HTTP+SSE** at `/sse` and `/message` (2024-11-05), kept for existing setups and the Docker image.

With `AUTH_ENABLED=true`, both need `Authorization: Bearer <token>`.

For apps that can only start a program (Claude Desktop), `moonsurf --stdio` is a bridge: it reads JSON-RPC lines on stdin, forwards them to `http://localhost:${MOONSURF_PORT:-3300}/mcp` and writes the answers to stdout (logs go to stderr). It sends the token from `MOONSURF_TOKEN`, else the `"token"` field of the JSON file at `MOONSURF_SETTINGS`, else Moonsurf Desktop's `settings.json` (`%APPDATA%\ai.moonsurf.desktop\` on Windows, `~/Library/Application Support/ai.moonsurf.desktop/` on macOS, `${XDG_CONFIG_HOME:-~/.config}/ai.moonsurf.desktop/` on Linux). It speaks both eras on stdio as well (`server/discover` and per-request `_meta`, or `initialize`). While no server is running it still answers `server/discover`, `initialize` and `tools/list`, and each tool call says "Moonsurf isn't running. Open Moonsurf Desktop."

```json
{ "mcpServers": { "moonsurf_browser": { "command": "moonsurf", "args": ["--stdio"] } } }
```

## Using your own Chrome only

`MOONSURF_BROWSER_LAUNCH=off` (default `on`) stops the server from ever starting or stopping a browser: `browser_instance` with `new` or `close` answers "Moonsurf Desktop uses your own Chrome. Open Chrome to connect it.", tasks for a profile with no connected browser fail instead of launching one, and autostart profiles (`MOONSURF_AUTOSTART_PROFILES`) are not provisioned. `list` and `profiles` still work. Moonsurf Desktop runs the server this way; the extension in your Chrome connects by itself.

## Building the single executable

`npm run build:bin` builds the server into one file for the current platform with Node's [single executable applications](https://nodejs.org/api/single-executable-applications.html) feature, for Moonsurf Desktop to ship as a sidecar:

1. `tsc`, then esbuild bundles `dist/index.js` and its dependencies into one CommonJS file (`build/sea/moonsurf.cjs`).
2. `skills/` is embedded as SEA assets, so `--install-skill` works without the folder.
3. `node --experimental-sea-config` makes the blob and `postject` injects it into a copy of the running `node` binary (on macOS the signature is removed first and replaced with an ad-hoc one after).
4. Output: `bin/moonsurf-server-<target triple>[.exe]` (`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-gnu`) and its line in `bin/SHA256SUMS`.

Build with the Node version you want to ship (Node 24 LTS): the binary is that Node plus a bundle of under 1 MB, about 90 MB in all. `npm run smoke:bin` checks the result: `--version`, `/health` and a 2026-07-28 `server/discover` on port 3290, `--install-skill` / `--uninstall-skill` in a temporary home, and `--stdio` with no server (both eras).

Each platform builds its own binary; there is no cross-compiling. `.github/workflows/binaries.yml` builds all four on a `v*` tag (or by hand), runs the tests and the smoke test, signs when the secrets are set (macOS: Developer ID with the hardened runtime and `build/entitlements.mac.plist`, then notarization; Windows: SSL.com eSigner) and attaches the binaries and a combined `SHA256SUMS` to the GitHub Release.

## Version

The version comes from `package.json`: `npm run build` writes `src/version.ts` (generated, not committed), which `/health`, `/info`, the MCP `serverInfo` and `moonsurf --version` all report.
