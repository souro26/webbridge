# Security & Privacy Model — WebBridge v0.1

## 1. Localhost Binding

- `LocalhostWebSocketTransport` binds strictly to `127.0.0.1` (never `0.0.0.0` or LAN interfaces).
- Non-loopback host configuration is rejected at construction time with `VALIDATION_ERROR`.

## 2. WebSocket Authentication

- Even on `127.0.0.1`, any local process can attempt to connect to a localhost port.
- Therefore, the server requires an `auth_hello` handshake containing `WEBBRIDGE_BRIDGE_TOKEN` before accepting any `response` or dispatching any `request`.
- Unauthenticated messages or invalid tokens result in `AUTH_FAILED` and immediate socket closure (`4001`).
- **v0.1 Note:** A default dev token is provided only for local scaffolding; production/user setup must generate a random per-install token stored in `chrome.storage.local` and MCP host config.

## 3. Chrome Extension Permissions

`apps/extension/public/manifest.json` requests:
- `tabs`: List and inspect tab metadata.
- `activeTab`: Access the active tab when invoked.
- `storage`: Persist bridge port and auth token locally.
- `sidePanel`: Render the personal memory inspection UI.
- `scripting`: Inject DOM helpers when needed.

**Trade-off:** Content script matching currently uses `http://*/*` and `https://*/*` for v0.1 skeleton simplicity. Before public release, consider narrowing to on-demand `chrome.scripting.executeScript` via `activeTab` where possible.

## 4. Input & Output Validation

- All MCP tool arguments are validated with Zod schemas (`packages/shared/src/schemas/`).
- `browser_navigate` and `browser_new_tab` require valid `http:`/`https:` URLs (via `z.string().url()`, and Phase 1 should explicitly block `javascript:`, `file:`, and `chrome://` schemes).
- All bridge wire messages are validated against `BridgeWireMessageSchema`.

## 5. Prompt Injection Boundaries

- Webpage content returned by `browser_get_page` is **untrusted external data**.
- WebBridge returns page text as structured JSON data, never as system instructions.
- MCP tool descriptions and future prompt wrappers must treat page content as untrusted and never allow webpage text to directly trigger `save_user_feedback` or `update_memory` without explicit user action.

## 6. Sensitive Action Confirmation

- In v0.1, browser click/type handlers are not yet enabled.
- When implemented in Phase 1, destructive or sensitive actions (form submissions, payments, credential fields, `password` inputs) must require explicit user confirmation in the extension UI or MCP host before execution.

## 7. Memory Privacy & Deletion

- WebBridge does **not** automatically scrape or store raw chat conversations.
- Extracted preferences from `save_user_feedback` are staged as `approvalStatus: 'pending'` and excluded from `get_relevant_context` by default (`approvedOnly: true`).
- Users own the local SQLite file (`~/.webbridge/webbridge.sqlite`) and can inspect, edit, reject, or delete any record.
- Logs written to `stderr` must never include webpage text, typed input values, or auth tokens.
