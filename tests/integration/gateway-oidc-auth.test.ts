import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createGatewayServer,
  loadGatewayConfig,
  OidcIdentityProvider,
  SqliteControlPlaneStore,
} from '@webbridge/gateway';

function signJwtRs256(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  kid: string,
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }), 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${header}.${body}`;
  const sig = sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKeyPem).toString('base64url');
  return `${signingInput}.${sig}`;
}

function makeMockOidcFetch(opts: {
  issuer: string;
  clientId: string;
  keyPair1: { publicJwk: Record<string, unknown>; privateKey: string; kid: string };
  keyPair2?: { publicJwk: Record<string, unknown>; privateKey: string; kid: string };
}) {
  let activeKey = opts.keyPair1;
  let outageMode: 'none' | 'discovery' | 'jwks' | 'token' = 'none';
  let overrideClaims: Record<string, unknown> = {};
  let deletedClaims: string[] = [];
  let overrideAlg: 'RS256' | 'HS256' | 'none' = 'RS256';
  let overrideRawIdToken: string | null = null;
  let overrideSub = 'auth0|user-alice';
  let capturedNonce = '';
  let capturedCodeChallenge = '';

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url === `${opts.issuer}/.well-known/openid-configuration`) {
      if (outageMode === 'discovery') {
        throw new Error('ECONNREFUSED');
      }
      return new Response(
        JSON.stringify({
          issuer: opts.issuer,
          authorization_endpoint: `${opts.issuer}/authorize`,
          token_endpoint: `${opts.issuer}/oauth/token`,
          jwks_uri: `${opts.issuer}/.well-known/jwks.json`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url === `${opts.issuer}/.well-known/jwks.json`) {
      if (outageMode === 'jwks') {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          keys: [{ ...activeKey.publicJwk, kid: activeKey.kid, use: 'sig', alg: 'RS256' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url === `${opts.issuer}/oauth/token`) {
      if (outageMode === 'token') {
        throw new Error('ETIMEDOUT');
      }
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(bodyStr);
      const verifier = params.get('code_verifier') ?? '';
      const computedChallenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
      if (capturedCodeChallenge && computedChallenge !== capturedCodeChallenge) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = {
        iss: opts.issuer,
        sub: overrideSub,
        aud: opts.clientId,
        iat: nowSec,
        exp: nowSec + 300,
        nonce: capturedNonce,
        ...overrideClaims,
      };
      for (const k of deletedClaims) {
        delete claims[k];
      }
      const idToken =
        overrideRawIdToken !== null
          ? overrideRawIdToken
          : overrideAlg === 'none' || overrideAlg === 'HS256'
            ? `${Buffer.from(JSON.stringify({ alg: overrideAlg, typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fake-sig`
            : signJwtRs256(claims, activeKey.privateKey, activeKey.kid);

      return new Response(
        JSON.stringify({
          access_token: 'idp-access-token',
          id_token: idToken,
          token_type: 'Bearer',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected fetch URL in mock OIDC: ${url}`);
  };

  return {
    fetchFn,
    setKey(kp: { publicJwk: Record<string, unknown>; privateKey: string; kid: string }) {
      activeKey = kp;
    },
    setOutage(mode: 'none' | 'discovery' | 'jwks' | 'token') {
      outageMode = mode;
    },
    setClaims(claims: Record<string, unknown>, del: string[] = []) {
      overrideClaims = claims;
      deletedClaims = del;
    },
    setAlg(alg: 'RS256' | 'HS256' | 'none') {
      overrideAlg = alg;
    },
    setRawIdToken(raw: string | null) {
      overrideRawIdToken = raw;
    },
    setSub(sub: string) {
      overrideSub = sub;
    },
    captureAuthUrl(authUrlStr: string) {
      const u = new URL(authUrlStr);
      capturedNonce = u.searchParams.get('nonce') ?? '';
      capturedCodeChallenge = u.searchParams.get('code_challenge') ?? '';
      return u.searchParams.get('state') ?? '';
    },
  };
}

describe('Gateway Production OIDC IdentityProvider', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('fails closed on production startup without valid OIDC configuration', () => {
    expect(() =>
      loadGatewayConfig({
        NODE_ENV: 'production',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
        WEBBRIDGE_GATEWAY_PUBLIC_URL: 'https://gateway.example.com',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-at-least-32-chars-long',
        WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai',
      }),
    ).toThrow(/WEBBRIDGE_OIDC_ISSUER/);

    expect(() =>
      loadGatewayConfig({
        NODE_ENV: 'production',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
        WEBBRIDGE_GATEWAY_PUBLIC_URL: 'https://gateway.example.com',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-at-least-32-chars-long',
        WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai',
        WEBBRIDGE_OIDC_ISSUER: 'http://insecure-idp.example.com',
        WEBBRIDGE_OIDC_CLIENT_ID: 'cid',
        WEBBRIDGE_OIDC_CLIENT_SECRET: 'csec',
      }),
    ).toThrow(/must use https:\/\//);

    const validProd = loadGatewayConfig({
      NODE_ENV: 'production',
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
      WEBBRIDGE_GATEWAY_PUBLIC_URL: 'https://gateway.example.com',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-at-least-32-chars-long',
      WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai',
      WEBBRIDGE_OIDC_ISSUER: 'https://tenant.us.auth0.com/',
      WEBBRIDGE_OIDC_CLIENT_ID: 'auth0-client-id',
      WEBBRIDGE_OIDC_CLIENT_SECRET: 'auth0-client-secret',
    });
    expect(validProd.oidc?.issuerUrl).toBe('https://tenant.us.auth0.com');
  });

  it('completes OIDC login -> WebBridge OAuth + PKCE -> refresh rotation, logout revocation, and cross-user isolation', async () => {
    const k1 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyPair1 = {
      kid: 'kid-1',
      privateKey: k1.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      publicJwk: k1.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
    };
    const issuer = 'https://tenant.us.auth0.com';
    const clientId = 'wb-oidc-client';
    const mockIdp = makeMockOidcFetch({ issuer, clientId, keyPair1 });

    const freePort = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address() as net.AddressInfo;
        s.close(() => resolve(addr.port));
      });
    });

    const store = new SqliteControlPlaneStore(':memory:');
    const config = loadGatewayConfig({
      WEBBRIDGE_GATEWAY_PORT: String(freePort),
      WEBBRIDGE_GATEWAY_PUBLIC_URL: `http://127.0.0.1:${freePort}`,
      WEBBRIDGE_GATEWAY_DB_PATH: ':memory:',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'test-oidc-gateway-secret-32-chars!',
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
    });
    const oidcProvider = new OidcIdentityProvider({
      issuerUrl: issuer,
      clientId,
      clientSecret: 'wb-oidc-secret',
      callbackUrl: `${config.publicBaseUrl}/auth/callback`,
      isProduction: false,
      store,
      fetchFn: mockIdp.fetchFn,
    });

    const gateway = createGatewayServer({
      config,
      store,
      identityProvider: oidcProvider,
    });
    cleanups.push(() => gateway.stop());
    const info = await gateway.start();
    const gatewayUrl = info.url;

    // 1. Register MCP client (Claude.ai style)
    const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Web',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      }),
    });
    const mcpClient = (await regRes.json()) as { client_id: string };

    // 2. Initiate MCP OAuth authorize -> redirects to /auth/login -> redirects to IdP
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
    const authorizePath = `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(mcpClient.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=mcp-state-1&scope=${encodeURIComponent('mcp:tools offline_access')}`;

    const authzRedirect = await fetch(`${gatewayUrl}${authorizePath}`, { redirect: 'manual' });
    expect(authzRedirect.status).toBe(302);
    const loginLocation = authzRedirect.headers.get('location')!;
    expect(loginLocation).toContain('/auth/login?return_to=');

    const loginRes = await fetch(`${gatewayUrl}${loginLocation}`, { redirect: 'manual' });
    expect(loginRes.status).toBe(302);
    const txCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const idpUrl = loginRes.headers.get('location')!;
    const oidcState = mockIdp.captureAuthUrl(idpUrl);

    // 3. Callback from IdP -> establishes wb_session and redirects back to /oauth/authorize
    const callbackRes = await fetch(
      `${gatewayUrl}/auth/callback?code=idp-code-1&state=${encodeURIComponent(oidcState)}`,
      { headers: { Cookie: txCookie }, redirect: 'manual' },
    );
    expect(callbackRes.status).toBe(302);
    const sessionCookies = callbackRes.headers.getSetCookie();
    const sessionCookie = sessionCookies.find((c) => c.startsWith('wb_session='))!.split(';')[0]!;
    expect(sessionCookie).toContain('wb_session=');

    // 4. Pair a device as Alice using her OIDC session
    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const pairStart = await fetch(`${gatewayUrl}/api/pairing/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-alice', publicKeyPem: publicKey }),
    });
    const { pairingCode } = (await pairStart.json()) as { pairingCode: string };

    const pairPage = await fetch(`${gatewayUrl}/pair?code=${encodeURIComponent(pairingCode)}`, {
      headers: { Cookie: sessionCookie },
    });
    expect(pairPage.status).toBe(200);
    const pairHtml = await pairPage.text();
    const pairCsrf = /name="csrf_token"\s+value="([^"]+)"/.exec(pairHtml)![1]!;
    const pairCsrfCookie = (pairPage.headers.get('set-cookie') ?? '').split(';')[0]!;

    const pairApprove = await fetch(`${gatewayUrl}/api/pairing/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: gatewayUrl,
        Cookie: `${sessionCookie}; ${pairCsrfCookie}`,
      },
      body: JSON.stringify({ pairingCode, csrf_token: pairCsrf }),
    });
    expect(pairApprove.status).toBe(200);

    // 5. Consent UI now renders Alice's paired device -> approve -> exchange code & rotate refresh token
    const consentGet = await fetch(`${gatewayUrl}${authorizePath}`, {
      headers: { Cookie: sessionCookie },
    });
    expect(consentGet.status).toBe(200);
    const consentHtml = await consentGet.text();
    expect(consentHtml).toContain('dev-alice');
    const oauthCsrf = /name="csrf_token"\s+value="([^"]+)"/.exec(consentHtml)![1]!;
    const oauthCsrfCookie = (consentGet.headers.get('set-cookie') ?? '').split(';')[0]!;

    const consentPost = await fetch(`${gatewayUrl}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `${sessionCookie}; ${oauthCsrfCookie}`,
      },
      body: new URLSearchParams({
        csrf_token: oauthCsrf,
        response_type: 'code',
        client_id: mcpClient.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'mcp-state-1',
        scope: 'mcp:tools offline_access',
        deviceId: 'dev-alice',
        decision: 'approve',
      }).toString(),
      redirect: 'manual',
    });
    expect(consentPost.status).toBe(302);
    const mcpCode = new URL(consentPost.headers.get('location')!).searchParams.get('code')!;

    const tokenRes = await fetch(`${gatewayUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: mcpCode,
        client_id: mcpClient.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
    expect(tokens.scope).toBe('mcp:tools offline_access');

    const rotatedRes = await fetch(`${gatewayUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: mcpClient.client_id,
      }).toString(),
    });
    expect(rotatedRes.status).toBe(200);

    // 6. Cross-user isolation: Bob logs in via OIDC and cannot see or use Alice's device
    mockIdp.setSub('auth0|user-bob');
    const bobLogin = await fetch(`${gatewayUrl}/auth/login?return_to=/`, { redirect: 'manual' });
    const bobTx = (bobLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
    const bobState = mockIdp.captureAuthUrl(bobLogin.headers.get('location')!);
    const bobCb = await fetch(
      `${gatewayUrl}/auth/callback?code=bob-code&state=${encodeURIComponent(bobState)}`,
      { headers: { Cookie: bobTx }, redirect: 'manual' },
    );
    const bobSession = bobCb.headers.getSetCookie().find((c) => c.startsWith('wb_session='))!.split(';')[0]!;
    const bobDevices = await fetch(`${gatewayUrl}/api/devices`, { headers: { Cookie: bobSession } });
    expect(((await bobDevices.json()) as { devices: unknown[] }).devices).toHaveLength(0);

    // 7. Logout revokes session immediately
    const logoutRes = await fetch(`${gatewayUrl}/auth/logout`, {
      method: 'POST',
      headers: { Origin: gatewayUrl, Cookie: sessionCookie },
    });
    expect(logoutRes.status).toBe(200);
    const afterLogout = await fetch(`${gatewayUrl}/api/devices`, {
      headers: { Cookie: sessionCookie },
    });
    expect(afterLogout.status).toBe(401);
  });

  it('rejects invalid state/nonce/issuer/audience/expired/signature/alg=none, handles JWKS rotation and provider outages', async () => {
    const k1 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const k2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyPair1 = {
      kid: 'kid-1',
      privateKey: k1.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      publicJwk: k1.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
    };
    const keyPair2 = {
      kid: 'kid-2',
      privateKey: k2.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      publicJwk: k2.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
    };
    const issuer = 'https://tenant.us.auth0.com';
    const clientId = 'wb-oidc-client';
    const mockIdp = makeMockOidcFetch({ issuer, clientId, keyPair1 });
    const store = new SqliteControlPlaneStore(':memory:');
    cleanups.push(() => store.close());

    const oidc = new OidcIdentityProvider({
      issuerUrl: issuer,
      clientId,
      clientSecret: 'secret',
      callbackUrl: 'https://gateway.example.com/auth/callback',
      isProduction: false,
      store,
      fetchFn: mockIdp.fetchFn,
    });

    // Invalid state / missing tx cookie MUST NOT consume the legitimate transaction
    const s0 = await oidc.startLogin('/');
    const state0 = mockIdp.captureAuthUrl(s0.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state0, txCookie: 'wrong-tx-cookie' }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_state', statusCode: 403 });
    // Legitimate callback with the real cookie still succeeds!
    const validAfterBadCookie = await oidc.handleCallback({
      code: 'c',
      state: state0,
      txCookie: s0.txCookieValue,
    });
    expect(validAfterBadCookie.user.userId).toMatch(/^usr_/);
    // Replay of consumed state fails
    await expect(
      oidc.handleCallback({ code: 'c', state: state0, txCookie: s0.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_state' });

    // Concurrent valid callback attempts: only one succeeds, the other is rejected
    const sConc = await oidc.startLogin('/');
    const stateConc = mockIdp.captureAuthUrl(sConc.authorizationUrl);
    const [r1, r2] = await Promise.allSettled([
      oidc.handleCallback({ code: 'c', state: stateConc, txCookie: sConc.txCookieValue }),
      oidc.handleCallback({ code: 'c', state: stateConc, txCookie: sConc.txCookieValue }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // Invalid nonce
    mockIdp.setClaims({ nonce: 'wrong-nonce' });
    const s1 = await oidc.startLogin('/');
    const state1 = mockIdp.captureAuthUrl(s1.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state1, txCookie: s1.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });

    // Invalid issuer
    mockIdp.setClaims({ iss: 'https://evil-idp.example.com' });
    const s2 = await oidc.startLogin('/');
    const state2 = mockIdp.captureAuthUrl(s2.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state2, txCookie: s2.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });

    // Invalid audience
    mockIdp.setClaims({ aud: 'other-client' });
    const s3 = await oidc.startLogin('/');
    const state3 = mockIdp.captureAuthUrl(s3.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state3, txCookie: s3.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });

    // Expired token
    mockIdp.setClaims({ exp: Math.floor(Date.now() / 1000) - 600 });
    const s4 = await oidc.startLogin('/');
    const state4 = mockIdp.captureAuthUrl(s4.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state4, txCookie: s4.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });

    // Unsupported alg=none
    mockIdp.setClaims({});
    mockIdp.setAlg('none');
    const s5 = await oidc.startLogin('/');
    const state5 = mockIdp.captureAuthUrl(s5.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state5, txCookie: s5.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });
    mockIdp.setAlg('RS256');

    // JWKS key rotation: warm cache with kid-1, then rotate IdP to kid-2 -> succeeds automatically!
    const s6 = await oidc.startLogin('/');
    const state6 = mockIdp.captureAuthUrl(s6.authorizationUrl);
    const login6 = await oidc.handleCallback({ code: 'c', state: state6, txCookie: s6.txCookieValue });
    expect(login6.user.userId).toMatch(/^usr_/);

    mockIdp.setKey(keyPair2);
    const s7 = await oidc.startLogin('/');
    const state7 = mockIdp.captureAuthUrl(s7.authorizationUrl);
    const login7 = await oidc.handleCallback({ code: 'c', state: state7, txCookie: s7.txCookieValue });
    expect(login7.user.userId).toBe(login6.user.userId);

    // Provider outage handling
    mockIdp.setOutage('token');
    const s8 = await oidc.startLogin('/');
    const state8 = mockIdp.captureAuthUrl(s8.authorizationUrl);
    await expect(
      oidc.handleCallback({ code: 'c', state: state8, txCookie: s8.txCookieValue }),
    ).rejects.toMatchObject({ code: 'oidc_unavailable', statusCode: 503 });
    mockIdp.setOutage('none');

    // iat validation: missing, non-numeric, future beyond clock skew, unreasonably old
    for (const [claims, del] of [
      [{}, ['iat']],
      [{ iat: 'not-a-number' }, []],
      [{ iat: Math.floor(Date.now() / 1000) + 120 }, []],
      [{ iat: Math.floor(Date.now() / 1000) - 3600 }, []],
    ] as Array<[Record<string, unknown>, string[]]>) {
      mockIdp.setClaims(claims, del);
      const sx = await oidc.startLogin('/');
      const statex = mockIdp.captureAuthUrl(sx.authorizationUrl);
      await expect(
        oidc.handleCallback({ code: 'c', state: statex, txCookie: sx.txCookieValue }),
      ).rejects.toMatchObject({ code: 'oidc_invalid_token' });
    }

    // Multiple audiences: missing azp -> rejected; wrong azp -> rejected; matching azp -> accepted
    mockIdp.setClaims({ aud: [clientId, 'https://other-aud.example'] });
    const sAudMissingAzp = await oidc.startLogin('/');
    await expect(
      oidc.handleCallback({
        code: 'c',
        state: mockIdp.captureAuthUrl(sAudMissingAzp.authorizationUrl),
        txCookie: sAudMissingAzp.txCookieValue,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });

    mockIdp.setClaims({ aud: [clientId, 'https://other-aud.example'], azp: 'wrong-azp' });
    const sAudWrongAzp = await oidc.startLogin('/');
    await expect(
      oidc.handleCallback({
        code: 'c',
        state: mockIdp.captureAuthUrl(sAudWrongAzp.authorizationUrl),
        txCookie: sAudWrongAzp.txCookieValue,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });

    mockIdp.setClaims({ aud: [clientId, 'https://other-aud.example'], azp: clientId });
    const sAudValidAzp = await oidc.startLogin('/');
    const validMultiAud = await oidc.handleCallback({
      code: 'c',
      state: mockIdp.captureAuthUrl(sAudValidAzp.authorizationUrl),
      txCookie: sAudValidAzp.txCookieValue,
    });
    expect(validMultiAud.user.userId).toMatch(/^usr_/);
    mockIdp.setClaims({});

    // Unsupported symmetric signing algorithm (HS256)
    mockIdp.setAlg('HS256');
    const sHs = await oidc.startLogin('/');
    await expect(
      oidc.handleCallback({
        code: 'c',
        state: mockIdp.captureAuthUrl(sHs.authorizationUrl),
        txCookie: sHs.txCookieValue,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_token' });
    mockIdp.setAlg('RS256');

    // Malformed JWT segments
    for (const badJwt of ['only-one', 'two.parts', 'a.b.c.d', '!!!.???.sig']) {
      mockIdp.setRawIdToken(badJwt);
      const sBad = await oidc.startLogin('/');
      await expect(
        oidc.handleCallback({
          code: 'c',
          state: mockIdp.captureAuthUrl(sBad.authorizationUrl),
          txCookie: sBad.txCookieValue,
        }),
      ).rejects.toMatchObject({ code: 'oidc_invalid_token' });
    }
    mockIdp.setRawIdToken(null);
  });
});
