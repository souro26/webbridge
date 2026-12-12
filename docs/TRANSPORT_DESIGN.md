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

### B. Remote `StreamableHTTPServerTransport` (Gateway) ↔ `TunnelServerTransport` (Companion)
Verified against `@modelcontextprotocol/sdk` (`1.32.2`):
- `StreamableHTTPServerTransport` (`@modelcontextprotocol/sdk/server/streamableHttp.js`) implements the SDK `Transport` interface (`start`, `send`, `close`, `onmessage`, `onerror`, `onclose`) and exposes `handleRequest(req, res, parsedBody)`, `sessionId`, `closeSSEStream(requestId)`, and `closeStandaloneSSEStream()`.
- `StreamableHTTPServerTransport` is **not** a generic reverse proxy. Under **Option A**, there is **no `McpServer` on the Gateway**. Instead, the Gateway wires `StreamableHTTPServerTransport` directly to a `GatewaySessionBridge`, which forwards discrete JSON-RPC envelopes over the outbound WSS tunnel to a per-session `TunnelServerTransport` on the Local Companion, where `mcpServer.connect(tunnelTransport)` runs.

#### Gateway-to-Companion Bridge Protocol (Proposed Wire Contract)

```ts
// Proposed WSS tunnel envelope between Gateway and Local Companion (not yet implemented)
export type TunnelEnvelope =
  | { type: 'session_open'; sessionId: string; userId: string; deviceId: string }
  | { type: 'session_close'; sessionId: string; reason: 'client_delete' | 'ttl_expired' | 'gateway_shutdown' }
  | {
      type: 'mcp_jsonrpc';
      sessionId: string;
      message: JSONRPCMessage; // @modelcontextprotocol/sdk/types.js
      relatedRequestId?: string | number; // Maps to TransportSendOptions.relatedRequestId
    };
```

#### Concrete Bridge Wiring (Pseudocode)

```ts
// 1. Gateway Side: wires StreamableHTTPServerTransport <-> WSS Tunnel (no McpServer here)
const httpTransport = new StreamableHTTPServerTransport({
  sessionIdGenerator: () => randomUUID(),
  onsessioninitialized: (sessionId) => {
    sessions.set(sessionId, { httpTransport, userId, deviceId });
    wssTunnel.send({ type: 'session_open', sessionId, userId, deviceId });
  },
});

httpTransport.onmessage = (message, extra) => {
  // Forward incoming client JSON-RPC request/notification to Companion
  const relatedRequestId = 'id' in message ? message.id : undefined;
  wssTunnel.send({
    type: 'mcp_jsonrpc',
    sessionId: httpTransport.sessionId!,
    message,
    relatedRequestId,
  });
};

httpTransport.onclose = () => {
  if (httpTransport.sessionId) {
    wssTunnel.send({ type: 'session_close', sessionId: httpTransport.sessionId, reason: 'client_delete' });
    sessions.delete(httpTransport.sessionId);
  }
};

await httpTransport.start(); // Required because no McpServer.connect() is called on Gateway

// When Companion sends { type: 'mcp_jsonrpc', sessionId, message, relatedRequestId } back:
await session.httpTransport.send(message, { relatedRequestId });
```

```ts
// 2. Companion Side: TunnelServerTransport implements MCP SDK Transport for McpServer
export class TunnelServerTransport implements Transport {
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  sessionId?: string;

  constructor(
    public readonly sessionId: string,
    private readonly sendToGateway: (envelope: TunnelEnvelope) => Promise<void>,
  ) {}

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    await this.sendToGateway({
      type: 'mcp_jsonrpc',
      sessionId: this.sessionId,
      message,
      relatedRequestId: options?.relatedRequestId,
    });
  }

  // Invoked by Companion's WSS tunnel receiver when Gateway forwards a message
  deliverFromGateway(message: JSONRPCMessage): void {
    this.onmessage?.(message);
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

// On 'session_open':
const tunnelTransport = new TunnelServerTransport(sessionId, (env) => wssClient.send(env));
const mcpServer = createWebBridgeMcpServer(deps);
await mcpServer.connect(tunnelTransport); // Calls tunnelTransport.start() internally
```

#### Lifecycle & Edge-Case Semantics

| Lifecycle Event | Gateway Behavior | Companion Behavior |
| --- | --- | --- |
| **Initialization & Session Creation** | `POST /mcp` (`initialize`) triggers `onsessioninitialized(sessionId)`; Gateway sends `session_open` then `mcp_jsonrpc(initialize)` over WSS. | Creates `TunnelServerTransport` + `McpServer` via `createWebBridgeMcpServer(deps)`, calls `mcpServer.connect()`, processes `initialize`, and returns `InitializeResult`. |
| **Request / Response Correlation** | `httpTransport.onmessage` tags `relatedRequestId = message.id`; response from Companion is passed to `httpTransport.send(message, { relatedRequestId })` so `StreamableHTTPServerTransport` writes to the matching HTTP/SSE response. | `McpServer` preserves `options.relatedRequestId` when calling `tunnelTransport.send()`. |
| **Notifications** | Server-to-client notifications with `relatedRequestId` stream on the in-flight `POST` SSE; standalone notifications (no `relatedRequestId`) stream on `GET /mcp` SSE if open. | `McpServer` emits notifications via `tunnelTransport.send()`. |
| **Cancellation** | Client `notifications/cancelled` arrives on `POST /mcp` and is forwarded via `mcp_jsonrpc`; if client aborts HTTP `POST` without `notifications/cancelled`, Gateway synthesizes `notifications/cancelled` for that `requestId`. | `McpServer` aborts the in-flight request `AbortSignal` when `notifications/cancelled` is delivered. |
| **Session Deletion** | `DELETE /mcp` or idle TTL (30 min) closes `httpTransport` and sends `session_close`. | Calls `mcpServer.close()` and removes `TunnelServerTransport` from the session map. |
| **Errors & Disconnects** | If WSS tunnel is disconnected when `POST /mcp` arrives, Gateway returns JSON-RPC error `-32000` (`TRANSPORT_DISCONNECTED`) or HTTP `503`. | If WSS tunnel drops, Companion closes all remote `TunnelServerTransport` / `McpServer` sessions (preserving `LocalhostWebSocketTransport` and `dbHandle`). |
| **Reconnection** | When Companion reconnects its WSS tunnel, clients must re-`initialize` new MCP sessions (or use `EventStore` if SSE resumption is added later). | Re-establishes WSS tunnel and awaits new `session_open` envelopes. |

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
3. **SSE Resumption (`EventStore`) Across WSS Reconnects:** Whether the Gateway should buffer SSE events in an `EventStore` to support `Last-Event-ID` resumption if the Companion's WSS tunnel blips mid-request, or require client re-initialization.
