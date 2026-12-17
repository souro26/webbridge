# Tether

**Tether** lets any AI **actually use your real Chrome browser** (your existing logins, tabs, clicking, typing, navigating, reading, and screenshots) **while remembering what you like** — the tone of your emails, how you write notes, your technical preferences, and your synced ChatGPT & Claude history — all stored locally on your machine.

Unlike isolated cloud sandboxes or stateless browser wrappers, Tether runs inside your real Chrome profile and keeps your **Style Memory**, **Context Vault**, and **device keys** local on your device.

[![Watch Tether Demo](docs/assets/tether-demo.jpg)](https://github.com/souro26/webbridge/raw/main/docs/assets/tether-demo.mp4)

<video src="https://github.com/souro26/webbridge/raw/main/docs/assets/tether-demo.mp4" controls="controls" muted="muted" style="max-width: 100%;"></video>

---

## Why Tether?

- **Full Real-Browser Control (8 MCP tools):** List permitted tabs, open tabs/windows, navigate, extract sanitized page text & interactive elements, click, type, and capture native MCP screenshots — using your real Chrome sessions.
- **Remembers How You Write & Work (10+ MCP tools):** Stores your explicit writing, email, note-taking, communication, and coding preferences, plus before/after style examples, with task-scoped retrieval (`writing` vs. `coding` isolation).
- **Passive Edit-Capture:** Edit text in `<textarea>` or `contenteditable` fields (like emails or notes) on permitted sites and Tether offers a one-click *"Save this edit to Style Memory?"* prompt — automatically excluding passwords, OTPs, and payment fields.
- **Local Context Vault (ChatGPT + Claude Auto-Sync):** Automatically syncs your ChatGPT Web and Claude.ai conversation history into local Chrome IndexedDB so you can search past context across any AI without storing your chats in the cloud.
- **Strict Security Boundaries:** Per-origin allowlist (default-deny for unconfigured sites), OAuth 2.1 + PKCE, OIDC login (including Sign in with Google), Ed25519 device authentication, and CSRF/Origin protections.

---

## Two Ways to Use Tether

### 1. Extension-Direct Mode (Recommended for Claude.ai & ChatGPT Web)
No local Node.js daemon or terminal required:
1. Download `webbridge-extension.zip` from **[GitHub Releases](https://github.com/souro26/webbridge/releases)** and unzip it (or build `apps/extension/dist`).
2. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** on the unzipped folder.
3. Open the Tether extension panel and click **Sign in & Connect** to pair your browser.
4. Add `https://tether-kxlm.onrender.com/mcp` (or your self-hosted Gateway `/mcp` URL) as a custom MCP connector in **Claude.ai** or **ChatGPT Web** and sign in with OAuth.

Your browser executes all MCP tools directly over an Ed25519-authenticated `wss://` tunnel and stores your Style Memory and Context Vault locally in Chrome IndexedDB.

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

## Registries & Listings

- **Official MCP Registry:** `io.github.souro26/tether`
- **Glama:** [glama.ai/mcp/servers/souro26/webbridge](https://glama.ai/mcp/servers/souro26/webbridge)

---

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md) — How Extension-Direct Mode, Local Companion Mode, and the Remote MCP Gateway work together.
- [MCP Tools & Gateway API](docs/API.md) — Reference of all MCP tools and Gateway endpoints.
- [Client Compatibility Guide](docs/CLIENT_COMPATIBILITY.md) — Setup instructions for Claude.ai, ChatGPT Web, Claude Desktop, and Cursor.
- [Security Model](docs/SECURITY.md) — Authentication, site permissions, and local-first privacy boundaries.
- [Privacy Policy](docs/PRIVACY_POLICY.md) — Data handling and browser permission disclosures.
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
