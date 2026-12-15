# WebBridge Milestone 4 — Remote MCP Integration Readiness Audit

> **Status:** Pre-Implementation Readiness Audit (No Code Changes Made)  
> **Scope:** Readiness assessment of the current WebBridge Gateway (`apps/gateway`) and Companion (`apps/mcp-server`) for **Claude.ai** (Custom Connector) and **ChatGPT Web** (Custom MCP Connector / Secure MCP Tunnel).  
> **Evidence Policy:** Every status claim below distinguishes **Implemented & Tested**, **Implemented (Code-Inspected)**, **Partially Implemented**, and **Unverified**.

---

## 1. Current Implementation & Evidence

| Area | Status | Evidence & Exact Behavior |
| --- | --- | --- |
| **Streamable HTTP MCP Endpoint (`/mcp`)** | **Implemented & Tested** (locally & via MCP Inspector) | `apps/gateway/src/mcp/sessionRouter.ts` uses `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport` with `POST`/`GET`/`DELETE` handling, `Mcp-Session-Id` lifecycle, `isInitializeRequest` gating, per-user/per-device session limits, and `cleanupTimer` sweeping expired sessions. Verified live with MCP Inspector (`http://127.0.0.1:6274`) on `http://127.0.0.1:8787/mcp` (tools, screenshots, multi-step workflows). |
| **OAuth 2.1 Discovery Metadata** | **Implemented & Tested** (local integration) | `apps/gateway/src/server.ts` serves `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, and `/.well-known/oauth-authorization-server`. `OAuthService` (`apps/gateway/src/auth/oauthService.ts`) advertises `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `revocation_endpoint`, `response_types_supported: ['code']`, `grant_types_supported: ['authorization_code', 'refresh_token']`, `code_challenge_methods_supported: ['S256']`, `token_endpoint_auth_methods_supported: ['none', 'client_secret_post']`, and `scopes_supported: ['mcp:tools', 'mcp:devices']`. |
| **Dynamic Client Registration (DCR)** | **Implemented & Tested** (local integration) | `POST /oauth/register` (`OAuthService.registerClient`) validates `redirect_uris` (`https://` or `http://localhost` / `http://127.0.0.1`, no `#` or `*`), supports `none` and `client_secret_post`, issues `wb_client_*` IDs, and persists `OAuthClientRecord` in `ControlPlaneStore`. |
| **Client ID Metadata Documents (CIMD)** | **Not Implemented** | `validateAuthorizationRequest` and `authenticateClient` only look up `client_id` in `store.getOAuthClient(clientId)`. URL-formatted `client_id` metadata documents (`oauth_cimd`) are not fetched or verified, and `/.well-known/oauth-authorization-server` does not advertise `client_id_metadata_document_supported: true`. |
| **PKCE & S256** | **Implemented & Tested** | `validateAuthorizationRequest` requires `code_challenge_method === 'S256'` and validates `^[A-Za-z0-9_-]{43,128}$`. `exchangeAuthorizationCode` verifies `sha256Base64Url(code_verifier)` with `timingSafeEqual`. |
| **Refresh Token Rotation & Revocation** | **Implemented & Tested** | `OAuthService.refreshAccessToken` hashes refresh tokens (SHA-256), rotates via `markRefreshTokenRotated`, and revokes the entire `familyId` on reuse detection. `POST /oauth/revoke` implements RFC 7009 for refresh tokens (revokes family) and access tokens (`revoked_access_tokens` by `jti`). |
| **Scopes & Resource/Audience Validation** | **Implemented & Tested** | `SUPPORTED_SCOPES = ['mcp:tools', 'mcp:devices']`. `/mcp` requires `mcp:tools` (returns `403` `insufficient_scope` with `WWW-Authenticate`). `resource` defaults to `${publicBaseUrl}/mcp` and is strictly matched on authorize, token exchange, refresh, and JWT `aud` verification. **Gap for `offline_access`:** `offline_access` is not in `SUPPORTED_SCOPES` (rejected with `invalid_scope` if requested), even though `/oauth/token` always issues a `refresh_token`. |
| **Redirect URI Handling** | **Implemented & Tested** | `isValidRedirectUri` accepts `https://` (with non-empty hostname) and `http://localhost` / `http://127.0.0.1`, rejecting `#` and `*`. Exact string match against registered `client.redirectUris` on `/oauth/authorize` and `/oauth/token`. |
| **Origin & CORS Handling** | **Implemented & Tested** | `apps/gateway/src/config.ts` (`normalizeOrigin`) rejects wildcards/paths/credentials and requires `WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS` when `NODE_ENV=production`. `server.ts` separates Origin security validation (exact normalized origin check + `Sec-Fetch-Site: cross-site` guard when `Origin` is absent; non-browser bearer clients without `Origin` are allowed) from restrictive non-credentialed `OPTIONS` / CORS headers on `/mcp`. |
| **Gateway Public URL Configuration** | **Implemented** | `WEBBRIDGE_GATEWAY_PUBLIC_URL` sets `config.publicBaseUrl` (default `http://${host}:${port}`), used for OAuth `issuer`, `mcpResourceUrl`, discovery endpoints, and `isSecureCookie`. Note: `loadGatewayConfig` does **not** reject `http://` `publicBaseUrl` when `NODE_ENV=production`. |
| **User Identity Provider (`IdentityProvider`)** | **Dev-Only Implemented** | `apps/gateway/src/auth/identityProvider.ts` provides `IdentityProvider` interface, but the **only** implementation is `LocalDevIdentityProvider` (`x-webbridge-dev-user` header / `wb_dev_user` cookie / form `userId`), which refuses to instantiate when `NODE_ENV=production`. There is **no** production OIDC/SSO/Auth0/Clerk/Cognito `IdentityProvider` implementation yet. |
| **Remote Companion Auth & Reconnect** | **Implemented & Tested** | Outbound WSS to `/tunnel` with Ed25519 challenge-response (`tunnel_challenge` → `tunnel_auth` → `tunnel_auth_ack`), `RemoteTunnelClient` (`apps/mcp-server/src/transport/tunnelTransport.ts`) with bounded exponential backoff reconnect, heartbeats (`tunnel_ping` / `tunnel_pong`), and clean shutdown. |
| **Session Isolation & Device Ownership** | **Implemented & Tested** | Ownership chain `userId → deviceId → tunnel connection → MCP session` enforced in `McpSessionRouter` (`session.userId !== auth.userId || session.deviceId !== auth.deviceId` returns `403`), `TunnelManager`, and `OAuthService.verifyAccessToken` (checks device existence and `revokedAt === null` on every `/mcp` request). |
| **Multi-Instance Coordination** | **Interfaces Only (Single-Instance In-Memory)** | `TunnelConnectionRegistry` and `CoordinationBroker` (`apps/gateway/src/tunnel/connectionRegistry.ts`) default to `LocalTunnelConnectionRegistry` and `LocalInProcessBroker` (in-memory `Map`/`Set`). `McpSessionRouter` also stores active `StreamableHTTPServerTransport` sessions in an in-process `Map`. No Redis/shared backend adapter exists yet. |
| **SQLite Lifecycle (`SqliteControlPlaneStore`)** | **Implemented & Tested** | `apps/gateway/src/store/controlPlaneStore.ts` uses `better-sqlite3` with `journal_mode = WAL` and `foreign_keys = ON`. All 15 Gateway tests (`pnpm test:gateway`) pass, and the live local Gateway (`http://127.0.0.1:8787`) runs without crashing. No native SQLite crash was reproduced in the current codebase (`c5ebcd9`); however, `busy_timeout` is not explicitly set via `pragma('busy_timeout = ...')` before `journal_mode = WAL`, and `close()` does not guard `this.db.open`. |
| **Credential Storage & Windows Security** | **Dev-Only Plaintext File** | `DevFileDeviceCredentialStore` (`apps/mcp-server/src/transport/deviceAuth.ts`) validates Ed25519 keypair consistency on load and writes JSON atomically with `0o600` (POSIX). On Windows, `0o600` does not enforce NTFS ACLs or encryption; there is no Windows DPAPI / Credential Manager `DeviceCredentialStore` yet. |
| **Logging & Redaction** | **Implemented (Convention-Based)** | `createGatewayLogger` (`apps/gateway/src/logger.ts`) writes structured JSON to `stderr` and avoids logging tokens, private keys, or tool payloads. There is no automated recursive key-redaction filter in the logger itself; redaction relies on callers. |

---

## 2. Provider Compatibility Assessments

### A. Claude.ai (`claude.ai` Custom Connector)
Based on Anthropic's official remote MCP custom connector documentation:
- **Transport & TLS:** Requires a publicly reachable **HTTPS (port 443)** MCP endpoint (`Streamable HTTP` or `SSE`). Localhost/HTTP URLs cannot be added as `claude.ai` connectors.
- **OAuth Client Identification:** Supports:
  1. **CIMD (`oauth_cimd`)** (Claude's default OAuth client via Client ID Metadata Document),
  2. **Dynamic Client Registration (DCR, RFC 7591)**, and
  3. **Pre-registered OAuth client** ("Your own OAuth client", supplying `client_id` and optionally `client_secret`).
- **Redirect URI:** Uses `https://claude.ai/api/mcp/auth_callback` (and/or `https://claude.com/api/mcp/auth_callback`).
- **Current WebBridge Gateway Compatibility:**
  - **Works in theory (Unverified live):** DCR (`POST /oauth/register`) accepts `https://claude.ai/api/mcp/auth_callback`; PKCE `S256` and `/.well-known/oauth-protected-resource` + `/.well-known/oauth-authorization-server` match MCP authorization discovery; non-browser server-to-server `/mcp` calls without an `Origin` header are permitted.
  - **Missing / Gap:**
    1. **No production `IdentityProvider`:** `NODE_ENV=production` refuses `LocalDevIdentityProvider`, and `LocalDevIdentityProvider` cannot authenticate real `claude.ai` users securely over the public internet.
    2. **No CIMD support:** If Claude attempts CIMD instead of DCR, `OAuthService` will reject `client_id` as `Unknown client_id`.
    3. **`offline_access` scope:** `OAuthService` rejects `scope` values outside `['mcp:tools', 'mcp:devices']`. If Claude requests `offline_access`, `/oauth/authorize` will fail with `invalid_scope`.
    4. **No public HTTPS deployment:** Gateway currently only runs on `127.0.0.1:8787`.

### B. ChatGPT Web (`chatgpt.com` Custom MCP Connector & Secure MCP Tunnel)
Based on OpenAI's official custom MCP connector and Secure MCP Tunnel documentation:
- **Connection Modes:**
  1. **Public HTTPS MCP URL** (`/mcp` over Streamable HTTP or SSE).
  2. **Secure MCP Tunnel (`openai/tunnel-client`):** Outbound-only HTTPS connection (`api.openai.com:443`) from the user's machine/network to OpenAI's control plane, which forwards requests locally to an MCP server (`http://localhost:.../mcp` or `stdio`) without exposing an inbound public port. Requires an OpenAI API key with `Tunnels Read + Manage` / `Tunnels Read + Use` and workspace binding.
- **OAuth Client Identification & Redirect URIs:**
  - Supports **CIMD** (OpenAI's stable client identity URL) and **DCR**, with public client (`none`) or `private_key_jwt`.
  - Uses `https://chatgpt.com/connector_platform_oauth_redirect` (or per-connection `https://chatgpt.com/connector/oauth/{callback_id}`).
  - Passes `resource=<mcp_url>` on authorize/token requests and expects `aud` binding in the access token.
  - Requires `offline_access` / refresh tokens for persistent sessions without repeated manual re-auth.
- **Current WebBridge Gateway Compatibility:**
  - **Works in theory (Unverified live):** `resource` / `aud` validation, `https://` redirect URI validation, DCR (`token_endpoint_auth_method: 'none'`), and `StreamableHTTPServerTransport` align with OpenAI's connector spec.
  - **Missing / Gap:**
    1. **No CIMD (`oauth_cimd`) or `private_key_jwt` support** in `OAuthService`.
    2. **`offline_access` scope rejected:** `OAuthService` rejects `offline_access` if requested by ChatGPT during OAuth.
    3. **No production `IdentityProvider`** for public HTTPS deployment.
    4. **Secure MCP Tunnel fit:** While `openai/tunnel-client` can point to a local HTTP/stdio MCP server (`http://127.0.0.1:8787/mcp` or local Companion stdio) for **developer/workspace testing**, OpenAI's Secure MCP Tunnel is workspace/API-key-bound and requires running OpenAI's `tunnel-client` binary alongside WebBridge. It does **not** replace WebBridge's own multi-user Gateway for general end-user distribution, though it is a viable zero-inbound-port path for private ChatGPT Web testing.

---

## 3. Security Blockers (Must Fix Before Public Exposure)

1. **No Production `IdentityProvider`:** `LocalDevIdentityProvider` trusts an unauthenticated `x-webbridge-dev-user` header / `wb_dev_user` cookie / form field and is blocked in `NODE_ENV=production`. Exposing the Gateway without a real OIDC/OAuth/session `IdentityProvider` is a complete authentication bypass (or hard startup failure in production).
2. **`WEBBRIDGE_GATEWAY_PUBLIC_URL` Not Enforced to `https://` in Production:** `loadGatewayConfig()` allows `http://` `publicBaseUrl` even when `NODE_ENV=production`, which would downgrade `isSecureCookie` and OAuth `issuer`/`resource` URLs.
3. **Unauthenticated `/oauth/register` Rate/Abuse Risk:** `POST /oauth/register` is not rate-limited by `rateLimiter` (only `/mcp` currently calls `rateLimiter.consume(...)`), allowing unbounded `oauth_clients` rows in SQLite if exposed publicly.
4. **Windows Credential Storage:** `DevFileDeviceCredentialStore` writes Ed25519 private keys as plaintext JSON (`0o600` is a no-op on Windows NTFS). Acceptable for local dev, but Windows DPAPI / Credential Manager should back production Companion installs.
5. **No Automated Secret Redaction in Logger:** `logger.ts` relies on caller discipline rather than scrubbing keys like `token`, `secret`, `authorization`, `privateKey`.

---

## 4. Reliability Blockers

1. **Single-Instance In-Memory State:** `McpSessionRouter.sessions` and `LocalTunnelConnectionRegistry` / `LocalInProcessBroker` are in-process `Map`s. Multi-instance scaling or rolling restarts drop active MCP HTTP sessions and cannot route requests across instances.
2. **CIMD & `offline_access` Gaps:** Both Claude.ai and ChatGPT Web favor CIMD and/or request `offline_access`. Rejecting `offline_access` or unknown CIMD URL `client_id`s will break OAuth handshakes depending on which flow the client selects.
3. **SQLite Hardening:** Although no SQLite crash was reproduced on `c5ebcd9`, `SqliteControlPlaneStore` does not explicitly set `pragma('busy_timeout = 5000')` before `pragma('journal_mode = WAL')` and does not guard `this.db.open` in `close()`.
4. **No Live Provider End-to-End Verification Yet:** Neither `claude.ai` nor `chatgpt.com` has been tested against a live HTTPS Gateway endpoint.

---

## 5. Minimum Implementation Changes

1. **Implement a Production `IdentityProvider`:** Add an OIDC/OAuth login adapter (e.g., Auth0 / Clerk / Google OIDC / GitHub) behind the existing `IdentityProvider` interface, with signed `HttpOnly; Secure; SameSite=Lax` session cookies, so `/oauth/authorize` and `/pair` authenticate real users in `NODE_ENV=production`.
2. **Support `offline_access` & CIMD in `OAuthService`:**
   - Accept `offline_access` in `SUPPORTED_SCOPES` (treating it as permission to issue `refresh_token`, while still requiring `mcp:tools` on `/mcp`).
   - Add optional Client ID Metadata Document (CIMD) resolution (SSRF-safe `https://` fetch + cache + redirect URI validation) for URL-formatted `client_id`s, and advertise `client_id_metadata_document_supported: true` in `/.well-known/oauth-authorization-server`.
3. **Production Config & Rate-Limit Hardening:**
   - Require `https://` for `WEBBRIDGE_GATEWAY_PUBLIC_URL` when `NODE_ENV=production`.
   - Apply `rateLimiter` to `/oauth/register`, `/oauth/authorize`, `/oauth/token`, and `/api/pairing/start`.
   - Set `this.db.pragma('busy_timeout = 5000')` and guard `if (this.db.open)` in `SqliteControlPlaneStore`.

---

## 6. Deployment & Operating Costs

| Component | Local Dev / Private Test | Small Single-User / Beta Hosted | Multi-User Production (100s–1,000s users) |
| --- | --- | --- | --- |
| **Gateway Hosting** | Localhost + OpenAI `tunnel-client` (for ChatGPT) or temporary Cloudflare Tunnel (`$0`) | Single VM/container with TLS (Fly.io / Railway / Render / VPS, ~\$0–\$10/mo) | Multiple container instances behind TLS load balancer (~\$20–\$50+/mo) |
| **Control-Plane DB** | Local `SqliteControlPlaneStore` (`$0`) | Persistent volume SQLite (`$0` extra) | Managed PostgreSQL (~\$0 free tier to \$15+/mo) |
| **Cross-Instance Broker** | `LocalInProcessBroker` (`$0`) | Not needed for 1 instance (`$0`) | Managed Redis for `TunnelConnectionRegistry` + `CoordinationBroker` (~\$0–\$10+/mo) |
| **Identity Provider** | `LocalDevIdentityProvider` (`$0`) | Free-tier OIDC (Clerk / Auth0 / Supabase Auth, `$0`) | Free/paid tier depending on MAUs |

---

## 7. Staged Implementation Plan

1. **Stage 1 — OAuth & Hardening Prep (Local, No Public Exposure):**
   - Add `offline_access` scope support and CIMD (`oauth_cimd`) support to `OAuthService`.
   - Enforce `https://` `publicBaseUrl` in `NODE_ENV=production`, add rate limiting to OAuth/pairing endpoints, and harden `SqliteControlPlaneStore` (`busy_timeout` + `db.open` guard).
   - Add unit/integration tests for `offline_access`, CIMD, and OAuth rate limiting.
2. **Stage 2 — Production `IdentityProvider` (OIDC):**
   - Implement an `OidcIdentityProvider` behind `IdentityProvider` with encrypted/signed session cookies and test `/oauth/authorize` + `/pair` with `NODE_ENV=production`.
3. **Stage 3 — Controlled Live Provider Verification:**
   - **ChatGPT Web (Private Test):** Test via OpenAI Secure MCP Tunnel (`openai/tunnel-client`) or a temporary TLS tunnel with explicit `WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS` and `OidcIdentityProvider`.
   - **Claude.ai (Public HTTPS):** Deploy to a TLS-terminated host (or temporary HTTPS tunnel) with `NODE_ENV=production`, connect via **Settings → Connectors → Add custom connector**, and verify OAuth + `browser_new_tab` / `browser_get_page` / `browser_screenshot` end-to-end.
4. **Stage 4 — Multi-Instance Scaling (When Needed):**
   - Implement PostgreSQL `ControlPlaneStore` and Redis `TunnelConnectionRegistry` + `CoordinationBroker` adapters, plus Windows DPAPI/Credential Manager `DeviceCredentialStore`.
