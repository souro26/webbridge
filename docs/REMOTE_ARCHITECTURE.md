# Remote Connection Architecture — WebBridge v0.2

> **Status:** Milestone 1 (Tunnel & Device Auth) and Milestone 2 (Remote MCP Gateway in `apps/gateway`) implemented and tested locally.  
> **Related ADRs:** [ADR-006](file:///c:/Users/User/projects/webbridge/docs/ADR/006-outbound-companion-gateway.md), [ADR-007](file:///c:/Users/User/projects/webbridge/docs/ADR/007-v02-device-pairing-and-oauth.md)

---

## 1. Architectural Goal

Allow cloud-hosted AI clients (such as `claude.ai` and `chatgpt.com` when configured with a public HTTPS Gateway) to use WebBridge's browser automation and personal memory tools **without**:
- Exposing `127.0.0.1:37412` or the Chrome extension WebSocket to the public internet.
- Duplicating browser automation or memory logic in the cloud.
- Creating split-brain ownership of `webbridge.sqlite` or the Chrome extension socket.

---

## 2. System Diagram

```text
+-----------------------+
|   Cloud AI Client     |  (Streamable HTTP MCP + OAuth 2.1 Bearer)
+-----------+-----------+
            |
            | HTTPS (POST/GET/DELETE /mcp)
            v
+-----------------------+
|   apps/gateway        |  (Modular Monolith: OAuth 2.1, Pairing,
|   HTTPS MCP Gateway   |   StreamableHTTPServerTransport, WSS Router)
|                       |  Persists: ControlPlaneStore metadata only
+-----------+-----------+
            ^
            | Outbound Authenticated WSS Tunnel (/tunnel)
            | (Ed25519 challenge-response; no inbound ports on user machine)
            |
+-----------+-------------------------------------------------------+
| Local User Machine                                                |
|                                                                   |
|  +-----------------------------+   stdio / local IPC              |
|  | Local WebBridge Companion   | <----------------------- Local   |
|  | (apps/mcp-server)           |                          MCP     |
|  |  - RemoteTunnelClient       |                          Clients |
|  |  - createWebBridgeMcpServer |                                  |
|  |  - TransportBrowserCtrl     |                                  |
|  |  - SqliteMemoryRepository   |   ~/.webbridge/webbridge.sqlite  |
|  +--------------+--------------+   (Single Owner)                 |
|                 |                                                 |
|                 | ws://127.0.0.1:37412 (Per-install token)        |
|                 v                                                 |
|  +-----------------------------+                                  |
|  | Chrome MV3 Extension        |                                  |
|  | (apps/extension)            |                                  |
|  +-----------------------------+                                  |
+-------------------------------------------------------------------+
```

---

## 3. Gateway Modular Monolith (`apps/gateway`)

`apps/gateway` is structured around clean interfaces so local development runs with zero paid infrastructure while supporting horizontal scaling later:

- **HTTP & Streamable HTTP MCP (`src/server.ts`, `src/mcp/sessionRouter.ts`):**
  - Uses the official MCP SDK `StreamableHTTPServerTransport` on `/mcp`.
  - Binds every `mcp-session-id` to `(userId, deviceId)` and enforces per-user/per-device session limits, per-session request limits, request timeouts, and immediate fail-closed cleanup on disconnect (no action replay).
- **WSS Tunnel Manager (`src/tunnel/tunnelManager.ts`):**
  - Accepts outbound Companion connections on `/tunnel`, verifies Ed25519 challenge-response signatures against paired public keys, enforces auth timeouts and heartbeats, and terminates active tunnels immediately on device revocation.
- **OAuth 2.1 & Pairing (`src/auth/oauthService.ts`, `src/auth/identityProvider.ts`, `src/pairing/pairingService.ts`):**
  - Implements RFC 9728, RFC 8414, RFC 7591, Authorization Code + PKCE (`S256`), refresh token rotation with reuse detection, and RFC 7009 revocation.
  - Isolates user login behind `IdentityProvider` (`LocalDevIdentityProvider` for local dev/tests; blocked in `NODE_ENV=production`).
- **Persistence & Multi-Instance Interfaces (`src/store/controlPlaneStore.ts`, `src/tunnel/connectionRegistry.ts`, `src/middleware/rateLimiter.ts`):**
  - `ControlPlaneStore`: `SqliteControlPlaneStore` (local persistent) and `InMemoryControlPlaneStore` (tests). Stores only user/device IDs, public keys, pairing/revocation records, and OAuth metadata.
  - `TunnelConnectionRegistry` & `CoordinationBroker`: `LocalTunnelConnectionRegistry` and `LocalInProcessBroker` for single-node dev; replaceable with Redis/NATS + PostgreSQL for multi-instance routing and cross-instance revocation broadcasts.

---

## 4. Deployment, Infrastructure & Cost Constraints

- **Local Development ($0):** Runs entirely on `127.0.0.1` using Node.js, `better-sqlite3`, and `LocalDevIdentityProvider`.
- **Production External Requirements (Not Included / Incurs Cost at Scale):**
  - Public domain + TLS 1.3 termination (e.g., Cloudflare, Fly.io, Railway, or Caddy/Nginx).
  - Production OIDC `IdentityProvider` (e.g., Auth0, Clerk, Cognito, or self-hosted OIDC).
  - Managed PostgreSQL (`ControlPlaneStore`) and Redis (`TunnelConnectionRegistry` + `CoordinationBroker` + distributed `RateLimiter`) when scaling horizontally across multiple Gateway instances. Hosting thousands of concurrent users indefinitely cannot be guaranteed at $0.

---

## 5. Compatibility Status

| Capability | Status |
| --- | --- |
| Gateway OAuth 2.1 + PKCE, Pairing, Revocation | **Implemented & Tested Locally** |
| `StreamableHTTPClientTransport` → Gateway → WSS Tunnel → Companion | **Implemented & Tested Locally** |
| Multi-user / multi-device isolation & failure resilience | **Implemented & Tested Locally** |
| Live Claude Web (`claude.ai`) connection | **Not Yet Tested** (requires public HTTPS deployment + production IdP) |
| Live ChatGPT Web (`chatgpt.com`) connection | **Not Yet Tested** (requires public HTTPS deployment + production IdP) |
