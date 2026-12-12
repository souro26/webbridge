# MCP Multi-Transport Design — WebBridge v0.2

> **Status:** Architecture Design Only (No v0.2 code implemented yet)  
> **Related ADRs:** [ADR-005](file:///c:/Users/User/projects/webbrdige/docs/ADR/005-multi-transport-mcp-factory.md)

---

## 1. Current State (Implemented in v0.1 / Milestone 2)

Verified directly in [apps/mcp-server/src/services/server.ts](file:///c:/Users/User/projects/webbrdige/apps/mcp-server/src/services/server.ts):

- `startWebBridgeServer()` creates **one** `McpServer` instance, registers 8 browser tools (`registerBrowserTools`) and 5 memory tools (`registerMemoryTools`), and connects it to a single `StdioServerTransport`.
- `startWebBridgeServer()` also owns the `DatabaseHandle` (`initializeDatabase`) and `LocalhostWebSocketTransport` (`127.0.0.1:37412`).
- Tool handlers delegate to `TransportBrowserController` (`@webbridge/browser-core`) and `SqliteMemoryRepository` (`@webbridge/memory-core`), keeping tool logic decoupled from WebSocket and SQLite internals.

**Constraint from `@modelcontextprotocol/sdk` (`1.32.2`):**  
`McpServer` binds 1:1 to a single `Transport` via `mcpServer.connect(transport)`. You cannot attach both `StdioServerTransport` and multiple `StreamableHTTPServerTransport` sessions to the same `McpServer` instance.

---

## 2. Target Multi-Transport Architecture (Proposed for v0.2 — Option A)

Per [ARCHITECTURE_REVIEW.md](file:///c:/Users/User/projects/webbrdige/docs/ARCHITECTURE_REVIEW.md), **Option A** is the chosen ownership model:
- The **HTTPS MCP Gateway** terminates `StreamableHTTPServerTransport` at the public HTTP/SSE edge and manages `mcp-session-id` HTTP lifecycle.
- The **Local Companion** (`apps/mcp-server`) never exposes HTTP to the internet. Instead, it creates per-session `McpServer` instances via `createWebBridgeMcpServer(deps)` and connects each one to either `StdioServerTransport` (local) or `TunnelServerTransport` (remote JSON-RPC envelopes over the outbound WSS tunnel).

```text
+-------------------------------------------------------------------+
| Shared Core Services (Singletons in Local Companion)              |
|  - SqliteMemoryRepository (single DatabaseHandle, WAL mode)       |
|  - TransportBrowserController (single LocalhostWebSocketTransport)|
+---------------------------------+---------------------------------+
                                  |
          +-----------------------+-----------------------+
          |                                               |
          v                                               v
+-------------------------+             +-----------------------------------+
| Local Stdio Adapter     |             | Remote Tunnel Session Manager     |
| (1 McpServer instance)  |             | (N McpServer instances, keyed by  |
| StdioServerTransport    |             |  Gateway mcp-session-id)          |
+-------------------------+             | TunnelServerTransport             |
                                        +-----------------+-----------------+
                                                          | Outbound WSS
                                                          v
                                        +-----------------------------------+
                                        | HTTPS MCP Gateway                 |
                                        | StreamableHTTPServerTransport     |
                                        +-----------------------------------+
```

### Shared Factory: `createWebBridgeMcpServer(deps)`

```ts
// Proposed interface (not yet implemented)
export interface WebBridgeMcpDeps {
  browserController: BrowserController;
  memoryRepository: MemoryRepository;
}

export function createWebBridgeMcpServer(deps: WebBridgeMcpDeps): McpServer {
  const server = new McpServer({ name: 'webbridge', version: '0.2.0' });
  registerBrowserTools(server, deps.browserController);
  registerMemoryTools(server, deps.memoryRepository);
  return server;
}
```

Both transports call `createWebBridgeMcpServer(deps)`:
- Zero duplicated Zod schemas.
- Zero duplicated tool handlers.
- Identical 13 tool contracts across local and remote clients.

---

## 3. Transport Adapters

### A. Local `StdioServerTransport`
- **Use case:** Local MCP hosts (Claude Desktop, Cursor, local CLI agents).
- **Lifecycle:** Single `McpServer` connected to `StdioServerTransport`. Process exits on `SIGINT`/`SIGTERM` or `stdin` EOF.
- **Logging:** Strictly `stderr` JSON lines (`apps/mcp-server/src/logger.ts`); `stdout` reserved for JSON-RPC.

### B. Remote `StreamableHTTPServerTransport` (at Gateway) + `TunnelServerTransport` (at Companion)
Available in `@modelcontextprotocol/sdk/server/streamableHttp.js` (`StreamableHTTPServerTransport`) and `webStandardStreamableHttp.js` (`WebStandardStreamableHTTPServerTransport`).

- **Use case:** Cloud-hosted AI clients connecting to the HTTPS MCP Gateway (see [REMOTE_ARCHITECTURE.md](file:///c:/Users/User/projects/webbrdige/docs/REMOTE_ARCHITECTURE.md)).
- **Gateway Session Management (`StreamableHTTPServerTransport`):**
  - Each `initialize` POST without an `mcp-session-id` header allocates a new `sessionId` (`crypto.randomUUID()`), instantiates a `StreamableHTTPServerTransport` at the Gateway stored in `Map<string, GatewaySession>`, and notifies the Local Companion over WSS to spawn a matching `McpServer` + `TunnelServerTransport` for that `sessionId`.
  - Subsequent `POST`, `GET` (SSE notification stream), and `DELETE` requests look up the `StreamableHTTPServerTransport` by `mcp-session-id`, verify `(userId, deviceId)` ownership, and forward discrete JSON-RPC messages over WSS to the Companion.
  - Responses and server-initiated notifications from the Companion are delivered via `transport.send(message, { relatedRequestId })` on the Gateway's `StreamableHTTPServerTransport`.
  - Idle sessions expire after a configurable TTL (e.g., 30 minutes) and send a `session_close` control message to the Companion.

---

## 4. Concurrency, Isolation, Error Handling & Shutdown

| Concern | Design Decision |
| --- | --- |
| **Session Isolation** | Each HTTP client gets its own `McpServer` + `StreamableHTTPServerTransport`. A `DELETE /mcp` or dropped SSE stream only closes that session, leaving other sessions and the browser bridge intact. |
| **Concurrent Browser Tool Calls** | `TransportBrowserController` already assigns unique `requestId` and `correlationId` UUIDs per call (`packages/browser-core/src/controller.ts`). Multiple sessions can safely dispatch concurrent requests, though tab-mutating calls (`browser_navigate`, `browser_click`) on the *same* `tabId` should be serialized per `tabId` via a lightweight per-tab mutex in `BrowserController` in v0.2. |
| **SQLite Concurrency** | `better-sqlite3` runs synchronously in WAL mode with `this.db.transaction(...)` (`packages/memory-core/src/repository.ts`). Single companion process ownership eliminates multi-process write lock contention. |
| **Error Handling** | Unhandled tool errors continue to return `isError: true` with `StructuredError` JSON (`VALIDATION_ERROR`, `TRANSPORT_DISCONNECTED`, `TIMEOUT`, `CONFIRMATION_REQUIRED`, `SENSITIVE_FIELD_BLOCKED`). HTTP transport-level errors (missing/expired `mcp-session-id`, invalid `Origin`, unauthorized bearer token) return standard HTTP `400`/`401`/`404` before reaching `McpServer`. |
| **Graceful Shutdown** | On `SIGTERM`/`SIGINT`: (1) stop accepting new HTTP/tunnel requests, (2) close all active `McpServer` sessions, (3) await in-flight `PendingRequest` timers or reject with `TRANSPORT_DISCONNECTED`, (4) stop `LocalhostWebSocketTransport`, (5) close `dbHandle`. |

---

## 5. Unresolved Decisions

1. **Per-tab Mutex vs. Optimistic Concurrency:** Whether concurrent remote + local clients targeting the same `tabId` should queue per `tabId` or fail fast with `TAB_BUSY`.
2. **Stdio-to-Companion IPC:** Whether local `stdio` clients should talk to an already-running companion daemon over a local named pipe / Unix domain socket (see [REMOTE_ARCHITECTURE.md](file:///c:/Users/User/projects/webbrdige/docs/REMOTE_ARCHITECTURE.md) §3).
