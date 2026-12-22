# Changelog

This changelog documents major version releases only.

## [2.2.1] - Unreleased

### Added

- **Browser brand on instances.** `POST /register` accepts an optional `browser: { name, version? }` (sent by extension 2.1.2+, e.g. `{ "name": "Microsoft Edge", "version": "142" }`), and `GET /instances` returns it unchanged as `browser` on each instance. It is validated as untrusted input: an object whose `name` is a non-empty string of at most 50 characters, with `version` kept only when it is a non-empty string of at most 20 characters; any other field is dropped, and an invalid `name` drops the whole value. Older extensions that send no `browser` keep working; the field is then absent.
- **Profile label on instances.** The extension can send `{ "type": "profile_label", "profileLabel": "Work" }` on its WebSocket after `hello`, and again when the person changes the name in its popup; `GET /instances` returns it as `profileLabel`. It is validated as untrusted input (1 to 40 characters after trimming, no control or text-direction characters); anything else, including an empty string, clears it. It is for display only and never selects a profile: `profileName` still does that.

### Changed

- **The `moonsurf-browser` skill is rewritten** for the current tools, used through MCP: it now has the `name` and `description` that the Agent Skills format needs to be found, starts from the user's own browser and tabs, and corrects options that never existed or have changed (`clear` on typing, `type` on content, `path` on upload, unquoted `:has-text()`). The task API stays in `docs/markdown/api-reference/rest-api.md`.
- The docs name the MCP connection `moonsurf_browser`, as Moonsurf Desktop does.

### Fixed

- **One entry per browser profile.** Extensions up to 2.1.2 can connect twice from the same profile, which showed as two browsers. `GET /instances`, `/health` and the MCP instance list now show only the newest connection from the same browser window. The other stays open and can still be called by its id.

## [2.2.0] - Unreleased

The release Moonsurf Desktop ships inside (plan 2026-11-04-moonsurf-desktop-local, slices S1 to S3).

### Added

- **Streamable HTTP at `/mcp`** (`src/streamable-http-transport.ts`), dual-era as MCP 2026-07-28 defines it, next to `/sse` + `/message` (unchanged, initialize-based only). Token-protected like the other MCP paths; `GET /mcp` is `405`.
  - **2026-07-28 (stateless):** a request whose `params._meta` carries `io.modelcontextprotocol/protocolVersion` needs no session. `server/discover`, `tools/list` and `tools/call` are served, with `resultType`, `io.modelcontextprotocol/serverInfo` in `_meta`, and `ttlMs`/`cacheScope` on `server/discover` and `tools/list`. `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`) `Mcp-Name` must match the body, else `400` HeaderMismatch (`-32020`). Missing required `_meta` fields: `400` `-32602`. Unknown version: `400` UnsupportedProtocolVersionError (`-32022`, `data.supported`/`data.requested`). Other methods: `404` `-32601`.
  - **2024-11-05 to 2025-11-25 (initialize):** one message or a batch per `POST`; `202` for notifications; `Mcp-Session-Id` minted on `initialize` and required afterwards (`400` without, `404` for an unknown session); `DELETE /mcp` ends a session; `MCP-Protocol-Version` checked (`2025-03-26` assumed when absent). These revisions are negotiated on every transport (previously always 2024-11-05).
  - Both kinds of client can use the endpoint at the same time.
- **`moonsurf --stdio`** (`src/stdio-bridge.ts`): a stdio MCP server that forwards to `/mcp` with the token from `MOONSURF_TOKEN`, `MOONSURF_SETTINGS` or Moonsurf Desktop's `settings.json`. Dual-era on stdio too: 2026-07-28 requests (including `server/discover`) are forwarded statelessly with the mirrored headers, and `notifications/cancelled` aborts the forwarded request; `initialize` starts a legacy session upstream. With no server running it answers `server/discover`, `initialize` and `tools/list` itself (2026-07-28 answers carry `ttlMs: 0`) and every tool call with "Moonsurf isn't running. Open Moonsurf Desktop."; it connects, and re-initializes, when the server (re)starts.
- **`MOONSURF_BROWSER_LAUNCH`** (default `on`). `off`: `browser_instance` `new`/`close` answer "Moonsurf Desktop uses your own Chrome. Open Chrome to connect it.", no task auto-launch, no autostart provisioning.
- **Single executable** per platform: `npm run build:bin` (`scripts/build-sea.mjs`: esbuild, Node SEA, postject) writes `bin/moonsurf-server-<target triple>[.exe]` and `bin/SHA256SUMS`, with the skill embedded for `--install-skill`. `npm run smoke:bin` tests it. `.github/workflows/binaries.yml` builds, signs (when configured) and releases the four binaries; `build/entitlements.mac.plist` for the hardened runtime.
- `/info` lists the `/mcp` endpoint; `/health` reports `mcpSessions`.
- **`GET /clients`** (token-protected): the MCP clients seen since the server started, from their own `clientInfo`, with `transport` (`mcp`, `sse` or `stdio-bridge`) and `firstSeen`/`lastSeen`. Moonsurf Desktop uses it to tell when an AI app it connected has started calling. The bridge marks its requests with `X-Moonsurf-Bridge: stdio`.

### Changed

- One version number: `src/version.ts` is generated from `package.json` at build time and used by `/health`, `/info`, the MCP `serverInfo` and `--version` (which printed `v1.0.3`, and now prints to stdout).
- Server modules are loaded only when the server starts, so `--version`, `--stdio` and the skill commands start nothing.

### Security

- **Local guard** (`src/local-guard.ts`): in local mode (`REMOTE_MODE` off, loopback `HOST`) every HTTP request and every extension/task WebSocket upgrade is refused with `403` when its `Host` is not `localhost`, `127.0.0.1` or `[::1]` with the server's port, or when it carries an `Origin` other than an allowed `chrome-extension://` id. HTTP `POST`s must be `application/json` (except `/oauth/token` and `/tasks/:id/cancel`). This stops web pages and DNS-rebinding hosts from calling the REST API or registering as a browser.
- `MOONSURF_ALLOWED_EXTENSION_IDS`: extra extension ids to accept, on top of the Web Store id and the unpacked copies the server loads.
- With CORS disabled (the local default) the server no longer sends `Access-Control-Allow-Origin: *`.

### Fixed

- `WS_PORT_START` / `WS_PORT_END` are now honoured when handing out extension ports (they were always 3301-3399).

## [2.0.0] - 2026-01-26

### Added

- **Task Execution System**: New feature for batched browser automation commands
  - WebSocket API (`ws://localhost:3400`) for real-time task submission and progress monitoring
  - REST API endpoints (`/tasks`) for task management
  - Sequential command execution with per-command progress reporting
  - Per-instance task queues with FIFO processing
  - Task cancellation support
  - Automatic cleanup of completed tasks

- **Task Configuration**: New environment variables
  - `TASKS_ENABLED` - Enable/disable task system (default: true)
  - `TASKS_WS_PORT` - WebSocket server port (default: 3400)
  - `TASKS_COMMAND_TIMEOUT` - Per-command timeout (default: 60000ms)
  - `TASKS_MAX_QUEUE_SIZE` - Maximum queue size per instance (default: 100)

- **Development Support**: `EXTENSION_PATH` environment variable for local Chrome extension development

- **Documentation**: Comprehensive task system documentation in `docs/tasks/`

### Changed

- Instance Manager now supports disconnect callbacks for external notification

## [1.0.0] - 2025-12-25

### Added

- **MCP Server**: Model Context Protocol server for AI-native browser automation
  - SSE endpoint for MCP client connections
  - Full MCP tools/call support

- **Browser Control Tools**:
  - `browser_instance` - Launch and manage browser instances
  - `browser_navigate` - Navigation, reload, back, forward, wait_for
  - `browser_interact` - Click, type, keyboard, scroll, select, hover
  - `browser_content` - Screenshot, get_text, get_html, get_viewport_dom
  - `browser_execute` - JavaScript evaluation in page context

- **Browser Support**:
  - Chrome and Chromium support
  - Headless and headed modes
  - Persistent user profiles
  - Download monitoring

- **Chrome Extension**: Browser-side extension for command execution
  - Automatic installation from GitHub releases
  - WebSocket communication with server

- **Multi-Instance Support**: Run multiple browser instances simultaneously
  - Dynamic WebSocket port allocation (3301-3399)
  - Independent instance management
