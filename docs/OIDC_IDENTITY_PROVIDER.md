# WebBridge — Production OIDC Identity Provider Evaluation & Architecture

> **Status:** Stage 2 Design & Operations Guide  
> **Reference:** `docs/REMOTE_MCP_READINESS_AUDIT.md`

---

## 1. Phase 1 — Provider Evaluation (Auth0 vs. Clerk vs. Keycloak)

WebBridge **already** operates its own MCP OAuth 2.1 authorization server (`OAuthService` in `apps/gateway`), which handles:
- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`
- Dynamic Client Registration (`POST /oauth/register`) and Client ID Metadata Documents (CIMD)
- PKCE `S256`, `offline_access`, `resource` / `aud` binding, and refresh token family rotation.

Therefore, the external Identity Provider (IdP) is used **solely to authenticate the human user** via standard OIDC (`Authorization Code + PKCE S256`) and return a verified `(issuer, sub)` identity to WebBridge. WebBridge then maps `(issuer, sub)` to a stable internal `userId` and issues its own MCP tokens. The external IdP **never** issues MCP tokens or browser-control credentials directly.

| Criterion | Auth0 | Clerk | Keycloak |
| --- | --- | --- | --- |
| **OIDC Discovery** | Full `/.well-known/openid-configuration` per tenant | OIDC Discovery & OAuth AS metadata via Frontend API | Full `/.well-known/openid-configuration` per realm |
| **Auth Code + PKCE `S256`** | Native & recommended across all clients | Supported; instance-level / app-level PKCE enforcement | Native (`S256` configurable per client) |
| **OAuth 2.1 Compatibility** | Yes (exact redirect URI matching, PKCE, no implicit needed) | Yes | Yes (OAuth 2.1 / FAPI profiles supported) |
| **WebBridge OAuth Broker Fit** | **Excellent** — standard OIDC RP (`https://<gw>/auth/callback`) cleanly decoupled from Claude/ChatGPT DCR/CIMD | Good, though more opinionated toward Clerk SDK/Frontend API | **Excellent** — standard OIDC RP, full protocol control |
| **Custom Redirect URIs** | Explicit exact allowlist per application | Explicit redirect URI configuration | Explicit exact allowlist per client |
| **Claude.ai & ChatGPT MCP Fit** | **Decoupled** — WebBridge's own `OAuthService` handles Claude (`claude.ai/api/mcp/auth_callback`, CIMD/DCR) and ChatGPT (`chatgpt.com/connector_platform_oauth_redirect`, CIMD/DCR, `offline_access`); IdP only sees WebBridge's `/auth/callback` | Same (decoupled when WebBridge is the MCP AS) | Same (decoupled when WebBridge is the MCP AS) |
| **`offline_access` & Refresh Rotation** | Supported on all plans including Free (reuse detection included) | Supported (`offline_access`) | Supported (Revoke Refresh Token / token family reuse detection) |
| **CIMD Implications** | None on IdP — WebBridge handles CIMD for MCP clients; IdP only authenticates WebBridge as a single OIDC client | None on IdP (when WebBridge is MCP AS) | None on IdP (when WebBridge is MCP AS) |
| **Service-to-Service (M2M)** | Client Credentials grant (1,000 M2M tokens/mo on Free) | Backend API keys / JWT templates | Client Credentials grant built-in |
| **Pricing (Prototype / Early Prod)** | **Free:** up to 25,000 MAU (`$0/mo`). Paid B2C Essentials starts at `$35/mo` | **Free:** up to 50,000 MRU (`$0/mo`). Paid add-ons for B2B/enterprise | **`$0` license** (self-hosted compute + Postgres cost ~`$5–$20/mo`) |
| **Ops & Maintenance** | **Managed SaaS** — zero server/JWKS/patch maintenance | **Managed SaaS** — zero server maintenance | **High** — JVM + PostgreSQL + Infinispan + `KC_HOSTNAME` + TLS ops |
| **Data Residency & Account Mgmt** | Tenant region selection (US/EU/AU/JP/CA); hosted login, passkeys, MFA | US/EU options; hosted UI & user management | **100% self-hosted** (full data residency & custom policies) |

### Selection & Recommendation

- **Selected Provider:** **Auth0** for hosted personal prototype and early production, **accessed through a vendor-neutral standard `OidcIdentityProvider`**.
- **Rationale:**
  1. Zero operational overhead (no JVM/Infinispan/DB cluster to patch or secure) with a generous `$0` Free tier (25,000 MAU, OIDC Discovery, PKCE `S256`, JWKS key rotation, passkeys/social/email login).
  2. Strict standard OIDC compliance means WebBridge only needs a standard `OidcIdentityProvider` (`issuerUrl`, `clientId`, `clientSecret`, `callbackUrl`) — no proprietary Auth0 SDK lock-in.
  3. Because the implementation uses standard OIDC Discovery + JWKS (`RS256` / `ES256` / `EdDSA`), switching to **self-hosted Keycloak** (for full data residency) or **Clerk** requires only changing environment variables (`WEBBRIDGE_OIDC_ISSUER`, `WEBBRIDGE_OIDC_CLIENT_ID`, `WEBBRIDGE_OIDC_CLIENT_SECRET`).

---

## 2. Phase 2 — Authentication Architecture

```text
Cloud AI Client (Claude.ai / ChatGPT)
  │
  │ 1. GET /oauth/authorize (PKCE S256, CIMD or DCR, resource=/mcp)
  ▼
WebBridge Gateway (OAuthService)
  │ 2. No valid wb_session cookie -> 302 redirect to /auth/login?return_to=...
  │ 3. /auth/login creates OIDC state + nonce + PKCE verifier (stored in SQLite),
  │    sets HttpOnly SameSite=Lax login-tx cookie, 302 -> Auth0 /authorize
  ▼
External OIDC Provider (Auth0 / Keycloak / OIDC)
  │ 4. User authenticates -> 302 -> WebBridge /auth/callback?code=...&state=...
  ▼
WebBridge Gateway (OidcIdentityProvider)
  │ 5. Validates state + login-tx cookie, exchanges code + PKCE verifier at token_endpoint
  │ 6. Fetches/caches JWKS (refreshes on unknown kid), verifies ID token signature,
  │    iss, aud === clientId, exp/nbf, and exact nonce
  │ 7. Maps (issuer, sub) -> stable internal userId in SQLite (external_identities)
  │ 8. Creates opaque server-side Gateway session (wb_session cookie: HttpOnly, Secure, SameSite=Lax)
  │ 9. 302 -> original /oauth/authorize?... (or /pair)
  ▼
WebBridge Gateway Consent UI (/oauth/authorize)
  │ 10. Authenticated user selects paired device & approves -> WebBridge issues MCP auth code
  │ 11. MCP client exchanges code + PKCE verifier at /oauth/token -> WebBridge MCP tokens
```

### Key Security Invariants
- **Identity Key:** Internal `userId` is bound to `(issuer, sub)` in `external_identities`, **never** `email` (emails can change or be unverified).
- **Fail-Closed Production Startup:** When `NODE_ENV=production`, `LocalDevIdentityProvider` is rejected and `WEBBRIDGE_OIDC_ISSUER`, `WEBBRIDGE_OIDC_CLIENT_ID`, and `WEBBRIDGE_OIDC_CLIENT_SECRET` (with `https://` issuer) are mandatory.
- **Session Revocation:** `wb_session` stores only an opaque random token whose SHA-256 hash is persisted in `gateway_sessions`. `POST /auth/logout` (with CSRF + Same-Origin protection) marks the session `revoked_at` immediately.

---

## 3. Phase 5 — Configuration, Setup & Operations

### Required Production Environment Variables
See `apps/gateway/.env.example` for a full template (never commit real secrets):
- `NODE_ENV=production`
- `WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH=false` (production startup rejects `true`)
- `WEBBRIDGE_GATEWAY_PUBLIC_URL=https://<your-gateway-domain>` (must be `https://`)
- `WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS=https://claude.ai,https://chatgpt.com`
- `WEBBRIDGE_GATEWAY_TOKEN_SECRET=<64-hex-random-secret>` (stored in host secret manager, e.g., Fly Secrets / AWS Secrets Manager / Railway Variables)
- `WEBBRIDGE_OIDC_ISSUER=https://<your-tenant>.auth0.com` (or `https://<keycloak-host>/realms/<realm>`)
- `WEBBRIDGE_OIDC_CLIENT_ID=<client_id>`
- `WEBBRIDGE_OIDC_CLIENT_SECRET=<client_secret>`
- Optional: `WEBBRIDGE_OIDC_SCOPES=openid`, `WEBBRIDGE_OIDC_SESSION_TTL_SEC=86400`

### Auth0 Setup Checklist
1. Create an Auth0 **Regular Web Application**.
2. Set **Allowed Callback URLs** to exact: `https://<your-gateway-domain>/auth/callback`.
3. Set **Allowed Logout URLs** to `https://<your-gateway-domain>/`.
4. Enable **Authorization Code** grant and **PKCE (`S256`)**.
5. Copy the Tenant Domain (`https://<tenant>.auth0.com`), Client ID, and Client Secret into your Gateway secret store.

### Credential Rotation & Recovery
- **IdP JWKS Key Rotation:** Handled automatically — `OidcIdentityProvider` refreshes JWKS on unknown `kid` without downtime.
- **OIDC Client Secret Rotation:** Update `WEBBRIDGE_OIDC_CLIENT_SECRET` in your secret manager and restart the Gateway.
- **Gateway Token Signing Secret Rotation:** Rotating `WEBBRIDGE_GATEWAY_TOKEN_SECRET` immediately invalidates active MCP access tokens and CSRF cookies (clients re-authenticate or use refresh flow after re-consent).
- **Emergency Session Revocation:** `POST /auth/logout` revokes the current `wb_session` in SQLite; `revokeGatewaySessionsByUser(userId)` revokes all sessions for a user.
- **Local Dev vs. Live Provider Status:** All OIDC protocol flows, JWKS rotation, state/nonce/signature checks, and session revocation are **tested locally** against an in-process mock OIDC/JWKS server. Live Auth0 / Claude.ai / ChatGPT handshakes remain **unverified** until deployed to a TLS-terminated host.
