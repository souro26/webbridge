# Client Compatibility Matrix — WebBridge v0.2

> **Status:** Evidence-Based Assessment  
> **Scope:** Separates **confirmed protocol support**, **product availability**, **account/plan restrictions**, and **unverified assumptions** with official documentation links. WebBridge does **not** claim universal compatibility.

---

## 1. Compatibility Matrix

| Client | Connection Mechanism | Confirmed Protocol Support | Product Availability & Account/Plan Restrictions | Unverified Assumptions | Official Docs |
| --- | --- | --- | --- | --- | --- |
| **Claude Desktop** | Local `stdio` MCP (`claude_desktop_config.json`) | **Confirmed:** Supports local `stdio` MCP servers (`StdioServerTransport`). | Available on Claude Desktop (macOS/Windows); local MCP does not require Remote MCP connector tiers. | Enterprise MDM policies may restrict local MCP execution in managed orgs. | [Model Context Protocol — For Server/Client Users](https://modelcontextprotocol.io/quickstart/user) |
| **Cursor** | Local `stdio` MCP (`~/.cursor/mcp.json`, `.cursor/mcp.json`) or Remote HTTP/SSE | **Confirmed:** Supports both local `stdio` and remote HTTP/SSE MCP servers. | Available in Cursor IDE settings (**Features → MCP**). | Exact Streamable HTTP vs. legacy SSE fallback behavior across Cursor versions not yet tested against WebBridge Gateway. | [Cursor MCP Docs](https://docs.cursor.com/context/model-context-protocol) |
| **Claude Web (`claude.ai`)** | Remote MCP (Custom Connectors over HTTPS Streamable HTTP + OAuth) | **Confirmed (Protocol):** Supports remote MCP servers over HTTPS (Streamable HTTP / SSE) + OAuth. | **Account/plan-gated:** Remote Custom Connectors require eligible paid/Team/Enterprise plans and connector enablement; server must be publicly reachable over HTTPS (port 443). | Exact OAuth Dynamic Client Registration / CIMD requirements for `claude.ai` connectors not yet verified end-to-end against a live Gateway. | [Claude Help Center — Custom Connectors using Remote MCP](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp) · [Anthropic Messages API MCP Connector](https://docs.anthropic.com/en/docs/agents-and-tools/mcp-connector) |
| **ChatGPT Web (`chatgpt.com`)** | Remote MCP / Connectors (Developer Mode over HTTPS Streamable HTTP / SSE + OAuth) | **Confirmed (Protocol):** Supports remote MCP servers over Streamable HTTP and SSE, with OAuth or public auth. | **Account/plan-gated:** Custom MCP Connectors / Developer Mode require eligible paid tiers (Plus, Pro, Business, Enterprise/Edu) and workspace/feature enablement. | Exact ChatGPT OAuth CIMD/DCR and `readOnlyHint` / write-confirmation UX behavior not yet verified end-to-end against WebBridge Gateway. | [OpenAI Platform — MCP / Connectors Docs](https://platform.openai.com/docs/mcp) |
| **Gemini** (Gemini CLI / Antigravity vs. Gemini Web) | **Gemini CLI:** Local `stdio` MCP (`~/.gemini/settings.json`).<br>**Gemini Web:** No general custom Remote MCP URL. | **Local CLI:** Confirmed (`stdio` MCP).<br>**Consumer Web (`gemini.google.com`):** No documented open custom Remote MCP connector. | Gemini CLI is open-source local tooling; consumer Gemini Web does not expose arbitrary user-hosted Remote MCP endpoints. | Whether Gemini CLI also supports Streamable HTTP remote URLs in all releases without a local proxy is unverified here. | [Gemini CLI Repository](https://github.com/google-gemini/gemini-cli) |
| **Kimi** (Kimi Code CLI / Desktop vs. Kimi Web) | **Kimi Code:** Local `stdio`, `http`, and `sse` (`~/.kimi-code/mcp.json`).<br>**Kimi Web:** No general custom Remote MCP URL. | **Kimi Code CLI/Desktop:** Confirmed (`stdio`, `http` with optional OAuth, `sse`).<br>**Consumer Web:** Not documented for arbitrary user MCP servers. | Available in Kimi Code CLI and Desktop app; consumer web chat does not expose arbitrary custom Remote MCP URLs. | Kimi Code's OAuth flow against WebBridge's v0.2 Gateway is not yet tested. | [Kimi Code Docs — MCP](https://www.kimi.com/code/docs/en/kimi-cli/guides/mcp.html) |
| **Other Local MCP Clients** (VS Code Copilot, Windsurf, Zed, Continue) | Local `stdio` MCP | **Confirmed** where client implements MCP `stdio`. | Depends on client version and workspace/enterprise policies. | Individual client quirks (e.g., tool-count limits, `stderr` handling) must be tested per client. | [MCP Clients List](https://modelcontextprotocol.io/clients) |

---

## 2. Why WebBridge Does Not Use Browser-Extension Chat Injection

An alternative way to reach web-only AI chats (like consumer Gemini Web or Kimi Web) is injecting content scripts directly into third-party AI web pages to scrape prompts and paste context. WebBridge **explicitly rejects** this approach for v0.1–v0.2 because:
1. Chat web UIs change DOM structure frequently, causing brittle breakages.
2. Injecting automation into third-party AI web apps risks violating their Terms of Service and blurs prompt-injection boundaries.
3. Standard MCP (`stdio` + Streamable HTTP) keeps WebBridge strictly model-agnostic and clean.
