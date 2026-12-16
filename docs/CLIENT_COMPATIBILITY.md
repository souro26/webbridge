# Client Compatibility Guide

WebBridge works with both cloud-hosted AI web apps and local desktop/coding MCP clients.

---

## Cloud AI Clients (Remote MCP)

### Claude.ai
1. Host `apps/gateway` over HTTPS (see [Production Deployment Guide](PRODUCTION_DEPLOYMENT.md)) and connect your Chrome extension via **Cloud AI Direct Connect** (or pair your Local Companion).
2. In **Claude.ai → Settings → Connectors**, add a custom remote MCP connector pointing to:
   ```text
   https://YOUR-GATEWAY-DOMAIN/mcp
   ```
3. Complete the OAuth login and device selection flow.

### ChatGPT Web
1. Ensure your Gateway URL is reachable over HTTPS and `https://chatgpt.com` is in `WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS`.
2. In **ChatGPT → Settings → Apps / Connectors**, add a custom MCP app pointing to:
   ```text
   https://YOUR-GATEWAY-DOMAIN/mcp
   ```
3. Complete OAuth authorization. When prompting ChatGPT, enable or mention `@WebBridge` so it invokes WebBridge browser and Style Memory tools.
4. *Note:* ChatGPT Web opens a new Streamable HTTP MCP session per turn without sending `DELETE /mcp`. WebBridge's Gateway automatically evicts idle sessions past `WEBBRIDGE_GATEWAY_IDLE_EVICT_GRACE_MS` so multi-turn conversations do not hit per-device session caps.

---

## Desktop & Coding Agents (Local `stdio` MCP)

### Claude Desktop / Cursor / Local Agents
1. Build the workspace (`pnpm build`) and run:
   ```bash
   node apps/mcp-server/dist/index.js --setup
   ```
2. Paste the generated MCP server JSON snippet into your client's MCP config (`claude_desktop_config.json`, Cursor MCP settings, etc.).
3. In the WebBridge extension popup, paste the local bridge token from `~/.webbridge/bridge-token` and click **Save & Connect**.

Run `node apps/mcp-server/dist/index.js --doctor` anytime to verify local build, SQLite database, pairing, and Gateway health.
