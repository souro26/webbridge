# WebBridge Privacy Policy

**Last Updated:** 2026-12-16

WebBridge is a local-first browser bridge and personal Style Memory tool. This policy explains what data stays on your device, what passes through the Gateway, and why each Chrome permission is required.

---

## 1. Data Stored Locally on Your Device

- **Browser Extension-Direct Mode:** Your non-extractable Ed25519 device private key (`webbridge-device-identity-v1`) and your Style Memory entries, writing examples, and profile (`webbridge-memory-v1`) are stored locally in Chrome's IndexedDB on your machine.
- **Local Companion Mode:** Your Style Memory database (`webbridge.sqlite`), local bridge token, and Ed25519 device credentials are stored locally on your machine.
- **Site Permissions:** Your per-origin allow/block rules are stored locally in `chrome.storage.local`. By default, WebBridge blocks unconfigured websites.

WebBridge does **not** run third-party analytics, ad trackers, or telemetry that collects webpage contents, screenshots, or Style Memories.

---

## 2. Data Processed by the Remote MCP Gateway

When you pair WebBridge with a Remote MCP Gateway (`apps/gateway`):

- **Persisted control-plane metadata:** The Gateway stores only the minimum metadata needed for authentication and routing: your OIDC subject/user ID, paired device IDs, device public keys, revocation timestamps, and OAuth client/token metadata.
- **Never persisted by the Gateway:** Webpage text, HTML, screenshots, retrieved Style Memories, style examples, user profiles, or MCP tool request/response bodies are **never** written to the Gateway database.
- **Transient transit to your chosen AI client:** When you invoke a WebBridge tool from an authorized AI client (such as Claude.ai or ChatGPT Web), the requested page excerpt, screenshot, or retrieved Style Memory passes transiently through the encrypted WSS tunnel and HTTPS MCP response to that AI provider. Your chosen AI provider's own privacy and retention policies apply once the tool output reaches their service.

---

## 3. Chrome Extension Permission Justifications

- **`tabs` / `activeTab`:** Required to list open tabs, open/navigate tabs, and inspect or screenshot a permitted tab when you invoke a browser tool.
- **`storage`:** Required to store your per-site allow/block rules, remote Gateway pairing metadata, and local bridge configuration.
- **`alarms`:** Required to keep the Manifest V3 WebSocket connection alive and reconnect cleanly after browser wake/idle.
- **`sidePanel`:** Required to display the WebBridge Style Memory manager and live bridge diagnostics inside Chrome's side panel.
- **Content script / Host permissions:** Restricted at runtime by WebBridge's per-origin allowlist (`SitePermissionManager`). Sensitive fields (passwords, OTPs, payment inputs) are blocked from automated reading/typing and excluded from passive edit-capture.

---

## 4. Data Deletion & Revocation

- **Delete Style Memories:** Delete individual memories, examples, or your profile anytime in the WebBridge side panel or via MCP tools.
- **Revoke a Device:** Revoke any paired browser/Companion device from `/pair` or `/api/devices/:deviceId/revoke`, immediately terminating its Gateway tunnel and invalidating its OAuth tokens.
- **Uninstall:** Removing the extension clears its Chrome IndexedDB and `chrome.storage.local` data.
