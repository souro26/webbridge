# WebBridge

Local-first browser automation bridge and personal context manager exposed over the Model Context Protocol (MCP).

## Workspace Structure

- `apps/mcp-server` — Node.js MCP server (`stdio`), single-owner Companion Daemon (`127.0.0.1` WebSocket + local IPC), and SQLite memory repository
- `apps/gateway` — Remote MCP Gateway (`StreamableHTTPServerTransport`, OAuth 2.1 + PKCE, device pairing/revocation, and WSS Companion tunnel)
- `apps/extension` — Chrome Manifest V3 extension (React + Vite) with Popup and Sidepanel UI
- `packages/shared` — Shared TypeScript types, Zod tool/protocol schemas, and structured errors
- `packages/browser-core` — Transport-agnostic `BrowserTransport` & `TransportBrowserController`
- `packages/memory-core` — SQLite + Drizzle ORM schema, migrations, deterministic preference extractor, and owner-scoped `SqliteMemoryRepository`
- `tests/` — Vitest unit/integration tests and Playwright E2E tests
- `docs/` — Architecture, database, API, and security design documents

## Installation & Build

Requires Node.js >= 22 and pnpm >= 9:

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm test:e2e
```

## Extension & MCP Client Setup

1. Build the workspace (`pnpm build`).
2. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** pointing to `apps/extension/dist`.
3. Generate or inspect your local setup snippet and token path:
   ```bash
   node apps/mcp-server/dist/index.js --setup
   ```
4. Copy the generated bridge token from `~/.webbridge/bridge-token` (or your `WEBBRIDGE_TOKEN_PATH`) into the WebBridge extension popup and click **Save & Connect**.
5. Add the MCP server snippet from `--setup` (or the extension popup) to your MCP client config (e.g. Claude Desktop or Cursor).

## Daemon Lifecycle & Token Pairing

- **Single-Owner Companion Daemon**: The first `webbridge` process binds `127.0.0.1:37412` (WebSocket) and opens the SQLite database, while also listening on a private local IPC endpoint (Windows named pipe `\\.\pipe\webbridge-companion-...` or POSIX `0700` directory socket `0600`). Subsequent MCP client processes attach as thin `stdio`-to-IPC proxies without `EADDRINUSE` or SQLite lock conflicts.
- **Token Pairing**: A cryptographically random 32-byte hex token is generated on first run and stored with `0600` permissions. The extension must authenticate via `auth_hello` within 5 seconds using constant-time (`timingSafeEqual`) comparison before any bridge requests are accepted.

## Remote MCP Gateway (v0.2 — Milestone 2)

`apps/gateway` provides a Streamable HTTP MCP endpoint (`/mcp`), OAuth 2.1 + PKCE authorization, device pairing, and an outbound WSS tunnel (`/tunnel`) for the Local Companion (`RemoteTunnelClient`).

### Local Startup

```bash
# 1. Start the Remote MCP Gateway (default: http://127.0.0.1:8787)
pnpm dev:gateway

# 2. Pair the Local Companion device (opens verification URL to approve in browser)
node apps/mcp-server/dist/index.js --pair --gateway http://127.0.0.1:8787

# 3. Start the Companion Daemon with the outbound WSS tunnel enabled
WEBBRIDGE_GATEWAY_URL=http://127.0.0.1:8787 node apps/mcp-server/dist/index.js --daemon

# 4. Verify local build, SQLite DB, device pairing, and Gateway health
node apps/mcp-server/dist/index.js --doctor --gateway http://127.0.0.1:8787
```

### Key Features

- **Passive Edit-Capture (Extension):** On permitted sites, editing substantial text inside `<textarea>` or `contenteditable` fields surfaces an opt-in *"WebBridge: Save this edit to Style Memory?"* prompt. Saving records the original vs. revised text into local SQLite (`saveUserFeedback`) for review in the WebBridge sidepanel. Sensitive fields (passwords, OTPs, payment inputs) and unpermitted origins are excluded.
- **Resilient MCP Session Lifecycle (Gateway):** `McpSessionRouter` tracks per-session activity and automatically evicts the least-recently-used idle session (past `WEBBRIDGE_GATEWAY_IDLE_EVICT_GRACE_MS`, default `5000` ms, with zero in-flight requests) when `WEBBRIDGE_GATEWAY_MAX_SESSIONS_PER_DEVICE` is reached, preventing stateless-per-turn clients from exhausting device session caps while preserving concurrent burst protection.

By default in non-production environments, the Gateway listens on `http://127.0.0.1:8787` with `SqliteControlPlaneStore` (`~/.webbridge/gateway.sqlite`) and `LocalDevIdentityProvider` (`WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH=true`). In `NODE_ENV=production`, `LocalDevIdentityProvider` is disabled and `WEBBRIDGE_GATEWAY_TOKEN_SECRET` is required.

Key endpoints:
- `GET /.well-known/oauth-protected-resource` (RFC 9728)
- `GET /.well-known/oauth-authorization-server` (RFC 8414)
- `POST /oauth/register` (RFC 7591), `GET/POST /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`
- `POST /api/pairing/start`, `GET /pair`, `POST /api/pairing/approve`, `POST /api/pairing/poll`, `POST /api/devices/:deviceId/revoke`
- `ALL /mcp` (Streamable HTTP MCP) and `WSS /tunnel` (Companion Ed25519 tunnel)

### Status & Compatibility
- **Implemented & Tested Locally:** Gateway OAuth 2.1 + PKCE, device pairing/revocation, Ed25519 WSS tunnel, `StreamableHTTPServerTransport` routing, and multi-user session isolation (`pnpm test:gateway`).
- **Requires External Infrastructure:** Public HTTPS/TLS 1.3 domain, production OIDC `IdentityProvider`, and shared Redis/PostgreSQL adapters for multi-instance scaling.
- **Not Yet Tested Live:** `claude.ai` and `chatgpt.com` remote MCP connections have not yet been tested against a live public deployment.

## Security Controls

### Minimum Necessary Disclosure (MND)
- **Scoped Tab Discovery (`browser_get_tabs`)**: Defaults to `scope: "active"` (returns only the active permitted tab without URLs). Explicit `scope: "query"`, `"window"`, or `"all"` must be requested; `includeUrl: true` is opt-in.
- **Scoped Page Extraction (`browser_get_page`)**: Supports `selector` to extract only the target subtree, excludes CSS-invisible elements (`display: none`, `visibility: hidden`, `opacity: 0`), and when `includeHtml: true`, clones and strips `<script>`, `<style>`, `<noscript>`, `input[type="hidden"]`, `[hidden]`, `[aria-hidden="true"]`, and `value` attributes.
- **Minimized Screenshots (`browser_screenshot`)**: Supports `selector`, `elementId`, or `clip` to crop images locally inside the extension via `OffscreenCanvas` before WebSocket/MCP transmission. Note: Chrome MV3 `captureVisibleTab` requires temporary activation of a background tab, after which WebBridge restores the previously active tab (including on failure).
- **Scoped Memory & Identity**: `get_user_profile` omits `displayName` and `professionalBackground` unless `includeIdentity: true`; `get_relevant_context` requires a task scope (`taskCategory`, `categories`, or `query`); `get_style_examples` requires `taskCategory` and is bounded.

### Website & Tab Access Permissions
- **Deny by default**: Unconfigured websites are denied (`PERMISSION_DENIED`) until explicitly allowed in the WebBridge Popup or Sidepanel.
- **Restricted URLs**: `chrome://`, `chrome-extension://`, `file://`, `about:`, `devtools://`, and `javascript:` URLs are always blocked.
- **Tab Isolation**: `browser_get_tabs` only returns tabs matching allowed sites. All browser tools (`get_tabs`, `new_tab`, `new_window`, `navigate`, `get_page`, `click`, `type`, `screenshot`) enforce the same site policy.
- **Immediate Revocation**: Removing or blocking a site rule in the extension UI takes effect immediately.
- **Manifest `host_permissions`**: `<all_urls>` is retained solely because Chrome MV3 `chrome.tabs.captureVisibleTab()` requires `<all_urls>` when invoked from a background service worker; access is still gated by `SitePermissionManager` in the extension background.

### Out-of-Band Human Approval
- Per-action human confirmation is owned by the connected AI/MCP client; WebBridge enforces site permissions, authentication, and `SENSITIVE_FIELD_BLOCKED` on credential/payment inputs.
- AI clients **cannot** self-authorize via `confirmed: true` or any MCP tool.
- The user must review the target website, element, and consequences in the WebBridge extension UI and click **Approve Once** (or **Reject**).
- Approvals are bound to the exact `(action, tabId, origin, elementFingerprint)`, expire after 60 seconds, are single-use, and are invalidated if the tab closes or navigates.

### Sensitive-Field & Prompt-Injection Defenses
- `browser_type` blocks password, hidden, OTP/2FA, CVV/CVC, payment card, bank credential, and sensitive government/personal ID fields (`SENSITIVE_FIELD_BLOCKED`).
- `browser_get_page` tags all extracted content with `contentTrust: "untrusted_webpage_content"` and a security notice. Arbitrary JS execution from MCP or webpages is never supported.

## Memory, Profiles & Limitations

- **Owner-Scoped Storage**: All `user_profile`, `memories`, `examples`, and `memory_events` rows are scoped by `owner_id`. In local daemon mode, WebBridge operates in single-user local mode (`local-owner`) because a local stdio/WebSocket daemon does not authenticate multiple distinct OS/cloud users.
- **Optional Profile**: Personal profile fields (`displayName`, `professionalBackground`) are optional and separated from writing/formatting preferences. Browser automation works with an empty profile.
- **Approval & Deletion**: Inferred preferences (`user_correction`) require explicit approval in the Sidepanel before retrieval. Directly stated preferences (`save_preference`) do not fabricate before/after style examples. Users can inspect, edit, approve, reject, and delete profiles, memories, and examples.
- **Deterministic Extractor Limits**: `DeterministicPreferenceExtractor` uses local regex/structural heuristics (filler words, bullet lists, length reduction, intensifiers) with no external LLM calls; nuanced edits may require manual preference entry.
- **Security Boundary**: WebBridge protects against untrusted webpages and overreaching AI tool calls, not against a compromised local OS user account with direct filesystem access to `~/.webbridge/`.

## Troubleshooting

- **Extension shows "Server unavailable"**: Start your MCP client (or run `node apps/mcp-server/dist/index.js --daemon`) and verify the port matches `WEBBRIDGE_BRIDGE_PORT` (default `37412`).
- **Extension shows "Authentication failed"**: Re-copy the token from `~/.webbridge/bridge-token` into the popup and click **Save & Connect**.
- **`PERMISSION_DENIED` on a page**: Add the site's host (e.g. `example.com` or `127.0.0.1:3000`) as **Allow** in the WebBridge Popup or Sidepanel.
