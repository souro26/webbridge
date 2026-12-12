# Remote Connection Architecture — WebBridge v0.2

> **Status:** Architecture Design Only (No cloud infrastructure or code implemented yet)  
> **Related ADRs:** [ADR-006](file:///c:/Users/User/projects/webbrdige/docs/ADR/006-outbound-companion-gateway.md)

---

## 1. Architectural Goal

Allow cloud-hosted AI clients (e.g., web assistants supporting Remote MCP over HTTPS) to use WebBridge's 8 browser tools and 5 personal memory tools **without**:
- Exposing `127.0.0.1:37412` or the Chrome extension WebSocket to the public internet.
- Duplicating browser automation or memory logic.
- Creating split-brain ownership of `webbridge.sqlite` or the Chrome extension socket.

---

## 2. System Diagram

```text
+-----------------------+
|   Cloud AI Client     |  (Claude Web, ChatGPT Web, etc. via HTTPS MCP)
+-----------+-----------+
            |
            | HTTPS (Streamable HTTP MCP + OAuth 2.1 Bearer)
            v
+-----------------------+
|   HTTPS MCP Gateway   |  (Control-Plane Stateful / Ephemeral Routing)
|   (OAuth + Streamable |   Persists: pairing/revocation; Zero user data)
+-----------+-----------+
            ^
            | Outbound Authenticated WSS Tunnel (initiated by local companion)
            | (mTLS or Device-Signed JWT; no inbound ports on user machine)
            |
+-----------+-------------------------------------------------------+
| Local User Machine                                                |
|                                                                   |
|  +-----------------------------+   stdio / local IPC              |
|  | Local WebBridge Companion   | <----------------------- Local   |
|  | (Evolved apps/mcp-server)   |                          MCP     |
|  |  - createWebBridgeMcpServer |                          Clients |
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

## 3. Key Architectural Evaluations

### A. Should `apps/mcp-server` become the Local Companion?
**Yes.** `apps/mcp-server` already owns:
- `LocalhostWebSocketTransport` (`127.0.0.1:37412`)
- `TransportBrowserController`
- `SqliteMemoryRepository` (`better-sqlite3` + Drizzle)
- `registerBrowserTools` and `registerMemoryTools`

In v0.2, `apps/mcp-server` evolves into the **Local WebBridge Companion** with two runtime modes:
1. **Companion Daemon Mode (`webbridge-companion`):** Runs persistently on the user's machine, owns the single `LocalhostWebSocketTransport` and `DatabaseHandle`, maintains the **outbound** WSS tunnel to the HTTPS MCP Gateway, and optionally listens on a local IPC endpoint (Unix domain socket / Windows named pipe `\\.\pipe\webbridge-mcp`) for local `stdio` clients.
2. **Stdio Shim / Standalone Mode (`webbridge-mcp --stdio`):** Preserves v0.1 compatibility. If a Companion Daemon is already running on the local IPC pipe, the `stdio` process acts as a thin JSON-RPC bridge to the daemon; if no daemon is running, it runs standalone exactly like v0.1.

### B. Is a Separate HTTPS MCP Gateway Needed?
**Yes.** A local user machine behind NAT/firewalls cannot terminate public HTTPS with a valid domain certificate or receive inbound OAuth callbacks reliably. A lightweight **HTTPS MCP Gateway** is required to:
- Terminate TLS 1.3 and `StreamableHTTPServerTransport` on a public `https://` URL required by cloud AI clients.
- Enforce OAuth 2.1 / Bearer token authentication and per-user/per-device rate limits before any traffic reaches the user's machine.
- Route incoming MCP JSON-RPC requests (`POST /mcp`, `GET /mcp`) to the user's active outbound companion tunnel by `deviceId`.

#### Gateway State Model (Persistent vs. Ephemeral)
The Gateway is **not** stateless; it maintains minimal control-plane state while storing **zero user content**:
- **Persistent state:** `userId` records, paired `deviceId` records, Ed25519 device public keys, OAuth client/refresh metadata, and device revocation lists.
- **Ephemeral in-memory state:** Active outbound WSS tunnel connections (keyed by `deviceId`), active `StreamableHTTPServerTransport` sessions (keyed by `mcp-session-id`), SSE `EventStore` buffers (if enabled for short-lived reconnects), and per-user rate-limit counters.
- **Never persisted at Gateway:** SQLite memories, style examples, user profiles, webpage text/HTML, or screenshots.

### C. Avoiding Two Owners of SQLite or the Browser Bridge
- **Problem:** If a local `stdio` MCP client (e.g., Cursor) spawns `apps/mcp-server` *while* a remote companion process is also running, both would try to bind `127.0.0.1:37412` (`EADDRINUSE`) and open `webbridge.sqlite` concurrently.
- **Solution (Single-Owner Companion):**
  - Only **one** process (the Companion Daemon) ever binds `127.0.0.1:37412` and opens `webbridge.sqlite`.
  - A lockfile / PID + local IPC pipe (`\\.\pipe\webbridge-mcp` on Windows, `~/.webbridge/companion.sock` on macOS/Linux) coordinates ownership.
  - Local `stdio` clients spawned by Claude Desktop or Cursor transparently proxy `stdin`/`stdout` JSON-RPC frames over the local IPC pipe to the running Companion Daemon, which instantiates a dedicated `McpServer` session via `createWebBridgeMcpServer(deps)`.

---

## 4. End-to-End Remote Data Flow

1. **Startup & Tunnel:** User starts the Local Companion. It opens `webbridge.sqlite`, starts `LocalhostWebSocketTransport` on `127.0.0.1:37412`, and opens an outbound `wss://` connection to the HTTPS MCP Gateway using its device credential.
2. **Extension Connection:** Chrome MV3 extension connects to `ws://127.0.0.1:37412` and completes `auth_hello` using the local per-install token.
3. **Cloud Client Request:** User triggers a tool (e.g., `browser_get_page`) in a cloud AI client. The cloud client sends an HTTPS `POST /mcp` (Streamable HTTP) with an OAuth Bearer token to the HTTPS MCP Gateway.
4. **Gateway Validation & Routing:** Gateway validates the OAuth token, checks rate limits, resolves the user's paired `deviceId`, and forwards the MCP JSON-RPC frame over the outbound WSS tunnel.
5. **Companion Execution:** Local Companion routes the frame to the `McpServer` session for that remote `mcp-session-id`. `TransportBrowserController` dispatches the action over `127.0.0.1:37412` to the Chrome extension, which executes it and returns the result.
6. **Response:** Result flows back over the outbound WSS tunnel → Gateway → Streamable HTTP response → Cloud AI client.

---

## 5. Migration Plan (v0.1 → v0.2)

1. **Phase 1 (Zero breaking changes):** Extract `createWebBridgeMcpServer` factory in `apps/mcp-server` while keeping `StdioServerTransport` as default.
2. **Phase 2 (Single-owner IPC):** Add local IPC daemon detection so multiple local `stdio` hosts (Claude Desktop + Cursor) can share one Companion process without `EADDRINUSE`.
3. **Phase 3 (Outbound Tunnel Client):** Add `TunnelServerTransport` in `apps/mcp-server` that connects outbound to a gateway URL and pipes JSON-RPC envelopes into per-session `McpServer` instances.
4. **Phase 4 (HTTPS MCP Gateway):** Build `apps/gateway` terminating `StreamableHTTPServerTransport`, OAuth 2.1, persistent device-pairing metadata store, and WSS tunnel routing.

---

## 6. Test Strategy

- **Unit:** `createWebBridgeMcpServer` registers identical 13 tools across stdio and Streamable HTTP transports; tunnel framing & reconnection backoff.
- **Integration:** Local Companion + mock Gateway in-process test (Streamable HTTP `Client` → Gateway → Outbound WSS Tunnel → Companion → SQLite & mock `BrowserTransport`).
- **E2E (Playwright):** Real Chromium extension + Companion + local Gateway over `https://127.0.0.1` self-signed TLS verifying `browser_get_page` and `get_relevant_context` from a Streamable HTTP MCP client.

---

## 7. Risks & Explicit Non-Goals

### Risks
- **Tunnel latency / disconnects:** Long-running `browser_navigate` or `browser_screenshot` calls may exceed edge proxy HTTP timeouts (mitigate with SSE keepalives in Streamable HTTP).
- **Sensitive actions from remote models:** A cloud model could attempt `browser_click` on destructive buttons (mitigate with out-of-band Chrome UI confirmation — see [SECURITY_V02.md](file:///c:/Users/User/projects/webbrdige/docs/SECURITY_V02.md)).

### Explicit Non-Goals for v0.2
- No cloud storage of user memories, examples, or browsing history (SQLite remains 100% local).
- No multi-user shared browser sessions.
- No automatic background scraping of web chat UIs.
- No inbound port forwarding / UPnP on user routers.
