# Product Requirements Document (PRD) — WebBridge v0.1

## 1. Product Vision

WebBridge is a **model-agnostic, local-first browser automation and personal context platform**. It gives any MCP-compatible AI client two capabilities without vendor lock-in:

1. **Real-browser automation** via an authenticated local bridge to the user's Chrome browser.
2. **Cross-model personal memory** stored locally in SQLite so users never have to re-explain their writing style, tone, formatting rules, or professional background when switching models or clients.

## 2. Target Users

- **Developers and power users** who switch between multiple AI clients (e.g., Claude Desktop, Cursor, local agents, custom MCP hosts) and want consistent personal context across all of them.
- **Knowledge workers and job seekers** who repeatedly edit AI-generated drafts (cover letters, emails, technical summaries) and want those corrections remembered locally without uploading personal data to a third-party cloud memory service.

## 3. Problem Statement

Today's AI ecosystem has two structural gaps:

- **Siloed memory:** Preferences learned by one vendor's hosted assistant do not transfer to other models or local tools. Users repeatedly paste the same background, tone instructions, and corrections.
- **Disconnected browser context:** Most AI clients run in a sandbox or chat window without safe, structured access to the user's live authenticated browser tabs.

## 4. User Stories

- **US-1 (Tab Inspection):** As a user, I want my AI assistant to list my open Chrome tabs and read the active page's text so I can ask questions about what I am currently viewing.
- **US-2 (Browser Interaction):** As a user, I want my AI assistant to open tabs, navigate to URLs, click elements, type into forms, and take screenshots using structured tool calls.
- **US-3 (Cross-Model Profile):** As a user, I want to store my preferred writing style, tone, and formatting rules once locally so any connected MCP client can retrieve them.
- **US-4 (Learning from Edits):** As a user, when I revise an AI-generated draft (e.g., making a cover letter more direct), I want to save that before/after pair and optionally approve the extracted preference so future drafts match my voice.
- **US-5 (Inspection & Control):** As a user, I want to inspect, approve, edit, or delete stored memories so nothing sensitive or inaccurate is retained silently.

## 5. Functional Requirements

### A. Browser Automation
- **FR-1:** List open tabs and windows (`browser_get_tabs`).
- **FR-2:** Open new tabs (`browser_new_tab`) and windows (`browser_new_window`).
- **FR-3:** Navigate tabs to validated URLs (`browser_navigate`).
- **FR-4:** Extract structured page content (`browser_get_page`).
- **FR-5:** Click elements (`browser_click`) and type into inputs (`browser_type`) via CSS selectors.
- **FR-6:** Capture tab screenshots (`browser_screenshot`).

### B. Cross-Model Personal Memory
- **FR-7:** Retrieve general user profile (`get_user_profile`).
- **FR-8:** Retrieve approved memories filtered by category or keyword (`get_relevant_context`).
- **FR-9:** Retrieve before/after style examples (`get_style_examples`).
- **FR-10:** Save user-revised feedback and stage extracted preferences as `pending` (`save_user_feedback`).
- **FR-11:** Approve, reject, or edit memory entries (`update_memory`) with audit logging.

## 6. Non-Functional Requirements

- **NFR-1 (Local-first privacy):** All user memory and browser traffic stays on `127.0.0.1` and local SQLite by default.
- **NFR-2 (Transport abstraction):** Browser controller logic must not depend on WebSocket specifics so Chrome Native Messaging can replace it later.
- **NFR-3 (Strict validation):** All MCP tool inputs, outputs, and bridge wire messages are validated with Zod.
- **NFR-4 (Observability without leakage):** Structured logs on `stderr` must never log raw webpage HTML/text, form input values, or auth tokens.

## 7. MVP Scope (v0.1)

- Modular TypeScript monorepo (`apps/mcp-server`, `apps/extension`, `packages/shared`, `packages/browser-core`, `packages/memory-core`).
- Local MCP server over stdio (`@modelcontextprotocol/sdk`).
- Authenticated localhost WebSocket bridge (`127.0.0.1`) to Chrome MV3 extension.
- SQLite + Drizzle ORM schema and repository for `user_profile`, `memories`, `examples`, and `memory_events`.
- Minimal React popup (connection status) and sidepanel (memory inspection shell).

## 8. Explicit Exclusions (Not in v0.1)

- No cloud backend, remote sync, or user accounts.
- No vector database or semantic embedding search (structured SQLite queries only).
- No automatic background scraping of chat conversations.
- No Redis, Kubernetes, or external paid APIs.
- No claim of universal compatibility with web-only chat UIs that do not support local MCP.

## 9. Acceptance Criteria

- Monorepo builds and typechecks cleanly with `pnpm typecheck` and `pnpm build`.
- Unit tests pass with `pnpm test`.
- MCP server starts over stdio and exposes the 8 browser tool contracts and 5 memory tool contracts.
- Extension builds with Vite into a valid MV3 bundle in `apps/extension/dist`.
