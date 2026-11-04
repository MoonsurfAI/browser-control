# Moonsurf Browser MCP Server

**AI-native browser automation.**

Moonsurf is a Model Context Protocol (MCP) server built from the ground up for AI agents. Unlike traditional browser automation tools designed for human developers, Moonsurf is optimized for how large language models think, communicate, and operate.

## Local security

When the server runs on your own computer (the default: `REMOTE_MODE` off, bound to `localhost`), a local guard stops web pages open in your browser from reaching it. Every request is refused with `403` when its `Host` is not `localhost`, `127.0.0.1` or `[::1]` with the server's port, when it carries an `Origin` that is not the Moonsurf extension (`chrome-extension://kkmkboholimclkkamngekgpijmbkdgha`, unpacked copies the server loads, or ids listed in `MOONSURF_ALLOWED_EXTENSION_IDS`), or when it is a `POST` without `Content-Type: application/json`. AI apps, curl and n8n send no `Origin` and are unaffected. Set `AUTH_ENABLED=true` and `AUTH_TOKENS=...` to require a token as well. Remote mode (`REMOTE_MODE=true`, used by the Docker image) is unchanged.
