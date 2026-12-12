# ADR-005: Multi-Transport MCP Server Factory (`stdio` & Streamable HTTP)

## Status
Proposed (v0.2)

## Context
WebBridge v0.1 (`apps/mcp-server/src/services/server.ts`) creates a single `McpServer` bound to `StdioServerTransport`. In `@modelcontextprotocol/sdk` (`1.32.2`), each `McpServer` instance binds 1:1 to a single `Transport`. Supporting cloud-hosted AI clients requires `StreamableHTTPServerTransport` with concurrent per-client sessions (`mcp-session-id`), without duplicating tool schemas or business logic.

## Decision
1. Adopt **Option A** ([ARCHITECTURE_REVIEW.md](file:///c:/Users/User/projects/webbrdige/docs/ARCHITECTURE_REVIEW.md)): the **HTTPS MCP Gateway** owns `StreamableHTTPServerTransport` at the HTTP/SSE edge, while the **Local Companion** owns `StdioServerTransport` (local) and `TunnelServerTransport` (remote JSON-RPC over WSS).
2. Extract a `createWebBridgeMcpServer({ browserController, memoryRepository })` factory in `apps/mcp-server` that registers the 13 tools onto a fresh `McpServer` per transport/session, while sharing singleton `TransportBrowserController` and `SqliteMemoryRepository` instances underneath.

## Consequences
- **Positive:** Zero duplicated tool definitions across `StdioServerTransport` and `StreamableHTTPServerTransport`.
- **Positive:** Per-session `McpServer` isolation ensures one disconnected HTTP client does not tear down other sessions or the browser bridge.
- **Negative / Trade-off:** Concurrent sessions targeting the same browser `tabId` require per-tab serialization in `BrowserController`.
