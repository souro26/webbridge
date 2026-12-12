# WebBridge v0.2 — Architecture Design Review & Correction

> **Status:** Architecture Review (No source code, database, or cloud changes)  
> **Scope:** Resolves the transport-ownership contradiction between `TRANSPORT_DESIGN.md` and `REMOTE_ARCHITECTURE.md`, corrects gateway state terminology, strengthens the privacy and sensitive-action models, and grounds client compatibility in official documentation.

---

## 1. Contradiction Identified & Resolved

In the initial v0.2 draft:
- `TRANSPORT_DESIGN.md` implied the **Local Companion** would instantiate and manage `StreamableHTTPServerTransport` sessions.
- `REMOTE_ARCHITECTURE.md` stated the **HTTPS MCP Gateway** would terminate `StreamableHTTPServerTransport` and forward JSON-RPC frames over an outbound WSS tunnel.

These are two incompatible transport-ownership models. Below is the formal comparison.

---

## 2. Option A vs. Option B Comparison

| Dimension | Option A: Gateway Terminates `StreamableHTTPServerTransport`, Proxies MCP JSON-RPC over WSS | Option B: Companion Owns `StreamableHTTPServerTransport`, Gateway Proxies Raw HTTP/SSE |
| --- | --- | --- |
| **MCP Session Lifecycle** | Gateway owns `StreamableHTTPServerTransport` instances keyed by `mcp-session-id`; notifies Companion on `initialize` / `DELETE` / TTL expiry so Companion creates/closes matching `McpServer` + `TunnelServerTransport`. | Companion owns `StreamableHTTPServerTransport`; Gateway must still track HTTP request/stream IDs across WSS. |
| **Streamable HTTP Semantics** | `StreamableHTTPServerTransport` runs directly on Node/WebStandard HTTP at the edge, handling `POST`/`GET`/`DELETE`, `400`/`404`, and `Mcp-Session-Id` headers natively. | HTTP requests and chunked SSE responses must be serialized into custom multiplexed frames inside WSS. |
| **SSE Notification Streams** | Edge Gateway manages `GET /mcp` SSE streams, `EventStore` priming, and `closeSSEStream()` directly against `ServerResponse`. | Long-lived SSE streams over a single WSS tunnel risk head-of-line blocking and broken backpressure when HTTP clients disconnect. |
| **Request / Response Correlation** | Gateway passes `{ sessionId, jsonRpcMessage }` over WSS; `StreamableHTTPServerTransport.send(msg, { relatedRequestId })` correlates responses via JSON-RPC `id`. | Requires two correlation layers: HTTP stream ID + JSON-RPC `id`. |
| **Cancellation** | Client sends `notifications/cancelled` (or closes HTTP request); Gateway forwards notification over WSS to Companion's `McpServer` session. | HTTP abort must be translated into custom WSS stream-abort frames and re-interpreted locally. |
| **Reconnection** | If WSS drops briefly, Gateway returns `503`/`TRANSPORT_DISCONNECTED` or holds SSE retry interval; when Companion reconnects, new sessions resume cleanly. | Any WSS blip tears down all active HTTP/SSE streams simultaneously. |
| **Authentication** | Gateway validates OAuth 2.1 Bearer tokens and binds `userId` + `deviceId` to `mcp-session-id` *before* forwarding JSON-RPC. | Gateway must still terminate TLS + OAuth, then forward auth context inside HTTP tunnel headers. |
| **Session Isolation** | Gateway enforces `(userId, deviceId) === session.owner` at the edge; Companion isolates each `sessionId` in its own `McpServer` instance. | Isolation is split across two HTTP/tunnel layers. |
| **Operational Complexity** | **Lower:** Gateway uses `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport`; Companion uses a simple 5-method `TunnelServerTransport`. | **Higher:** Requires building and debugging a custom HTTP+SSE-over-WebSocket reverse proxy. |
| **Security Boundaries** | **Stronger:** Gateway inspects/rate-limits individual JSON-RPC methods (`tools/call`) at the edge before traffic reaches the user's machine. | Gateway sees opaque HTTP byte streams unless it parses them anyway. |

### Decision: **Option A (Chosen)**
**The HTTPS MCP Gateway owns `StreamableHTTPServerTransport` (HTTP/SSE edge and `mcp-session-id` lifecycle).**  
**The Local Companion owns `createWebBridgeMcpServer(deps)` instances bound to either `StdioServerTransport` (local) or `TunnelServerTransport` (remote WSS tunnel).**

**Rejected Alternative (Option B):** Rejected because tunneling long-lived SSE streams and chunked HTTP responses inside a single outbound WebSocket introduces head-of-line blocking, fragile backpressure, and duplicated correlation logic without improving security.

---

## 3. Final Protocol Boundaries Diagram

```text
+-----------------------------------------------------------------------+
| Cloud AI Client (Claude Web, ChatGPT Web, etc.)                       |
+-----------------------------------+-----------------------------------+
                                    |
                                    | 1. HTTPS Streamable HTTP (POST/GET/DELETE /mcp)
                                    |    OAuth 2.1 Bearer + Mcp-Session-Id
                                    v
+-----------------------------------------------------------------------+
| HTTPS MCP Gateway (Public Edge)                                       |
|  - Terminates TLS 1.3 + OAuth 2.1                                     |
|  - Owns StreamableHTTPServerTransport (per mcp-session-id)            |
|  - Persists: userId, deviceId, publicKey, pairing/revocation state    |
|  - Ephemeral: active WSS tunnel map, rate-limit counters, sessions    |
|  - Zero storage of memories, examples, or webpage content             |
+-----------------------------------+-----------------------------------+
                                    ^
                                    | 2. Outbound Authenticated WSS Tunnel
                                    |    JSON-RPC envelopes: { sessionId, message }
                                    |    (Companion initiates; zero inbound ports)
+-----------------------------------+-----------------------------------+
| Local WebBridge Companion (Evolved apps/mcp-server)                   |
|  - Single owner of webbridge.sqlite & 127.0.0.1:37412                 |
|  - Shared singletons: TransportBrowserController, SqliteMemoryRepo    |
|  - Per-session McpServer (via createWebBridgeMcpServer factory):      |
|      * Remote sessions -> TunnelServerTransport                       |
|      * Local clients   -> StdioServerTransport (or local IPC shim)    |
+-----------------------------------+-----------------------------------+
                                    |
                                    | 3. ws://127.0.0.1:37412 (Per-install token)
                                    v
+-----------------------------------------------------------------------+
| Chrome MV3 Extension (apps/extension)                                 |
|  - Executes chrome.tabs / content script DOM actions                  |
|  - Enforces out-of-band human confirmation UI for sensitive actions   |
+-----------------------------------------------------------------------+
```

---

## 4. Remaining Unresolved Decisions

1. **Local Multi-Host IPC Mechanism:** Whether local `stdio` clients (Claude Desktop + Cursor running simultaneously alongside a Companion Daemon) should connect via Windows Named Pipe (`\\.\pipe\webbridge-mcp`) / Unix socket or a token-authenticated `127.0.0.1` IPC socket.
2. **Per-Tab Concurrency Policy:** Whether concurrent local + remote calls targeting the same Chrome `tabId` serialize in a per-tab queue or fail fast with `TAB_BUSY`.
3. **Gateway Hosting Model:** Self-hosted Node service vs. edge runtime (`WebStandardStreamableHTTPServerTransport` + Durable Objects / Redis for tunnel routing).
4. **SSE Resumption (`EventStore`) Across WSS Reconnects:** Whether the Gateway buffers SSE events for `Last-Event-ID` replay when the Companion WSS tunnel blips, or requires clients to re-initialize.

---

## 5. Staged Implementation Plan

1. **Stage 1 — Companion Refactor (Local):** Extract `createWebBridgeMcpServer(deps)` in `apps/mcp-server`; harden `LocalhostWebSocketTransport` (`crypto.timingSafeEqual`, 5s auth timeout, post-auth socket replacement).
2. **Stage 2 — Out-of-Band Confirmation (Extension):** Replace in-band `confirmed: true` trust with Chrome Extension UI confirmation prompts for sensitive actions.
3. **Stage 3 — `TunnelServerTransport` & Single-Owner IPC (Companion):** Implement `TunnelServerTransport` (MCP SDK `Transport`) and single-owner daemon lock/IPC.
4. **Stage 4 — HTTPS MCP Gateway:** Implement Gateway terminating `StreamableHTTPServerTransport`, OAuth 2.1, device pairing, and persistent pairing metadata store.
5. **Stage 5 — End-to-End Verification:** Test Streamable HTTP client → local test Gateway → WSS → Companion → real Chromium extension.
