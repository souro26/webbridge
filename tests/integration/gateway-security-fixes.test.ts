import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCsrfCookieHeader,
  createGatewayServer,
  InMemoryControlPlaneStore,
  issueSignedCsrfToken,
  loadGatewayConfig,
  normalizeOrigin,
  verifySignedCsrfToken,
} from '@webbridge/gateway';

function issueCustomJwt(params: {
  secret: string;
  iss: string;
  aud: string;
  sub: string;
  deviceId: string;
  scope?: string;
  expOffsetSec?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      jti: randomBytes(16).toString('hex'),
      iss: params.iss,
      sub: params.sub,
      aud: params.aud,
      client_id: 'wb_client_test',
      device_id: params.deviceId,
      ...(params.scope !== undefined ? { scope: params.scope } : {}),
      iat: nowSec,
      exp: nowSec + (params.expOffsetSec ?? 300),
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', params.secret)
    .update(`${header}.${payload}`, 'utf8')
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

async function createAlignedGateway(envOverrides: Record<string, string> = {}) {
  const secret = 'security-fix-test-secret-32-bytes-long!';
  const probe = createGatewayServer({
    config: loadGatewayConfig({
      NODE_ENV: 'test',
      WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
      WEBBRIDGE_GATEWAY_PORT: '0',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: secret,
      ...envOverrides,
    }),
    store: new InMemoryControlPlaneStore(),
  });
  const started = await probe.start();
  const gatewayUrl = `http://127.0.0.1:${started.port}`;
  await probe.stop();

  const gateway = createGatewayServer({
    config: loadGatewayConfig({
      NODE_ENV: 'test',
      WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
      WEBBRIDGE_GATEWAY_PORT: String(started.port),
      WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: secret,
      ...envOverrides,
    }),
    store: new InMemoryControlPlaneStore(),
  });
  await gateway.start();
  return { gateway, gatewayUrl, secret };
}

describe('Gateway security review regression tests', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('1. enforces OAuth scopes on /mcp (allows mcp:tools, rejects mcp:devices-only, missing/malformed, expired, and revoked)', async () => {
    const { gateway, gatewayUrl, secret } = await createAlignedGateway();
    cleanups.push(() => gateway.stop());

    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    await gateway.store.upsertPairedDevice({
      deviceId: 'dev-scope',
      userId: 'user-scope',
      publicKeyPem: publicKey,
      pairedAt: new Date().toISOString(),
      revokedAt: null,
    });

    // mcp:devices-only token -> 403 insufficient_scope on /mcp
    const devicesOnlyToken = issueCustomJwt({
      secret,
      iss: gatewayUrl,
      aud: `${gatewayUrl}/mcp`,
      sub: 'user-scope',
      deviceId: 'dev-scope',
      scope: 'mcp:devices',
    });
    const devicesRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devicesOnlyToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(devicesRes.status).toBe(403);
    expect(await devicesRes.json()).toMatchObject({ error: 'insufficient_scope' });
    expect(devicesRes.headers.get('www-authenticate')).toContain('error="insufficient_scope"');

    // Missing scope -> 401 invalid_token
    const missingScopeToken = issueCustomJwt({
      secret,
      iss: gatewayUrl,
      aud: `${gatewayUrl}/mcp`,
      sub: 'user-scope',
      deviceId: 'dev-scope',
    });
    const missingRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${missingScopeToken}` },
    });
    expect(missingRes.status).toBe(401);

    // Malformed / unknown scope -> 401 invalid_token
    const badScopeToken = issueCustomJwt({
      secret,
      iss: gatewayUrl,
      aud: `${gatewayUrl}/mcp`,
      sub: 'user-scope',
      deviceId: 'dev-scope',
      scope: 'mcp:tools admin:all',
    });
    const badScopeRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${badScopeToken}` },
    });
    expect(badScopeRes.status).toBe(401);

    // Expired token -> 401 invalid_token
    const expiredToken = issueCustomJwt({
      secret,
      iss: gatewayUrl,
      aud: `${gatewayUrl}/mcp`,
      sub: 'user-scope',
      deviceId: 'dev-scope',
      scope: 'mcp:tools',
      expOffsetSec: -60,
    });
    const expiredRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    expect(expiredRes.status).toBe(401);

    // Valid mcp:tools token passes auth & scope gate (reaches session router -> 503 offline companion)
    const toolsToken = issueCustomJwt({
      secret,
      iss: gatewayUrl,
      aud: `${gatewayUrl}/mcp`,
      sub: 'user-scope',
      deviceId: 'dev-scope',
      scope: 'mcp:tools',
    });
    const toolsRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${toolsToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'scope-test', version: '1.0' },
        },
      }),
    });
    expect(toolsRes.status).toBe(503);

    // Revoked token -> 401 invalid_token
    await gateway.oauthService.revokeToken({ token: toolsToken });
    const revokedRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${toolsToken}` },
    });
    expect(revokedRes.status).toBe(401);
  });

  it('2. protects device pairing approval against CSRF, cross-origin attacks, expired tokens, and replay', async () => {
    const { gateway, gatewayUrl, secret } = await createAlignedGateway();
    cleanups.push(() => gateway.stop());

    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const startRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-csrf', publicKeyPem: publicKey }),
    });
    const { pairingCode } = (await startRes.json()) as { pairingCode: string };

    // Unauthenticated GET /pair -> 401
    const unauthPairGet = await fetch(`${gatewayUrl}/pair?code=${encodeURIComponent(pairingCode)}`);
    expect(unauthPairGet.status).toBe(401);

    // Authenticated GET /pair -> issues user-bound CSRF token & cookie
    const pairGet = await fetch(`${gatewayUrl}/pair?code=${encodeURIComponent(pairingCode)}`, {
      headers: { 'x-webbridge-dev-user': 'user-csrf' },
    });
    expect(pairGet.status).toBe(200);
    const html = await pairGet.text();
    const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!;
    const cookie = (pairGet.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Missing both Origin and Referer -> 403
    const missingOriginReferer = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: csrfToken }),
    });
    expect(missingOriginReferer.status).toBe(403);

    // Missing CSRF token -> 403
    const missingCsrf = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Origin: gatewayUrl,
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode }),
    });
    expect(missingCsrf.status).toBe(403);

    // Incorrect CSRF token -> 403
    const wrongCsrf = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Origin: gatewayUrl,
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: 'wrong-token' }),
    });
    expect(wrongCsrf.status).toBe(403);

    // Expired CSRF token -> 403
    const expiredCsrf = issueSignedCsrfToken({
      secret,
      userId: 'user-csrf',
      ttlMs: -1000,
    });
    expect(
      verifySignedCsrfToken({
        formToken: expiredCsrf,
        cookieToken: expiredCsrf,
        secret,
        userId: 'user-csrf',
      }),
    ).toBe(false);
    const expiredCsrfRes = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Origin: gatewayUrl,
        Cookie: `wb_pairing_csrf=${encodeURIComponent(expiredCsrf)}`,
      },
      body: JSON.stringify({ pairingCode, csrf_token: expiredCsrf }),
    });
    expect(expiredCsrfRes.status).toBe(403);

    // Cross-origin approval attempt -> 403
    const crossOrigin = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Origin: 'https://evil.example.com',
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: csrfToken }),
    });
    expect(crossOrigin.status).toBe(403);

    const crossSite = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        'Sec-Fetch-Site': 'cross-site',
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: csrfToken }),
    });
    expect(crossSite.status).toBe(403);

    // CSRF token bound to user-csrf cannot be used by user-other
    const wrongUser = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-other',
        Origin: gatewayUrl,
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: csrfToken }),
    });
    expect(wrongUser.status).toBe(403);

    // Valid authenticated approval succeeds (with same-origin Referer) and binds owner
    const okRes = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Referer: `${gatewayUrl}/pair`,
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: csrfToken }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { device: { userId: string } };
    expect(okJson.device.userId).toBe('user-csrf');

    // Reuse of already-consumed pairing code is rejected
    const replayRes = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webbridge-dev-user': 'user-csrf',
        Origin: gatewayUrl,
        Cookie: cookie,
      },
      body: JSON.stringify({ pairingCode, csrf_token: csrfToken }),
    });
    expect(replayRes.status).toBe(401);

    // Production cookies include Secure, HttpOnly, SameSite, and Path
    const prodCookie = buildCsrfCookieHeader({
      name: 'wb_pairing_csrf',
      value: 'abc',
      path: '/api/pairing/approve',
      isSecure: true,
    });
    expect(prodCookie).toContain('Secure');
    expect(prodCookie).toContain('HttpOnly');
    expect(prodCookie).toContain('SameSite=Lax');
    expect(prodCookie).toContain('Path=/api/pairing/approve');
  });

  it('3. hardens MCP Origin validation (production requirement, exact normalized match, rejects wildcards/malformed/cross-site, allows non-browser bearer clients)', async () => {
    // Wildcard & malformed origins rejected at config load
    expect(() => normalizeOrigin('*')).toThrow(/CONFIGURATION_ERROR/);
    expect(() => normalizeOrigin('https://*.claude.ai')).toThrow(/CONFIGURATION_ERROR/);
    expect(() => normalizeOrigin('https://claude.ai/path')).toThrow(/CONFIGURATION_ERROR/);
    expect(() => normalizeOrigin('not-a-url')).toThrow(/CONFIGURATION_ERROR/);

    // Production requires explicit WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS
    expect(() =>
      loadGatewayConfig({
        NODE_ENV: 'production',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
        WEBBRIDGE_GATEWAY_PUBLIC_URL: 'https://gateway.example.com',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-key-32-bytes-long!!!!',
      }),
    ).toThrow(/WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS/);

    const { gateway, gatewayUrl, secret } = await createAlignedGateway({
      WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai/,https://chatgpt.com',
    });
    cleanups.push(() => gateway.stop());

    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    await gateway.store.upsertPairedDevice({
      deviceId: 'dev-orig',
      userId: 'user-orig',
      publicKeyPem: publicKey,
      pairedAt: new Date().toISOString(),
      revokedAt: null,
    });
    const token = issueCustomJwt({
      secret,
      iss: gatewayUrl,
      aud: `${gatewayUrl}/mcp`,
      sub: 'user-orig',
      deviceId: 'dev-orig',
      scope: 'mcp:tools',
    });

    // Trusted origin -> passes origin gate (reaches session router -> 503 offline companion)
    const trustedRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Origin: 'https://claude.ai',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'origin-test', version: '1.0' },
        },
      }),
    });
    expect(trustedRes.status).toBe(503);

    // Untrusted / substring-spoofed / opaque / malformed origins -> 403
    for (const badOrigin of [
      'https://evil.com',
      'https://claude.ai.evil.com',
      'null',
      'not-a-valid-origin',
    ]) {
      const res = await fetch(`${gatewayUrl}/mcp`, {
        method: 'POST',
        headers: {
          Origin: badOrigin,
          Authorization: `Bearer ${token}`,
        },
      });
      expect(res.status).toBe(403);
    }

    // Cross-site browser request without Origin -> 403
    const crossSiteNoOrigin = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        Authorization: `Bearer ${token}`,
      },
    });
    expect(crossSiteNoOrigin.status).toBe(403);

    // Non-browser MCP client without Origin -> allowed through to Bearer auth (503 offline companion)
    const nonBrowserRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'cli-client', version: '1.0' },
        },
      }),
    });
    expect(nonBrowserRes.status).toBe(503);
    expect(nonBrowserRes.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('4. supports restrictive CORS and OPTIONS preflight on /mcp for configured Inspector origins without wildcards or credentials', async () => {
    const inspectorOrigin = 'http://localhost:6274';
    const { gateway, gatewayUrl } = await createAlignedGateway({
      WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: `${inspectorOrigin},https://claude.ai`,
    });
    cleanups.push(() => gateway.stop());

    // 1. Valid OPTIONS preflight for configured Inspector origin
    const preflightOk = await fetch(`${gatewayUrl}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: inspectorOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id',
      },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get('access-control-allow-origin')).toBe(inspectorOrigin);
    expect(preflightOk.headers.get('access-control-allow-origin')).not.toBe('*');
    expect(preflightOk.headers.get('vary')).toContain('Origin');
    expect(preflightOk.headers.get('access-control-allow-methods')).toBe('GET, POST, DELETE, OPTIONS');
    const allowHeaders = preflightOk.headers.get('access-control-allow-headers') ?? '';
    expect(allowHeaders).toContain('Authorization');
    expect(allowHeaders).toContain('Content-Type');
    expect(allowHeaders).toContain('Accept');
    expect(allowHeaders).toContain('Mcp-Session-Id');
    expect(allowHeaders).toContain('MCP-Protocol-Version');
    const exposeHeaders = preflightOk.headers.get('access-control-expose-headers') ?? '';
    expect(exposeHeaders).toContain('Mcp-Session-Id');
    expect(exposeHeaders).toContain('MCP-Protocol-Version');
    expect(preflightOk.headers.get('access-control-allow-credentials')).toBeNull();

    // 2. Rejected OPTIONS preflight for untrusted origin
    const preflightBad = await fetch(`${gatewayUrl}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(preflightBad.status).toBe(403);
    expect(preflightBad.headers.get('access-control-allow-origin')).toBeNull();

    // 3. Disallowed preflight method -> 405
    const preflightBadMethod = await fetch(`${gatewayUrl}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: inspectorOrigin,
        'Access-Control-Request-Method': 'PUT',
      },
    });
    expect(preflightBadMethod.status).toBe(405);

    // 4. Actual POST /mcp from allowed Inspector origin includes restrictive CORS headers even on 401
    const unauthCors = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        Origin: inspectorOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauthCors.status).toBe(401);
    expect(unauthCors.headers.get('access-control-allow-origin')).toBe(inspectorOrigin);
    expect(unauthCors.headers.get('access-control-allow-origin')).not.toBe('*');
    expect(unauthCors.headers.get('access-control-allow-credentials')).toBeNull();
    expect(unauthCors.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
    expect(unauthCors.headers.get('access-control-expose-headers')).toContain('MCP-Protocol-Version');
  });

  it('enforces configurable rate limits on OAuth registration, authorization, token, and pairing while keeping refresh reliable', async () => {
    const config = loadGatewayConfig({
      WEBBRIDGE_GATEWAY_PORT: '0',
      WEBBRIDGE_GATEWAY_DB_PATH: ':memory:',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'test-rate-limit-secret-32-chars!!',
      WEBBRIDGE_GATEWAY_OAUTH_REGISTER_RATE_LIMIT_MAX: '2',
      WEBBRIDGE_GATEWAY_OAUTH_AUTHORIZE_RATE_LIMIT_MAX: '2',
      WEBBRIDGE_GATEWAY_OAUTH_TOKEN_RATE_LIMIT_MAX: '2',
      WEBBRIDGE_GATEWAY_PAIRING_RATE_LIMIT_MAX: '2',
      WEBBRIDGE_GATEWAY_RATE_LIMIT_WINDOW_MS: '60000',
    });

    const gateway = createGatewayServer({ config });
    cleanups.push(() => gateway.stop());
    const info = await gateway.start();
    const gatewayUrl = info.url;

    // 1. OAuth registration rate limit (max 2)
    for (let i = 0; i < 2; i++) {
      const reg = await fetch(`${gatewayUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: `Client ${i}`,
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        }),
      });
      expect(reg.status).toBe(201);
    }
    const regLimited = await fetch(`${gatewayUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Client 3',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      }),
    });
    expect(regLimited.status).toBe(429);
    expect(regLimited.headers.get('retry-after')).toBeTruthy();

    // 2. Pairing start rate limit (max 2)
    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    for (let i = 0; i < 2; i++) {
      const p = await fetch(`${gatewayUrl}/api/pairing/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: `dev-rl-${i}`, publicKeyPem: publicKey }),
      });
      expect(p.status).toBe(201);
    }
    const pairingLimited = await fetch(`${gatewayUrl}/api/pairing/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-rl-3', publicKeyPem: publicKey }),
    });
    expect(pairingLimited.status).toBe(429);

    // 3. OAuth authorize rate limit (max 2)
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
    const regClient = await gateway.oauthService.registerClient({
      client_name: 'RL Client',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    });
    const clientId = regClient.client_id as string;
    const authUrl = `${gatewayUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=s1`;
    expect((await fetch(authUrl)).status).toBe(200);
    expect((await fetch(authUrl)).status).toBe(200);
    expect((await fetch(authUrl)).status).toBe(429);

    // 4. OAuth token exchange rate limit (max 2), while refresh_token remains allowed
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${gatewayUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: 'invalid-code',
          client_id: clientId,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_verifier: verifier,
        }),
      });
      expect(res.status).toBe(400);
    }
    const tokenLimited = await fetch(`${gatewayUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: 'invalid-code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: verifier,
      }),
    });
    expect(tokenLimited.status).toBe(429);

    // Refresh grant is not blocked by authorization_code burst
    const refreshNotBlocked = await fetch(`${gatewayUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: 'nonexistent-refresh',
        client_id: clientId,
      }),
    });
    expect(refreshNotBlocked.status).toBe(400);
  });
});
