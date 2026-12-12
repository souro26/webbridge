# Client Compatibility Matrix — WebBridge v0.2

> **Status:** Assessment & Design Reference  
> **Scope:** Distinguishes **confirmed protocol compatibility** (local `stdio` MCP vs. remote Streamable HTTP MCP) from **product/account availability**. WebBridge does **not** claim universal compatibility across all AI products.

---

## 1. Compatibility Summary

| Client | Primary Mechanism | Protocol Compatibility | Product / Account Availability & Notes | WebBridge Support Target |
| --- | --- | --- | --- | --- |
| **Claude Desktop** | Local `stdio` MCP | **Confirmed** (`StdioServerTransport`) | Available on desktop app via `claude_desktop_config.json`. | **v0.1 (Supported)** |
| **Cursor** | Local `stdio` MCP (also supports SSE/HTTP) | **Confirmed** (`StdioServerTransport`) | Available in Cursor MCP settings (`.cursor/mcp.json` or global config). | **v0.1 (Supported)** |
| **Other Local MCP Clients** (Windsurf, VS Code Copilot, Zed, Continue, CLI agents) | Local `stdio` MCP | **Confirmed** where client implements MCP `stdio` | Varies by client version and enterprise policy. | **v0.1 (Supported)** |
| **Claude Web (`claude.ai`)** | Remote MCP (HTTPS Streamable HTTP + OAuth 2.1) | **Protocol Compatible** (Streamable HTTP + OAuth) | **Account/plan-gated:** Remote MCP Connectors require eligible paid/team/enterprise plans and connector enablement. | **v0.2 (Target via Gateway)** |
| **ChatGPT Web (`chatgpt.com`)** | Remote MCP / Connectors (HTTPS Streamable HTTP + OAuth) | **Protocol Compatible** where MCP connectors are enabled | **Account/plan-gated:** Custom MCP connectors / Developer Mode availability depends on OpenAI plan tier, workspace admin policy, and feature rollout. | **v0.2 (Target via Gateway)** |
| **Gemini** (Web / CLI / SDK) | **Gemini CLI / Antigravity:** Local `stdio` MCP.<br>**Gemini Web (`gemini.google.com`):** No general user-configurable custom Remote MCP | **Local CLI/IDE:** Confirmed (`stdio`).<br>**Consumer Web:** Not available via open custom MCP URL. | Consumer Gemini web app does not expose a general custom Remote MCP connector for arbitrary user servers; Gemini CLI / developer tools support local MCP. | **Local CLI/IDE: v0.1**<br>**Consumer Web: Not supported** |
| **Kimi** (Web / CLI) | **Kimi CLI / Agent tools:** Local `stdio` MCP.<br>**Kimi Web (`kimi.moonshot.cn`):** No general custom Remote MCP | **Local CLI:** Compatible where MCP `stdio` is supported.<br>**Web:** Not available via open custom MCP URL. | Consumer web interface does not expose user-supplied Remote MCP connectors. | **Local CLI: v0.1 (where MCP supported)**<br>**Consumer Web: Not supported** |

---

## 2. Why WebBridge Does Not Use Browser-Extension Chat Injection

An alternative way to reach web-only AI chats (like consumer Gemini Web or Kimi Web) is injecting content scripts directly into `gemini.google.com` or `chatgpt.com` DOMs to scrape prompts and paste context. WebBridge **explicitly rejects** this approach for v0.1–v0.2 because:
1. Chat web UIs change DOM structure frequently, causing brittle breakages.
2. Injecting automation into third-party AI web apps risks violating their Terms of Service and blurs prompt-injection boundaries.
3. Standard MCP (`stdio` + Streamable HTTP) keeps WebBridge strictly model-agnostic and clean.
