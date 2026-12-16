# WebBridge Security Model

WebBridge is designed so that remote AI clients can only use tools on websites and devices you have explicitly authorized, while personal memory and browser state remain on your machine.

---

## 1. User & Client Authentication (Remote MCP Gateway)

- **Human Login (OIDC):** Production deployments authenticate users via an external OIDC provider (such as Auth0) using Authorization Code Flow with PKCE (`S256`), strict `state` and `nonce` validation, JWKS signature verification, and `HttpOnly` / `Secure` / `SameSite` session cookies.
- **MCP Client Authorization (OAuth 2.1):** WebBridge issues short-lived, resource-bound access tokens and rotating refresh tokens (`offline_access`) using PKCE `S256`, supporting Dynamic Client Registration (DCR) and Client ID Metadata Documents (CIMD).
- **Scope Enforcement:** The `/mcp` endpoint strictly requires the `mcp:tools` scope; device-management scopes (`mcp:devices`) cannot invoke browser or memory tools.
- **CSRF & Origin Protection:** Pairing approval (`POST /api/pairing/approve`) and OAuth consent validate session-bound CSRF tokens, `Origin`/`Referer` headers, and configured `WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS`.

---

## 2. Device Identity & Tunnel Ownership

- **Ed25519 Device Authentication:** Whether running in Extension-Direct Mode (non-extractable WebCrypto `CryptoKey` in IndexedDB) or Local Companion Mode (`~/.webbridge/device-credentials.json` with private-key consistency checks), the private key never leaves your device.
- **Explicit Session Ownership:** Every Gateway request is scoped to `userId → deviceId → tunnel connection → MCP session`. Cross-user or cross-device routing is rejected.
- **Immediate Revocation:** Revoking a device immediately closes its active tunnel and invalidates associated access/refresh tokens.

---

## 3. Browser & Data Controls

- **Default-Deny Site Permissions:** Unconfigured websites are blocked by default. Only origins explicitly allowed in the WebBridge extension popup/sidepanel can be listed, read, clicked, typed into, or captured by passive edit-capture.
- **Sensitive Field Protection:** Password, OTP, auth, and payment inputs are classified and blocked from automated reading, typing, and passive edit-capture.
- **Untrusted Web Content:** Extracted page text and elements are treated as untrusted data and bounded in size.
- **Local-First Memory Privacy:** Style Memory (SQLite or IndexedDB) stays on your device. The Gateway persists only control-plane metadata (user reference, device ID, public key, OAuth metadata) and never stores page content, screenshots, or memories.
