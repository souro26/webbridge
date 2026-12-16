# WebBridge Production Deployment & Release Guide

This guide covers everything needed to take WebBridge from a local developer setup to a public production release.

---

## 1. Deploy the Remote MCP Gateway (`apps/gateway`)

WebBridge includes a production `apps/gateway/Dockerfile` and `fly.toml` configured with a persistent SQLite volume (`/data/gateway.sqlite`), TLS enforcement, and `/health` checks.

### Option A: Deploy to Fly.io (recommended single-instance starter)

```bash
# 1. Install Fly CLI and log in
fly auth login

# 2. Create the app and persistent volume for control-plane SQLite metadata
fly launch --no-deploy --copy-config
fly volumes create webbridge_gateway_data --size 1 --region iad

# 3. Set required production secrets (never commit these!)
fly secrets set \
  WEBBRIDGE_GATEWAY_PUBLIC_URL="https://YOUR-APP.fly.dev" \
  WEBBRIDGE_GATEWAY_TOKEN_SECRET="$(openssl rand -hex 32)" \
  WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS="https://claude.ai,https://claude.com,https://chatgpt.com" \
  WEBBRIDGE_OIDC_ISSUER="https://YOUR-TENANT.us.auth0.com/" \
  WEBBRIDGE_OIDC_CLIENT_ID="YOUR_AUTH0_CLIENT_ID" \
  WEBBRIDGE_OIDC_CLIENT_SECRET="YOUR_AUTH0_CLIENT_SECRET"

# 4. Deploy and verify health
fly deploy
curl https://YOUR-APP.fly.dev/health
```

Expected `/health` output:
- `"status": "ok"`
- `"authAdapter": "oidc"`
- `"productionSafeAuth": true`

### Option B: Any Docker host (Render, Railway, Cloud Run / VM)

Build from the repository root:

```bash
docker build -f apps/gateway/Dockerfile -t webbridge-gateway .
```

Mount a persistent volume at `/data` and provide the same `WEBBRIDGE_*` environment variables above.

---

## 2. Configure Auth0 for Production

In your Auth0 Dashboard → **Applications → Regular Web Application**:

1. **Allowed Callback URLs:** `https://YOUR-GATEWAY-DOMAIN/auth/callback`
2. **Allowed Web Origins:** `https://YOUR-GATEWAY-DOMAIN`
3. **Allowed Logout URLs:** `https://YOUR-GATEWAY-DOMAIN`

---

## 3. Package & Submit the Chrome Extension (`apps/extension`)

Build a Chrome Web Store-ready archive:

```bash
pnpm package:extension
```

This creates `dist-packages/webbridge-extension.zip` from `apps/extension/dist`.

In the **Chrome Web Store Developer Dashboard**:

1. Upload `dist-packages/webbridge-extension.zip`.
2. Link `docs/PRIVACY_POLICY.md` (hosted on your repo or website) as the Privacy Policy.
3. Use the permission justifications documented in `docs/PRIVACY_POLICY.md`.

---

## 4. Optional: Publish Local Companion / Desktop MCP CLI (`apps/mcp-server`)

Desktop and coding-agent users (Claude Desktop, Cursor, local `stdio` MCP) can use the same Chrome Extension + local Companion CLI:

```bash
# Build and publish (or pack locally to test)
pnpm build
pnpm --filter @webbridge/mcp-server pack
```

Or publish to npm (adjust `private` / package scope to your npm org before publishing):

- `webbridge --setup` prints the `stdio` MCP config snippet.
- `webbridge --pair --gateway https://YOUR-GATEWAY-DOMAIN` pairs the local Companion.
- `webbridge --daemon` runs the local WebSocket + outbound WSS tunnel.
- `webbridge --doctor --gateway https://YOUR-GATEWAY-DOMAIN` verifies local build, DB, pairing, and Gateway health.
