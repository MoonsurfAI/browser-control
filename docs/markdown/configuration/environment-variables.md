# Environment Variables

Complete reference for all Moonsurf configuration environment variables.

## Server Binding

### PORT

HTTP server port.

| Property | Value |
|----------|-------|
| Default | `3300` |
| Type | Integer |
| Example | `PORT=8080` |

### HOST

Server bind address.

| Property | Value |
|----------|-------|
| Default | `localhost` (local mode) or `0.0.0.0` (remote mode) |
| Type | String |
| Example | `HOST=0.0.0.0` |

### PUBLIC_URL

Public URL for client-facing endpoints. Used when the server is behind a proxy or load balancer.

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | URL |
| Example | `PUBLIC_URL=https://api.example.com` |

### REMOTE_MODE

Enable remote mode. Sets defaults appropriate for accepting external connections.

| Property | Value |
|----------|-------|
| Default | `false` |
| Type | Boolean (`true`/`false` or `1`/`0`) |
| Example | `REMOTE_MODE=true` |

**When enabled:**
- `HOST` defaults to `0.0.0.0`
- `AUTH_ENABLED` defaults to `true`
- `CORS_ENABLED` defaults to `true`
- `RATE_LIMIT_ENABLED` defaults to `true`
- `AUDIT_LOG_ENABLED` defaults to `true`
- `HEADLESS_DEFAULT` defaults to `true`

## WebSocket Configuration

### WS_PORT_START

Starting port for browser instance WebSocket servers.

| Property | Value |
|----------|-------|
| Default | `3301` |
| Type | Integer |
| Example | `WS_PORT_START=4001` |

### WS_PORT_END

Ending port for browser instance WebSocket servers.

| Property | Value |
|----------|-------|
| Default | `3399` |
| Type | Integer |
| Example | `WS_PORT_END=4099` |

**Note:** The number of available ports determines the maximum concurrent browser instances.

## Authentication

### AUTH_ENABLED

Enable token-based authentication.

| Property | Value |
|----------|-------|
| Default | `false` (local) / `true` (remote) |
| Type | Boolean |
| Example | `AUTH_ENABLED=true` |

### AUTH_TOKENS

Comma-separated list of valid authentication tokens.

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | Comma-separated strings |
| Example | `AUTH_TOKENS=token1,token2,token3` |

**Required** when `AUTH_ENABLED=true` and accepting external connections.

### MOONSURF_ALLOWED_EXTENSION_IDS

Extra Chrome extension ids the local guard accepts as a request `Origin`, on top of the Chrome Web Store id (`kkmkboholimclkkamngekgpijmbkdgha`) and the unpacked copies the server loads itself. Only used in local mode (see [Local guard](#local-guard)).

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | Comma-separated extension ids |
| Example | `MOONSURF_ALLOWED_EXTENSION_IDS=abcdefghijklmnopabcdefghijklmnop` |

### Local guard

In local mode (`REMOTE_MODE` not `true` and `HOST` is `localhost`, `127.0.0.1` or `::1`) the server refuses with `403`, before any route:

- a `Host` header other than `localhost`, `127.0.0.1` or `[::1]` with the server's port (or the host of `PUBLIC_URL`);
- an `Origin` header that is not `chrome-extension://<allowed id>` (requests without `Origin`, such as AI apps, curl and n8n, pass);
- a `POST` whose `Content-Type` is not `application/json` (except `/oauth/token` and `/tasks/:id/cancel`, which never read a body).

The extension and task WebSocket ports apply the same `Host` and `Origin` rules. With `CORS_ENABLED=false` (the local default) no `Access-Control-Allow-Origin` header is sent. Remote mode is unchanged.

## TLS/HTTPS

### TLS_ENABLED

Enable HTTPS/WSS instead of HTTP/WS.

| Property | Value |
|----------|-------|
| Default | `false` |
| Type | Boolean |
| Example | `TLS_ENABLED=true` |

### TLS_CERT_PATH

Path to TLS certificate file.

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | File path |
| Example | `TLS_CERT_PATH=/etc/ssl/cert.pem` |

**Required** when `TLS_ENABLED=true`.

### TLS_KEY_PATH

Path to TLS private key file.

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | File path |
| Example | `TLS_KEY_PATH=/etc/ssl/key.pem` |

**Required** when `TLS_ENABLED=true`.

## CORS

### CORS_ENABLED

Enable CORS handling with configurable origins.

| Property | Value |
|----------|-------|
| Default | `false` (local) / `true` (remote) |
| Type | Boolean |
| Example | `CORS_ENABLED=true` |

### CORS_ORIGINS

Comma-separated list of allowed origins.

| Property | Value |
|----------|-------|
| Default | Empty (allows all origins when CORS enabled) |
| Type | Comma-separated URLs |
| Example | `CORS_ORIGINS=https://app.example.com,https://admin.example.com` |

### CORS_CREDENTIALS

Allow credentials in CORS requests.

| Property | Value |
|----------|-------|
| Default | `true` |
| Type | Boolean |
| Example | `CORS_CREDENTIALS=false` |

## Rate Limiting

### RATE_LIMIT_ENABLED

Enable rate limiting.

| Property | Value |
|----------|-------|
| Default | `false` (local) / `true` (remote) |
| Type | Boolean |
| Example | `RATE_LIMIT_ENABLED=true` |

### RATE_LIMIT_MAX_CONNECTIONS

Maximum connections per IP address.

| Property | Value |
|----------|-------|
| Default | `10` |
| Type | Integer |
| Example | `RATE_LIMIT_MAX_CONNECTIONS=5` |

### RATE_LIMIT_MAX_CALLS

Maximum API calls per minute per IP address.

| Property | Value |
|----------|-------|
| Default | `100` |
| Type | Integer |
| Example | `RATE_LIMIT_MAX_CALLS=50` |

## Browser Defaults

### BROWSER_DEFAULT_MODE

Default browser mode when not specified in tool call.

| Property | Value |
|----------|-------|
| Default | `chromium` |
| Type | `chrome`, `testing`, or `chromium` |
| Example | `BROWSER_DEFAULT_MODE=testing` |

### HEADLESS_DEFAULT

Run browsers in headless mode by default.

| Property | Value |
|----------|-------|
| Default | `false` (local) / `true` (remote) |
| Type | Boolean |
| Example | `HEADLESS_DEFAULT=true` |

**Note:** Headless only works with `chromium` mode.

### EXTENSION_PATH

Path to Chrome extension directory. For development with local extension.

| Property | Value |
|----------|-------|
| Default | `~/.moonsurf/extension` |
| Type | Directory path |
| Example | `EXTENSION_PATH=../chrome-extension/dist` |

### MOONSURF_BROWSER_LAUNCH

Whether the server may start and stop browsers. `off` is for running next to the person's own Chrome (Moonsurf Desktop runs the server this way):

- `browser_instance` with `action: "new"` or `"close"` answers, as a tool error, "Moonsurf Desktop uses your own Chrome. Open Chrome to connect it.";
- a task for a profile with no connected browser fails with `PROFILE_NOT_RUNNING` instead of launching one (`TASKS_AUTO_LAUNCH_PROFILE` is ignored);
- autostart profiles (`MOONSURF_AUTOSTART_PROFILES` and profiles marked `autostart`) are not provisioned, and the startup sweep that kills orphaned managed browsers does not run.

`list`, `profiles`, `profile_create` and `profile_delete` keep working.

| Property | Value |
|----------|-------|
| Default | `on` |
| Type | `on` / `off` (also `true`/`false`, `1`/`0`) |
| Example | `MOONSURF_BROWSER_LAUNCH=off` |

## stdio bridge (`moonsurf --stdio`)

### MOONSURF_PORT

Port of the local server the bridge forwards to (`http://localhost:<port>/mcp`).

| Property | Value |
|----------|-------|
| Default | `3300` |
| Type | Number |

### MOONSURF_TOKEN

Token the bridge sends as `Authorization: Bearer`. When unset, the bridge reads `"token"` from the JSON file at `MOONSURF_SETTINGS`, or else from Moonsurf Desktop's settings file: `%APPDATA%\ai.moonsurf.desktop\settings.json` (Windows), `~/Library/Application Support/ai.moonsurf.desktop/settings.json` (macOS), `${XDG_CONFIG_HOME:-~/.config}/ai.moonsurf.desktop/settings.json` (Linux). The file is read again for every request.

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | String |

### MOONSURF_SETTINGS

Path to a JSON file of the form `{"token": "..."}` to read the bridge token from.

| Property | Value |
|----------|-------|
| Default | Moonsurf Desktop's `settings.json` (see above) |
| Type | File path |

## Logging

### LOG_LEVEL

Logging verbosity level.

| Property | Value |
|----------|-------|
| Default | `info` |
| Type | `debug`, `info`, `warn`, or `error` |
| Example | `LOG_LEVEL=debug` |

### AUDIT_LOG_ENABLED

Enable audit logging of security-relevant events.

| Property | Value |
|----------|-------|
| Default | `false` (local) / `true` (remote) |
| Type | Boolean |
| Example | `AUDIT_LOG_ENABLED=true` |

Logged events:
- `SSE_CONNECTED` / `SSE_DISCONNECTED`
- `AUTH_FAILED`
- `RATE_LIMITED`
- `MCP_REQUEST`
- `EXTENSION_REGISTERED`
- `TASK_SUBMITTED` / `TASK_CANCELLED`

## Task Execution

### TASKS_ENABLED

Enable the task execution system.

| Property | Value |
|----------|-------|
| Default | `true` |
| Type | Boolean |
| Example | `TASKS_ENABLED=false` |

### TASKS_WS_PORT

WebSocket port for task updates.

| Property | Value |
|----------|-------|
| Default | `3400` |
| Type | Integer |
| Example | `TASKS_WS_PORT=4400` |

### TASKS_COMMAND_TIMEOUT

Timeout for individual task commands in milliseconds.

| Property | Value |
|----------|-------|
| Default | `60000` (60 seconds) |
| Type | Integer |
| Example | `TASKS_COMMAND_TIMEOUT=120000` |

### TASKS_MAX_QUEUE_SIZE

Maximum number of tasks that can be queued per browser instance.

| Property | Value |
|----------|-------|
| Default | `100` |
| Type | Integer |
| Example | `TASKS_MAX_QUEUE_SIZE=50` |

## AI Self-Healing

### SELF_HEALING_ENABLED

Enable AI-assisted repair for failed task commands.

| Property | Value |
|----------|-------|
| Default | `true` |
| Type | Boolean |
| Example | `SELF_HEALING_ENABLED=false` |

### OPENROUTER_API_KEY

OpenRouter API key used for self-healing calls. If self-healing is enabled but this is not set, task failures use the normal fail-fast behavior and record a skipped healing event.

| Property | Value |
|----------|-------|
| Default | (none) |
| Type | String |
| Example | `OPENROUTER_API_KEY=sk-or-v1-...` |

### OPENROUTER_MODEL

OpenRouter model used to plan task repairs.

| Property | Value |
|----------|-------|
| Default | `openai/gpt-5.5` |
| Type | String |
| Example | `OPENROUTER_MODEL=openai/gpt-5.5` |

### OPENROUTER_BASE_URL

OpenAI-compatible OpenRouter API base URL.

| Property | Value |
|----------|-------|
| Default | `https://openrouter.ai/api/v1` |
| Type | URL |
| Example | `OPENROUTER_BASE_URL=https://openrouter.ai/api/v1` |

### SELF_HEALING_MAX_ATTEMPTS

Maximum repair attempts for each failed command.

| Property | Value |
|----------|-------|
| Default | `3` |
| Type | Integer |
| Example | `SELF_HEALING_MAX_ATTEMPTS=1` |

### SELF_HEALING_MAX_REPAIR_COMMANDS

Maximum number of rewritten commands allowed from the failed command through the end of the repaired task suffix.

| Property | Value |
|----------|-------|
| Default | `8` |
| Type | Integer |
| Example | `SELF_HEALING_MAX_REPAIR_COMMANDS=5` |

### SELF_HEALING_TIMEOUT

Timeout for the OpenRouter repair request in milliseconds.

| Property | Value |
|----------|-------|
| Default | `45000` |
| Type | Integer |
| Example | `SELF_HEALING_TIMEOUT=60000` |

### SELF_HEALING_INCLUDE_SCREENSHOT

Include the current viewport screenshot in the AI repair context.

| Property | Value |
|----------|-------|
| Default | `true` |
| Type | Boolean |
| Example | `SELF_HEALING_INCLUDE_SCREENSHOT=false` |

## Example Configurations

### Development
```bash
LOG_LEVEL=debug \
EXTENSION_PATH=../chrome-extension/dist \
moonsurf
```

### CI/CD Testing
```bash
BROWSER_DEFAULT_MODE=testing \
HEADLESS_DEFAULT=true \
TASKS_ENABLED=false \
moonsurf
```

### Production
```bash
REMOTE_MODE=true \
PORT=443 \
PUBLIC_URL=https://mcp.example.com \
AUTH_TOKENS=secret-token-1,secret-token-2 \
TLS_ENABLED=true \
TLS_CERT_PATH=/etc/letsencrypt/live/mcp.example.com/fullchain.pem \
TLS_KEY_PATH=/etc/letsencrypt/live/mcp.example.com/privkey.pem \
CORS_ORIGINS=https://app.example.com \
RATE_LIMIT_MAX_CALLS=50 \
LOG_LEVEL=info \
moonsurf
```

### Docker
```dockerfile
ENV PORT=3300
ENV HOST=0.0.0.0
ENV REMOTE_MODE=true
ENV AUTH_TOKENS=${AUTH_TOKENS}
ENV BROWSER_DEFAULT_MODE=chromium
ENV HEADLESS_DEFAULT=true
```

## Related

- [Local Mode](local-mode.md) - Development configuration
- [Remote Mode](remote-mode.md) - Production configuration
- [Security Hardening](security-hardening.md) - Security best practices
