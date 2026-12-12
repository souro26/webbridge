# WebBridge

Model-agnostic browser automation and local-first personal context platform exposed over the Model Context Protocol (MCP).

## Workspace Structure

- `apps/mcp-server` — Node.js MCP server (`stdio`) + localhost WebSocket bridge (`127.0.0.1`)
- `apps/extension` — Chrome Manifest V3 extension (React + Vite)
- `packages/shared` — Shared TypeScript types, Zod tool/protocol schemas, structured errors
- `packages/browser-core` — Transport-agnostic `BrowserTransport` & `TransportBrowserController`
- `packages/memory-core` — SQLite + Drizzle ORM schema and `SqliteMemoryRepository`
- `tests/` — Vitest unit/integration tests and Playwright E2E configuration
- `docs/` — Engineering documentation (`PRD.md`, `ARCHITECTURE.md`, `DATABASE.md`, `SECURITY.md`, `API.md`, `IMPLEMENTATION_PLAN.md`, `ADR/`)

## Commands

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```
