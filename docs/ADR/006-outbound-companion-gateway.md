# ADR-006: Outbound Companion Tunnel & Stateless HTTPS MCP Gateway

## Status
Proposed (v0.2)

## Context
Cloud-hosted AI clients require a public `https://` MCP endpoint, but user machines sit behind NAT/firewalls and `127.0.0.1:37412` + `webbridge.sqlite` must never be exposed to the internet or owned by multiple competing processes.

## Decision
1. Evolve `apps/mcp-server` into a single-owner **Local WebBridge Companion** that exclusively owns `LocalhostWebSocketTransport` (`127.0.0.1:37412`) and `webbridge.sqlite`, exposing local IPC for `stdio` shims and opening an **outbound** authenticated `wss://` tunnel to the gateway.
2. Introduce a separate **HTTPS MCP Gateway** that terminates public TLS 1.3 + `StreamableHTTPServerTransport` and forwards discrete MCP JSON-RPC envelopes over the companion's outbound tunnel. The Gateway persists only control-plane pairing/revocation metadata (`userId`, `deviceId`, public keys) and keeps tunnel/session routing ephemeral, storing **zero** user memories or webpage content.

## Consequences
- **Positive:** Zero inbound ports on the user's machine; user data stays local in SQLite; no split-brain ownership of SQLite or the Chrome extension socket.
- **Negative / Trade-off:** Adds an extra network hop for remote clients and requires a hosted gateway service for remote access (local `stdio` clients continue working offline with zero gateway).
