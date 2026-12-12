# ADR-003: Why Authenticated Localhost WebSocket Initially

## Status
Accepted

## Context
The Node.js MCP server must communicate with the Chrome Manifest V3 extension. Chrome Native Messaging requires OS-specific host manifest registration (Windows registry / macOS plist), which adds setup friction during early prototyping.

## Decision
Use a `127.0.0.1`-bound WebSocket server with an explicit `auth_hello` token handshake for v0.1, hidden behind the `BrowserTransport` interface in `packages/browser-core`.

## Consequences
- **Positive:** Rapid cross-platform development and easy debugging in v0.1.
- **Positive:** `BrowserController` has zero dependency on `ws`, allowing Chrome Native Messaging to be dropped in later without changing MCP tools.
- **Negative / Trade-off:** Requires managing a shared local auth token and handling MV3 service worker reconnects.
