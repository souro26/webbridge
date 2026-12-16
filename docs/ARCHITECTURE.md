# WebBridge Architecture

WebBridge separates **where your AI runs** (cloud web apps or desktop IDEs) from **where your browser and personal memory live** (your machine).

---

## Connection Modes

### 1. Extension-Direct Mode (Zero Local Daemon)

```text
Cloud AI Client (Claude.ai / ChatGPT Web)
   │  HTTPS + OAuth 2.1 (Streamable HTTP MCP)
   ▼
Remote MCP Gateway (apps/gateway)
   │  Outbound WSS Tunnel (Ed25519 challenge-response)
   ▼
WebBridge Chrome Extension (apps/extension)
   ├── Browser Tools (chrome.tabs, content scripts, site allowlist)
   └── Local Style Memory (IndexedDB)
```

- The Chrome extension generates a non-extractable Ed25519 keypair in IndexedDB (`webbridge-device-identity-v1`).
- After one-click browser pairing, the extension maintains an outbound `wss://` tunnel to the Gateway and dispatches all 18 MCP tools directly in the service worker.

### 2. Local Companion Mode (Desktop `stdio` & Local SQLite)

```text
Desktop MCP Client (Claude Desktop / Cursor)        Cloud AI Client
   │  stdio (local IPC)                                 │  HTTPS + OAuth 2.1
   ▼                                                    ▼
Local Companion Daemon (apps/mcp-server) ◄── WSS ──► Remote MCP Gateway
   ├── Local Style Memory (SQLite via Drizzle ORM)
   └── Local WebSocket Bridge (127.0.0.1:37412)
          ▼
     WebBridge Chrome Extension
```

- A single-owner Companion Daemon binds `127.0.0.1:37412` and owns `~/.webbridge/webbridge.sqlite`.
- Additional `stdio` MCP client processes attach transparently over a private local IPC pipe/socket without port or SQLite lock conflicts.

---

## Workspace Packages

| Package | Purpose |
|---|---|
| `apps/extension` | Chrome MV3 extension (Popup, Sidepanel Style Memory UI, Content Script, Background Service Worker, Direct WSS + IndexedDB). |
| `apps/gateway` | Streamable HTTP MCP server, OAuth 2.1 + PKCE + DCR/CIMD, OIDC login adapter, device pairing/revocation, and WSS tunnel router with LRU idle session eviction. |
| `apps/mcp-server` | Local `stdio` MCP server, single-owner Companion Daemon, SQLite memory wiring, `--setup`, `--pair`, and `--doctor` CLI. |
| `packages/shared` | Shared TypeScript types, Zod schemas, tunnel wire protocol, and task-category memory isolation rules. |
| `packages/browser-core` | Transport-agnostic `BrowserTransport` and `TransportBrowserController`. |
| `packages/memory-core` | SQLite + Drizzle ORM schema, migrations, deterministic preference extractor, and `SqliteMemoryRepository`. |
