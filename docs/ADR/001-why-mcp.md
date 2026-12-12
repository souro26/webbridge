# ADR-001: Why Model Context Protocol (MCP)

## Status
Accepted

## Context
WebBridge needs to expose both browser automation and personal memory to multiple AI clients without building custom integrations for each model provider.

## Decision
Use the official TypeScript `@modelcontextprotocol/sdk` over `stdio` as WebBridge's external agent interface.

## Consequences
- **Positive:** Any MCP-compatible local host (Claude Desktop, Cursor, custom agents) can discover and call WebBridge tools using standard JSON-RPC schemas.
- **Positive:** Tool contracts are decoupled from the internal browser transport and SQLite storage.
- **Negative / Trade-off:** Web-only chat interfaces that do not support local MCP stdio hosts cannot connect directly in v0.1.
