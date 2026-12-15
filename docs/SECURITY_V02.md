# Security Architecture & Threat Model — WebBridge v0.2

> **Status:** Milestone 1 (Tunnel & Device Auth) and Milestone 2 (Remote MCP Gateway) implemented and tested locally. Production external IdP, TLS termination, and live cloud-provider testing (`claude.ai` / `chatgpt.com`) require external infrastructure.  
> **Related ADRs:** [ADR-007](file:///c:/Users/User/projects/webbridge/docs/ADR/007-v02-device-pairing-and-oauth.md)

---

## 1. Implemented Security Controls (Verified in Code & Tests)

| Control | Current Status | Notes / Evidence |
| --- | --- | --- |
| Loopback-only binding (`127.0.0.1`) | **Implemented & Tested** | `LocalhostWebSocketTransport` rejects non-loopback hosts (`tests/integration/websocket-bridge.test.ts`). |
| Per-install 32-byte token (`>= 16` chars, fail-closed) | **Implemented & Tested** | `apps/mcp-server/src/config.ts` + `apps/extension/src/background/index.ts`. |
| `crypto.timingSafeEqual`, 5s auth timeout, post-auth socket replacement | **Implemented & Tested** | `apps/mcp-server/src/transport/websocketTransport.ts`. |
| `http:` / `https:` URL scheme enforcement | **Implemented & Tested** | `apps/extension/src/background/index.ts` (`validateHttpUrl`). |
| `input[type="password"]` hard-block (`SENSITIVE_FIELD_BLOCKED`) | **Implemented & Tested** | `apps/extension/src/content/index.ts`; tested in `tests/e2e/extension-mcp.spec.ts`. |
| Per-action human confirmation (owned by AI/MCP client) | **Delegated to Connected AI Client** | WebBridge enforces site permissions, authentication, and `SENSITIVE_FIELD_BLOCKED`; it does not prompt a second per-action approval queue in the extension UI. |
| Explicit `approvalStatus: 'pending'` memory staging | **Implemented & Tested** | `packages/memory-core/src/repository.ts`; tested in `sqlite-memory.test.ts` & `mcp-server.test.ts`. |
| Ed25519 device identity, keypair consistency check, challenge-response WSS auth | **Implemented & Tested** | `apps/mcp-server/src/transport/deviceAuth.ts` + `apps/gateway/src/tunnel/tunnelManager.ts`. |
| OAuth 2.1 + PKCE (`S256`), RFC 9728 / 8414 / 7591, refresh rotation + reuse revocation, RFC 7009 | **Implemented & Tested** | `apps/gateway/src/auth/oauthService.ts`; tested in `tests/unit/gateway-auth-pairing.test.ts`. |
| Short-lived single-use device pairing & instant device revocation | **Implemented & Tested** | `apps/gateway/src/pairing/pairingService.ts`; tested in `gateway-auth-pairing.test.ts` & `gateway-failures.test.ts`. |
| Session ownership (`userId -> deviceId -> tunnel -> mcp-session-id`), rate limits, frame limits, no action replay | **Implemented & Tested** | `apps/gateway/src/mcp/sessionRouter.ts`; tested in `gateway-e2e-flow.test.ts` & `gateway-failures.test.ts`. |
| Production OIDC `IdentityProvider` & public TLS 1.3 reverse proxy | **Requires External Infrastructure** | `LocalDevIdentityProvider` is blocked when `NODE_ENV=production`. |
| Shared multi-instance `TunnelConnectionRegistry` / `CoordinationBroker` (e.g. Redis) | **Interface Ready / External Infra Required** | Local single-instance adapters are implemented; Redis/PostgreSQL adapters are not yet wired. |

---

## 2. Authentication, Pairing & Session Isolation

### A. Device Pairing (`apps/gateway/src/pairing/pairingService.ts`)
1. Companion generates an Ed25519 keypair locally (`DevFileDeviceCredentialStore` verifies keypair consistency on load). Private keys are never transmitted.
2. Companion requests a short-lived (5-minute default), single-use pairing code via `POST /api/pairing/start` with `{ deviceId, publicKeyPem }`. Any payload containing a private key or non-Ed25519 key is rejected.
3. Authenticated user approves the code via `GET /pair` / `POST /api/pairing/approve` (verified with `timingSafeEqual` and consumed atomically).
4. User can revoke any device via `POST /api/devices/:deviceId/revoke`, which immediately terminates active WSS tunnels (`4003`) and rejects future handshakes.

### B. OAuth 2.1 & MCP Authorization (`apps/gateway/src/auth/oauthService.ts`)
- **Discovery:** `GET /.well-known/oauth-protected-resource` (RFC 9728) and `GET /.well-known/oauth-authorization-server` (RFC 8414). Unauthenticated `/mcp` requests return `401` with `WWW-Authenticate: Bearer resource_metadata="..."`.
- **Dynamic Client Registration:** `POST /oauth/register` (RFC 7591) with strict `redirect_uri` validation (`https://` or `http://localhost` / `http://127.0.0.1`, no fragments or wildcards).
- **Authorization Code + PKCE (`S256`):** `GET/POST /oauth/authorize` enforces `code_challenge_method=S256`, `state` CSRF binding, double-submit CSRF cookie, user consent, and device selection.
- **Tokens:** Short-lived HMAC-SHA256 JWT access tokens (15m default, bound to `userId`, `deviceId`, `aud`, `jti`) + rotating refresh tokens. Replaying a rotated refresh token revokes the entire token family.
- **Local Dev Guard:** `LocalDevIdentityProvider` refuses to instantiate when `NODE_ENV=production` or `WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH=false`.

### C. Session Isolation & No Action Replay (`apps/gateway/src/mcp/sessionRouter.ts`)
- Every `mcp-session-id` is bound to `(userId, deviceId)` at `initialize` time; cross-user or cross-device requests receive `403 Forbidden`.
- In-flight requests are tracked by `(sessionId, jsonRpcId, correlationId)` with strict timeouts.
- If the WSS tunnel disconnects during an in-flight request, the Gateway fails the request immediately (`-32001`) and closes the session — uncertain browser actions are **never** queued or replayed.

---

## 3. Privacy & Data-Flow Boundaries (Cloud vs. Local)

"Local-first" in WebBridge means **primary persistence and browser control live on the user's machine**, **not** that zero data leaves the machine when using a cloud AI client:

1. **Stored locally (User's machine):** `~/.webbridge/webbridge.sqlite` (memories, profile, style examples), browser tabs/cookies/DOM, local bridge token, and Ed25519 device private key.
2. **Persisted by Gateway (`ControlPlaneStore`):** Only `userId`, `deviceId`, Ed25519 `publicKeyPem`, pairing/revocation state, and OAuth client/token metadata — **never** memories, profiles, webpage text, or screenshots.
3. **In-transit through Gateway:** MCP JSON-RPC requests and tool outputs temporarily pass through the Gateway over TLS + WSS while routing between the cloud client and the Companion.
4. **Sent to & retained by the AI provider:** Any tool output returned to a cloud AI client (`browser_get_page` text, `browser_screenshot` images, `get_relevant_context` memories) is sent to that AI provider and governed by the provider's own retention policies.

---

## 4. Remaining Security Limitations

- **Broad Extension Host Permissions (`apps/extension/public/manifest.json`):** `host_permissions` remains `["<all_urls>"]` for background `chrome.tabs.captureVisibleTab()`.
- **Plaintext Local Dev Credential Stores:** `DevFileDeviceCredentialStore` and `~/.webbridge/bridge-token` use `0o600` files for local development; OS Keychain / Windows DPAPI integration is not yet implemented.
- **Production External IdP:** A production OIDC `IdentityProvider` adapter must be configured before public internet deployment.
