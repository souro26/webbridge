# Weekend Implementation Plan — WebBridge v0.1

## Saturday: Foundation & Core Loop

### Task 1: Database Migration & Memory Integration Tests
- **Depends on:** Initial `memory-core` scaffold.
- **Work:** Generate initial Drizzle SQLite migration (`pnpm db:generate`), add migration runner on server startup, and write integration tests against `:memory:` or temp SQLite files for `SqliteMemoryRepository`.
- **Acceptance:** `get_user_profile`, `save_user_feedback`, `update_memory`, `get_relevant_context`, and `get_style_examples` pass integration tests.

### Task 2: Extension Tab & Navigation Handlers (`browser_get_tabs`, `browser_new_tab`, `browser_new_window`, `browser_navigate`)
- **Depends on:** Initial `apps/extension/src/background/index.ts` WebSocket bridge.
- **Work:** Implement `chrome.tabs` and `chrome.windows` handlers in the MV3 service worker with URL scheme validation (`http:`/`https:` only).
- **Acceptance:** Live MCP client (or integration test harness) can list tabs, open a tab, and navigate.

### Task 3: Page Extraction & Screenshot (`browser_get_page`, `browser_screenshot`)
- **Depends on:** Task 2.
- **Work:** Implement content script text extraction (bounded by `maxLength`) and `chrome.tabs.captureVisibleTab` for screenshots.
- **Acceptance:** `browser_get_page` returns structured text and `browser_screenshot` returns valid base64 PNG/JPEG.

## Sunday: DOM Interaction, Memory UI & Verification

### Task 4: DOM Interaction (`browser_click`, `browser_type`)
- **Depends on:** Task 3.
- **Work:** Implement selector lookup, click, and input typing in `apps/extension/src/content/index.ts` with explicit `ELEMENT_NOT_FOUND` errors and sensitive-field guards (`input[type="password"]`).
- **Acceptance:** Unit/E2E tests verify clicking and typing on a local test page.

### Task 5: Extension Sidepanel Memory UI
- **Depends on:** Task 1.
- **Work:** Expose local memory inspection/approval bridge or lightweight localhost HTTP/WebSocket control channel for the sidepanel so users can approve/reject `pending` memories and inspect `examples`.
- **Acceptance:** User can view pending memories and approve/reject them in the Chrome sidepanel.

### Task 6: Playwright E2E Smoke Suite
- **Depends on:** Tasks 2–4.
- **Work:** Launch Chromium with `--load-extension=apps/extension/dist`, connect to `mcp-server`, and run end-to-end tool calls against a local HTML fixture.
- **Acceptance:** `pnpm test:e2e` passes deterministically.

## Known Risks

1. **MV3 Service Worker Suspension:** Chrome terminates idle service workers after ~30s; WebSocket reconnection and `chrome.alarms` keepalive may be needed if long-running sessions drop.
2. **Dynamic/Shadow DOM Pages:** Simple `document.querySelector` may miss elements inside Shadow DOM or iframes; document as a known v0.1 limitation.
3. **Token Management UX:** Default dev token must be replaced with a generated token + easy copy/pair flow in the extension popup before sharing with users.
