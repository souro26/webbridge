# ADR-007: v0.2 Device Pairing, OAuth 2.1, and Out-of-Band Confirmation

## Status
Proposed (v0.2)

## Context
WebBridge v0.1 uses a single local shared token (`~/.webbridge/bridge-token`), string equality in `auth_hello`, and an in-band `confirmed: true` boolean on `browser_click`. Exposing remote MCP access introduces multi-device identity, public internet threats, and remote prompt-injection risks.

## Decision
1. Use **OAuth 2.1 with PKCE** at the HTTPS MCP Gateway for cloud AI clients, bound to `userId` and `mcp-session-id`.
2. Pair each Local Companion using a **Device-Code flow + local Ed25519 keypair** (stored in OS credential storage), enabling per-device token rotation and instant revocation.
3. Harden `LocalhostWebSocketTransport` with `crypto.timingSafeEqual`, a 5-second auth timeout, and post-auth socket replacement only.
4. Require **out-of-band human confirmation** in the Chrome extension UI for sensitive `browser_click` actions instead of trusting `confirmed: true` from the model.

## Consequences
- **Positive:** Strong isolation between users/devices, instant revocation, and defense-in-depth against prompt-injected destructive actions.
- **Negative / Trade-off:** Increases initial pairing UX steps for remote users (unaffected for local-only `stdio` users).
