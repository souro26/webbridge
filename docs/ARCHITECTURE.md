# System Architecture — WebBridge v0.1

## 1. High-Level Overview

WebBridge separates external AI agent integration (MCP), browser orchestration (`browser-core`), persistent personal memory (`memory-core`), and Chrome browser execution (`apps/extension`).

```text
+------------------+       stdio (JSON-RPC)       +-----------------------+
|  MCP Host / AI   | <--------------------------> |   apps/mcp-server     |
|  Client          |                              |  - browserTools (8)   |
+------------------+                              |  - memoryTools (5)    |
                                                  +-----------+-----------+
                                                              |
                                      +-----------------------+-----------------------+
                                      |                                               |
                                      v                                               v
                       +-----------------------------+                 +-----------------------------+
                       |   packages/browser-core     |                 |    packages/memory-core     |
                       |   TransportBrowserController|                 |    SqliteMemoryRepository   |
                       +--------------+--------------+                 +--------------+--------------+
                                      |                                               |
                                      | BrowserTransport (abstract)                   | Drizzle ORM
                                      v                                               v
                       +-----------------------------+                 +-----------------------------+
                       | LocalhostWebSocketTransport |                 |    SQLite (local file)      |
                       | ws://127.0.0.1:<port>       |                 |    ~/.webbridge/webbridge.db|
                       +--------------+--------------+                 +-----------------------------+
                                      |
                                      | Authenticated WebSocket (v0.1)
                                      v
                       +-----------------------------+
                       |      apps/extension         |
                       |  MV3 Service Worker + DOM   |
                       +-----------------------------+
```

## 2. Package & App Responsibilities

- **`packages/shared`**: Canonical TypeScript types, `WebBridgeError`, Zod input/output schemas for all 13 MCP tools, and Zod schemas for the bridge wire protocol (`auth_hello`, `auth_ack`, `request`, `response`, `event`).
- **`packages/browser-core`**: Defines the transport-agnostic `BrowserTransport` interface and `TransportBrowserController`, which validates inputs/outputs and manages `correlationId` and timeouts.
- **`packages/memory-core`**: Defines Drizzle ORM SQLite tables (`user_profile`, `memories`, `examples`, `memory_events`, `schema_version`), SQLite WAL connection helper, and `SqliteMemoryRepository`.
- **`apps/mcp-server`**: Hosts the `@modelcontextprotocol/sdk` `McpServer` over `StdioServerTransport`, wires `LocalhostWebSocketTransport` (bound to `127.0.0.1`), and registers browser and memory tools in separate modules.
- **`apps/extension`**: Chrome Manifest V3 extension with:
  - `background/`: Service worker maintaining the authenticated localhost WebSocket connection with exponential-backoff reconnection.
  - `content/`: Content script for page-scoped DOM extraction and interaction.
  - `popup/`: React UI showing bridge connection/authentication state.
  - `sidepanel/`: React UI for inspecting and approving personal memories.

## 3. Communication Flow

1. The MCP host spawns `apps/mcp-server` and communicates over `stdin`/`stdout` using JSON-RPC.
2. `apps/mcp-server` binds a WebSocket server strictly on `127.0.0.1` and opens the local SQLite database.
3. The Chrome extension service worker connects to `ws://127.0.0.1:<port>` and sends `auth_hello` with the shared local token.
4. On `auth_ack (authenticated: true)`, the transport is marked connected.
5. When an AI client invokes e.g. `browser_get_tabs`, `browserTools` calls `BrowserController.getTabs()`, which validates the input, generates a `correlationId`, and sends a `BridgeRequestMessage` with a unique `requestId` over `BrowserTransport`.
6. The extension executes the action and returns a `BridgeResponseMessage` matching `requestId` and `correlationId`.

## 4. MCP Integration & Client Compatibility Reality

WebBridge does **not** claim universal compatibility across all AI products. Client capabilities differ fundamentally:

| Integration Mode | How It Works | Examples | WebBridge v0.1 Support |
| --- | --- | --- | --- |
| **Local MCP (stdio)** | Host spawns local Node process and talks over `stdin`/`stdout`. | Claude Desktop, Cursor, Windsurf, local CLI agents | **Supported** (primary v0.1 target) |
| **Remote MCP (HTTP/SSE)** | Cloud-hosted AI calls a publicly reachable HTTPS endpoint. | Web-hosted ChatGPT / Claude.ai remote connectors | **Not supported in v0.1** (would require tunneling/auth and violates local-only boundary) |
| **Browser-extension capture** | Extension injects UI/scripts into web chat pages (e.g. `chatgpt.com`, `claude.ai`). | Browser-native copilot extensions | **Not in v0.1** (explicitly excluded; fragile DOM coupling) |

## 5. Browser Lifecycle

- The extension service worker may be suspended by Chrome MV3 when idle.
- On wake/startup/install, it reconnects with exponential backoff (`2s` up to `30s`) and re-authenticates via `auth_hello`.
- If a tool call arrives while disconnected, `TransportBrowserController` fails fast with `TRANSPORT_DISCONNECTED`.

## 6. Memory Lifecycle

1. **Capture:** User edits AI output and submits it via `save_user_feedback` (or extension UI).
2. **Staging:** The before/after pair is stored in `examples`. Any derived preference is inserted into `memories` with `approvalStatus: 'pending'`.
3. **Approval:** User inspects and approves/edits/rejects via `update_memory` or the extension sidepanel.
4. **Retrieval:** `get_relevant_context` defaults to `approvedOnly: true`, ensuring unapproved inferences never silently alter future prompts.
5. **Audit:** Every state change appends a record to `memory_events`.
