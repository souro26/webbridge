# API & Protocol Specification — WebBridge v0.1

## 1. Browser Bridge Wire Protocol

Transport: Authenticated WebSocket over `ws://127.0.0.1:<port>` (abstracted behind `BrowserTransport` in `packages/browser-core`).

### Authentication Handshake
Client (Extension) → Server (MCP):
```json
{
  "type": "auth_hello",
  "requestId": "11111111-1111-4111-8111-111111111111",
  "token": "<shared-local-token>",
  "clientVersion": "0.1.0",
  "timestamp": "2026-12-12T14:00:00.000Z"
}
```
Server → Client:
```json
{
  "type": "auth_ack",
  "requestId": "11111111-1111-4111-8111-111111111111",
  "authenticated": true,
  "timestamp": "2026-12-12T14:00:00.050Z"
}
```

### Request & Response Envelope
Server → Client:
```json
{
  "type": "request",
  "requestId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "correlationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "action": "browser_get_tabs",
  "payload": {},
  "timestamp": "2026-12-12T14:00:01.000Z"
}
```
Client → Server (Success):
```json
{
  "type": "response",
  "requestId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "correlationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "ok": true,
  "payload": { "tabs": [] },
  "timestamp": "2026-12-12T14:00:01.020Z"
}
```
Client → Server (Error):
```json
{
  "type": "response",
  "requestId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "correlationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "ok": false,
  "error": {
    "code": "NOT_IMPLEMENTED",
    "message": "Action browser_get_tabs is not yet implemented in the extension",
    "correlationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  },
  "timestamp": "2026-12-12T14:00:01.020Z"
}
```

## 2. MCP Tool Contracts

All tool schemas are defined with Zod in `packages/shared/src/schemas/`.

### Browser Tools (`apps/mcp-server/src/tools/browserTools.ts`)

| Tool | Input Fields | Output Fields |
| --- | --- | --- |
| `browser_get_tabs` | `windowId?: number` | `{ tabs: TabInfo[] }` |
| `browser_new_tab` | `url?: string, windowId?: number, active?: boolean` | `{ tab: TabInfo }` |
| `browser_new_window` | `url?: string, focused?: boolean` | `{ window: WindowInfo, tab?: TabInfo }` |
| `browser_navigate` | `tabId?: number, url: string` | `{ tabId, url, title }` |
| `browser_get_page` | `tabId?: number, includeHtml?: boolean, maxLength?: number` | `{ tabId, url, title, text, html?, extractedAt }` |
| `browser_click` | `tabId?: number, selector: string` | `{ tabId, selector, clicked }` |
| `browser_type` | `tabId?: number, selector: string, text: string, clearFirst?: boolean` | `{ tabId, selector, typed, characterCount }` |
| `browser_screenshot` | `tabId?: number, format?: 'png' \| 'jpeg'` | `{ tabId, mimeType, dataBase64, capturedAt }` |

### Memory Tools (`apps/mcp-server/src/tools/memoryTools.ts`)

| Tool | Input Fields | Output Fields |
| --- | --- | --- |
| `get_user_profile` | `{}` | `{ profile: UserProfile \| null }` |
| `get_relevant_context` | `categories?: MemoryCategory[], query?: string, approvedOnly?: boolean, limit?: number` | `{ memories: MemoryEntry[] }` |
| `get_style_examples` | `taskCategory?: string, limit?: number` | `{ examples: StyleExample[] }` |
| `save_user_feedback` | `taskCategory, originalContent, revisedContent, extractedPreference?` | `{ example: StyleExample, pendingMemory?: MemoryEntry }` |
| `update_memory` | `id, content?, category?, approvalStatus?` | `{ memory: MemoryEntry }` |

## 3. Error Handling

All tool failures return `isError: true` with a JSON-serialized `StructuredError`:
- `VALIDATION_ERROR`: Input or output failed Zod validation.
- `AUTH_FAILED`: WebSocket handshake token mismatch.
- `TRANSPORT_DISCONNECTED`: Extension is not connected.
- `TIMEOUT`: Extension did not respond within `requestTimeoutMs`.
- `NOT_FOUND`: Requested memory or resource does not exist.
- `NOT_IMPLEMENTED`: Endpoint/action is scaffolded but not yet implemented.
- `INTERNAL_ERROR`: Unexpected server failure.
