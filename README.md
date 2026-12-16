# WebBridge

**WebBridge** connects your real Chrome browser and your personal Style Memory to any MCP-compatible AI client — including **Claude.ai**, **ChatGPT Web**, **Claude Desktop**, and **Cursor**.

Unlike isolated cloud sandboxes or headless Playwright wrappers, WebBridge runs inside your actual Chrome profile (with your existing logins, tabs, and per-site permissions) while keeping your Style Memory, browsing data, and device keys local on your machine.

---

## Two Ways to Use WebBridge

### 1. Extension-Direct Mode (Recommended for Claude.ai & ChatGPT Web)
No local Node.js daemon or terminal required:
1. Install the **WebBridge Chrome Extension** (or load `apps/extension/dist` in `chrome://extensions`).
2. Open the WebBridge popup → **Cloud AI Direct Connect** → enter your Gateway URL → click **Pair & Connect** and approve in your browser.
3. Add `https://YOUR-GATEWAY-DOMAIN/mcp` as a custom MCP connector in **Claude.ai** or **ChatGPT Web** and sign in with OAuth.

Your browser executes all 18 MCP tools directly over an Ed25519-authenticated `wss://` tunnel and stores your Style Memory locally in Chrome IndexedDB.

### 2. Local Companion Mode (For Claude Desktop, Cursor & Local Agents)
For local `stdio` MCP clients and persistent local SQLite (`~/.webbridge/webbridge.sqlite`):
```bash
pnpm install && pnpm build
node apps/mcp-server/dist/index.js --setup
```
Or pair the local Companion Daemon with a remote Gateway:
```bash
node apps/mcp-server/dist/index.js --pair --gateway http://127.0.0.1:8787
WEBBRIDGE_GATEWAY_URL=http://127.0.0.1:8787 node apps/mcp-server/dist/index.js --daemon
node apps/mcp-server/dist/index.js --doctor --gateway http://127.0.0.1:8787
```

---

## Key Capabilities

- **Real Browser Control (8 MCP tools):** List permitted tabs, open tabs/windows, navigate, extract sanitized page text & interactive elements, click, type, and capture native MCP screenshots.
- **Portable Local-First Style Memory (10 MCP tools):** Save explicit writing, communication, technical, and working preferences; capture before/after style examples; retrieve task-scoped memories (`coding` vs. `writing` isolation); update or delete anytime.
- **Passive Edit-Capture:** When you edit substantial text in `<textarea>` or `contenteditable` fields on permitted sites, WebBridge offers a one-click *"Save this edit to Style Memory?"* prompt (sensitive fields like passwords, OTPs, and payment inputs are automatically excluded).
- **Strict Security Boundaries:** Per-origin allowlist (default-deny for unconfigured sites), OAuth 2.1 + PKCE, OIDC human login, Ed25519 device authentication, and CSRF/Origin protections.

---

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md) — How Extension-Direct Mode, Local Companion Mode, and the Remote MCP Gateway work together.
- [MCP Tools & Gateway API](docs/API.md) — Reference of all 18 MCP tools and Gateway endpoints.
- [Client Compatibility Guide](docs/CLIENT_COMPATIBILITY.md) — Setup instructions for Claude.ai, ChatGPT Web, Claude Desktop, and Cursor.
- [Security Model](docs/SECURITY.md) — Authentication, site permissions, and local-first privacy boundaries.
- [Privacy Policy](docs/PRIVACY_POLICY.md) — Data handling and Chrome Web Store permission disclosures.
- [Production Deployment Guide](docs/PRODUCTION_DEPLOYMENT.md) — Hosting the Gateway (`Dockerfile` / `fly.toml`), Auth0 setup, and packaging the extension (`pnpm package:extension`).

---

## Development

Requires Node.js >= 22 and pnpm >= 9:

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm package:extension
```
