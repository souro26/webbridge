import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createGatewayServer,
  hasRequiredScope,
  InMemoryControlPlaneStore,
  isCimdClientId,
  isValidRedirectUri,
  loadGatewayConfig,
  LocalDevIdentityProvider,
  LocalInProcessBroker,
  OAuthError,
  OAuthService,
  PairingService,
  SlidingWindowRateLimiter,
  SqliteControlPlaneStore,
} from '@webbridge/gateway';

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}

describe('Gateway OAuth 2.1, PKCE, pairing, and rate limiting', () => {
  it('validates redirect URIs strictly and rejects unsafe schemes', () => {
    expect(isValidRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isValidRedirectUri('http://127.0.0.1:4123/callback')).toBe(true);
    expect(isValidRedirectUri('http://localhost:3000/cb')).toBe(true);

    expect(isValidRedirectUri('http://evil.example.com/cb')).toBe(false);
    expect(isValidRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isValidRedirectUri('https://claude.ai/cb#fragment')).toBe(false);
    expect(isValidRedirectUri('https://*.claude.ai/cb')).toBe(false);
  });

  it('enforces OAuth 2.1 PKCE S256, state, single-use auth codes, refresh rotation, and revocation', async () => {
    let clock = 1_000_000_000;
    const store = new InMemoryControlPlaneStore();
    const broker = new LocalInProcessBroker();
    const pairing = new PairingService(store, broker, 60_000, () => clock);
    const oauth = new OAuthService(store, {
      publicBaseUrl: 'https://gateway.example.com',
      tokenSigningSecret: 'test-signing-secret-32-bytes-long!!',
      accessTokenTtlSec: 900,
      refreshTokenTtlSec: 3600,
      authCodeTtlSec: 120,
      now: () => clock,
    });

    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const started = await pairing.startPairing({
      deviceId: 'dev-1',
      publicKeyPem: publicKey,
      deviceName: 'Work Laptop',
    });
    await pairing.approvePairing(started.pairingCode, 'user-1');

    const client = await oauth.registerClient({
      client_name: 'Claude Web',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    });
    const clientId = client.client_id as string;
    const { verifier, challenge } = pkcePair();

    // Missing state or non-S256 PKCE rejected
    await expect(
      oauth.validateAuthorizationRequest({
        responseType: 'code',
        clientId,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeChallenge: challenge,
        codeChallengeMethod: 'plain',
        state: 'abc',
      }),
    ).rejects.toBeInstanceOf(OAuthError);

    await expect(
      oauth.validateAuthorizationRequest({
        responseType: 'code',
        clientId,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        state: '',
      }),
    ).rejects.toBeInstanceOf(OAuthError);

    const validated = await oauth.validateAuthorizationRequest({
      responseType: 'code',
      clientId,
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      state: 'csrf-state-123',
      scope: 'mcp:tools',
      resource: 'https://gateway.example.com/mcp',
    });

    const code = await oauth.issueAuthorizationCode({
      clientId: validated.client.clientId,
      userId: 'user-1',
      deviceId: 'dev-1',
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      resource: validated.resource,
      scope: validated.scope,
    });

    // Wrong PKCE verifier rejected (and code is consumed on attempt)
    await expect(
      oauth.exchangeAuthorizationCode({
        code,
        clientId,
        redirectUri: validated.redirectUri,
        codeVerifier: 'wrong-verifier-123456789012345678901234567890123',
      }),
    ).rejects.toBeInstanceOf(OAuthError);

    // Issue fresh code and exchange properly
    const code2 = await oauth.issueAuthorizationCode({
      clientId: validated.client.clientId,
      userId: 'user-1',
      deviceId: 'dev-1',
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      resource: validated.resource,
      scope: validated.scope,
    });
    const tokens1 = await oauth.exchangeAuthorizationCode({
      code: code2,
      clientId,
      redirectUri: validated.redirectUri,
      codeVerifier: verifier,
      resource: validated.resource,
    });

    const verified = await oauth.verifyAccessToken(tokens1.access_token);
    expect(verified.userId).toBe('user-1');
    expect(verified.deviceId).toBe('dev-1');

    // Refresh token rotation
    const tokens2 = await oauth.refreshAccessToken({
      refreshToken: tokens1.refresh_token,
      clientId,
    });
    expect(tokens2.refresh_token).not.toBe(tokens1.refresh_token);

    // Replaying old rotated refresh token revokes the entire token family
    await expect(
      oauth.refreshAccessToken({
        refreshToken: tokens1.refresh_token,
        clientId,
      }),
    ).rejects.toBeInstanceOf(OAuthError);

    await expect(
      oauth.refreshAccessToken({
        refreshToken: tokens2.refresh_token,
        clientId,
      }),
    ).rejects.toBeInstanceOf(OAuthError);

    // Access token revocation invalidates jti
    await oauth.revokeToken({ token: tokens2.access_token, clientId });
    await expect(oauth.verifyAccessToken(tokens2.access_token)).rejects.toBeInstanceOf(OAuthError);
  });

  it('rejects private keys, expired codes, and replayed pairing codes; supports device revocation', async () => {
    let clock = 2_000_000_000;
    const store = new InMemoryControlPlaneStore();
    const broker = new LocalInProcessBroker();
    const pairing = new PairingService(store, broker, 10_000, () => clock);

    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    await expect(
      pairing.startPairing({ deviceId: 'dev-bad', publicKeyPem: privateKey }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const p1 = await pairing.startPairing({ deviceId: 'dev-1', publicKeyPem: publicKey });
    await pairing.approvePairing(p1.pairingCode, 'user-1');
    // One-time consumption
    await expect(pairing.approvePairing(p1.pairingCode, 'user-1')).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });

    // Expiration
    const p2 = await pairing.startPairing({ deviceId: 'dev-2', publicKeyPem: publicKey });
    clock += 10_001;
    await expect(pairing.approvePairing(p2.pairingCode, 'user-1')).rejects.toMatchObject({
      code: 'TIMEOUT',
    });

    // Revocation event broadcast
    const events: string[] = [];
    broker.onDeviceRevocation((e) => events.push(e.deviceId));
    expect(await pairing.revokeDevice('dev-1', 'user-1')).toBe(true);
    expect(events).toEqual(['dev-1']);
    expect((await store.getDevice('dev-1'))?.revokedAt).not.toBeNull();
  });

  it('prevents LocalDevIdentityProvider from being instantiated when disabled', () => {
    expect(() => new LocalDevIdentityProvider(false)).toThrow(/SECURITY_ERROR/);
  });

  it('enforces sliding-window rate limits per key', () => {
    let clock = 10_000;
    const limiter = new SlidingWindowRateLimiter(2, 60_000, () => clock);
    expect(limiter.consume('user:1').allowed).toBe(true);
    expect(limiter.consume('user:1').allowed).toBe(true);
    const blocked = limiter.consume('user:1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(limiter.consume('user:2').allowed).toBe(true);
    clock += 60_001;
    expect(limiter.consume('user:1').allowed).toBe(true);
  });

  it('supports offline_access scope and CIMD clients while rejecting malformed metadata', async () => {
    let clock = 1_000_000_000;
    const store = new InMemoryControlPlaneStore();
    const broker = new LocalInProcessBroker();
    const pairing = new PairingService(store, broker, 60_000, () => clock);

    const cimdClientId = 'https://claude.ai/oauth/client-metadata.json';
    const cimdRedirectUri = 'https://claude.ai/api/mcp/auth_callback';
    const metadataMap = new Map<string, unknown>([
      [
        cimdClientId,
        {
          client_id: cimdClientId,
          client_name: 'Claude Web',
          redirect_uris: [cimdRedirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      ],
      [
        'https://bad-mismatch.example/client.json',
        {
          client_id: 'https://other.example/client.json',
          redirect_uris: ['https://bad-mismatch.example/cb'],
        },
      ],
      [
        'https://bad-http-cb.example/client.json',
        {
          client_id: 'https://bad-http-cb.example/client.json',
          redirect_uris: ['http://evil.example/cb'],
        },
      ],
      [
        'https://bad-auth.example/client.json',
        {
          client_id: 'https://bad-auth.example/client.json',
          redirect_uris: ['https://bad-auth.example/cb'],
          token_endpoint_auth_method: 'client_secret_post',
        },
      ],
    ]);

    const oauth = new OAuthService(store, {
      publicBaseUrl: 'https://gateway.example.com',
      tokenSigningSecret: 'test-signing-secret-32-bytes-long!!',
      accessTokenTtlSec: 900,
      refreshTokenTtlSec: 3600,
      authCodeTtlSec: 120,
      fetchClientMetadata: async (url) => {
        if (!metadataMap.has(url)) throw new Error('404');
        return metadataMap.get(url);
      },
      now: () => clock,
    });

    expect(oauth.getAuthorizationServerMetadata().client_id_metadata_document_supported).toBe(true);
    expect(isCimdClientId(cimdClientId)).toBe(true);
    expect(isCimdClientId('http://claude.ai/client.json')).toBe(false);
    expect(isCimdClientId('https://claude.ai/')).toBe(false);

    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const started = await pairing.startPairing({ deviceId: 'dev-cimd', publicKeyPem: publicKey });
    await pairing.approvePairing(started.pairingCode, 'user-cimd');

    const { verifier, challenge } = pkcePair();
    const validated = await oauth.validateAuthorizationRequest({
      responseType: 'code',
      clientId: cimdClientId,
      redirectUri: cimdRedirectUri,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      state: 'state-cimd',
      scope: 'mcp:tools offline_access',
      resource: 'https://gateway.example.com/mcp',
    });
    expect(validated.scope).toBe('mcp:tools offline_access');

    const code = await oauth.issueAuthorizationCode({
      clientId: cimdClientId,
      userId: 'user-cimd',
      deviceId: 'dev-cimd',
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      resource: validated.resource,
      scope: validated.scope,
    });

    const tokens = await oauth.exchangeAuthorizationCode({
      code,
      clientId: cimdClientId,
      redirectUri: cimdRedirectUri,
      codeVerifier: verifier,
      resource: 'https://gateway.example.com/mcp',
    });
    expect(tokens.scope).toBe('mcp:tools offline_access');

    const verified = await oauth.verifyAccessToken(tokens.access_token);
    expect(hasRequiredScope(verified.scope, 'mcp:tools')).toBe(true);
    expect(hasRequiredScope('offline_access', 'mcp:tools')).toBe(false);

    const rotated = await oauth.refreshAccessToken({
      refreshToken: tokens.refresh_token,
      clientId: cimdClientId,
      resource: 'https://gateway.example.com/mcp',
    });
    expect(rotated.scope).toBe('mcp:tools offline_access');

    // Malformed / mismatched CIMD metadata rejections
    for (const badClientId of [
      'https://bad-mismatch.example/client.json',
      'https://bad-http-cb.example/client.json',
      'https://bad-auth.example/client.json',
      'https://127.0.0.1/client.json',
    ]) {
      await expect(
        oauth.validateAuthorizationRequest({
          responseType: 'code',
          clientId: badClientId,
          redirectUri: 'https://claude.ai/api/mcp/auth_callback',
          codeChallenge: challenge,
          codeChallengeMethod: 'S256',
          state: 'state-bad',
        }),
      ).rejects.toBeInstanceOf(OAuthError);
    }
  });

  it('requires https public URL and explicit secrets/origins in production config', () => {
    const devCfg = loadGatewayConfig({ NODE_ENV: 'development' });
    expect(devCfg.publicBaseUrl).toBe('http://127.0.0.1:8787');

    expect(() =>
      loadGatewayConfig({
        NODE_ENV: 'production',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-at-least-32-chars-long',
        WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai',
      }),
    ).toThrow(/WEBBRIDGE_GATEWAY_PUBLIC_URL is required/);

    expect(() =>
      loadGatewayConfig({
        NODE_ENV: 'production',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
        WEBBRIDGE_GATEWAY_PUBLIC_URL: 'http://gateway.example.com',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-at-least-32-chars-long',
        WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai',
      }),
    ).toThrow(/must use https:\/\//);

    const prodCfg = loadGatewayConfig({
      NODE_ENV: 'production',
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'false',
      WEBBRIDGE_GATEWAY_PUBLIC_URL: 'https://gateway.example.com/',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'prod-secret-at-least-32-chars-long',
      WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: 'https://claude.ai,https://chatgpt.com',
      WEBBRIDGE_OIDC_ISSUER: 'https://tenant.us.auth0.com',
      WEBBRIDGE_OIDC_CLIENT_ID: 'oidc-client-id',
      WEBBRIDGE_OIDC_CLIENT_SECRET: 'oidc-client-secret',
    });
    expect(prodCfg.publicBaseUrl).toBe('https://gateway.example.com');
    expect(prodCfg.allowedOrigins).toEqual(['https://claude.ai', 'https://chatgpt.com']);
  });

  it('handles concurrent SQLite operations, idempotent close, and post-close guards', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sqlite-test-'));
    try {
      const dbPath = path.join(tempDir, 'gateway.sqlite');
      const store = new SqliteControlPlaneStore(dbPath);

      await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          store.saveOAuthClient({
            clientId: `client-${idx}`,
            clientSecretHash: null,
            clientName: `Client ${idx}`,
            redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
            grantTypes: ['authorization_code', 'refresh_token'],
            responseTypes: ['code'],
            tokenEndpointAuthMethod: 'none',
            createdAt: new Date().toISOString(),
          }),
        ),
      );

      const fetched = await Promise.all(
        Array.from({ length: 10 }, (_, idx) => store.getOAuthClient(`client-${idx}`)),
      );
      expect(fetched.every((c) => c !== null)).toBe(true);

      // Idempotent and concurrent close
      await Promise.all([store.close(), store.close(), store.close()]);

      await expect(store.getOAuthClient('client-0')).rejects.toThrow(/closed/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports repeated Gateway startup and graceful shutdown with SQLite without native crashes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gw-lifecycle-'));
    try {
      const dbPath = path.join(tempDir, 'gateway.sqlite');
      for (let i = 0; i < 3; i++) {
        const cfg = loadGatewayConfig({
          WEBBRIDGE_GATEWAY_PORT: '0',
          WEBBRIDGE_GATEWAY_DB_PATH: dbPath,
          WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'test-lifecycle-secret-32-chars-!!',
        });
    const gw = createGatewayServer({ config: cfg });
        const info = await gw.start();
        const healthRes = await fetch(`${info.url}/health`);
        expect(healthRes.status).toBe(200);
        await gw.stop();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports RFC 7523 private_key_jwt for CIMD clients like ChatGPT Web and rejects invalid assertions', async () => {
    let clock = 1_000_000_000;
    const store = new InMemoryControlPlaneStore();
    const broker = new LocalInProcessBroker();
    const pairing = new PairingService(store, broker, 60_000, () => clock);

    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const publicJwk = rsa.publicKey.export({ format: 'jwk' }) as Record<string, unknown>;

    const chatgptClientId = 'https://chatgpt.com/oauth/test-client/client.json';
    const chatgptRedirect = 'https://chatgpt.com/connector/oauth/test-client';
    const chatgptJwksUri = 'https://chatgpt.com/oauth/jwks.json';

    const oauth = new OAuthService(store, {
      publicBaseUrl: 'https://gateway.example.com',
      tokenSigningSecret: 'test-signing-secret-32-bytes-long!!',
      accessTokenTtlSec: 900,
      refreshTokenTtlSec: 3600,
      authCodeTtlSec: 120,
      fetchClientMetadata: async (url) => {
        if (url === chatgptClientId) {
          return {
            client_id: chatgptClientId,
            client_name: 'ChatGPT',
            redirect_uris: [chatgptRedirect],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'private_key_jwt',
            token_endpoint_auth_signing_alg: 'RS256',
            jwks_uri: chatgptJwksUri,
          };
        }
        if (url === chatgptJwksUri) {
          return { keys: [{ ...publicJwk, kid: 'k1', use: 'sig', alg: 'RS256' }] };
        }
        throw new Error('404');
      },
      now: () => clock,
    });

    const { publicKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const started = await pairing.startPairing({ deviceId: 'dev-gpt', publicKeyPem: publicKey });
    await pairing.approvePairing(started.pairingCode, 'user-gpt');

    const { verifier, challenge } = pkcePair();
    const validated = await oauth.validateAuthorizationRequest({
      responseType: 'code',
      clientId: chatgptClientId,
      redirectUri: chatgptRedirect,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      state: 'gpt-state',
      scope: 'mcp:tools mcp:devices offline_access',
      resource: 'https://gateway.example.com/mcp',
    });

    const code = await oauth.issueAuthorizationCode({
      clientId: chatgptClientId,
      userId: 'user-gpt',
      deviceId: 'dev-gpt',
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      resource: validated.resource,
      scope: validated.scope,
    });

    const makeAssertion = (aud: string) => {
      const nowSec = Math.floor(clock / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({
          iss: chatgptClientId,
          sub: chatgptClientId,
          aud,
          iat: nowSec,
          exp: nowSec + 60,
          jti: randomBytes(8).toString('hex'),
        }),
      ).toString('base64url');
      const sig = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKeyPem).toString('base64url');
      return `${header}.${payload}.${sig}`;
    };

    // Wrong audience rejected
    await expect(
      oauth.exchangeAuthorizationCode({
        code,
        clientId: chatgptClientId,
        clientAssertionType: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        clientAssertion: makeAssertion('https://wrong.example.com/oauth/token'),
        redirectUri: chatgptRedirect,
        codeVerifier: verifier,
      }),
    ).rejects.toMatchObject({ errorCode: 'invalid_client' });

    // Valid assertion succeeds (mint fresh code since first attempt failed before consuming)
    const tokens = await oauth.exchangeAuthorizationCode({
      code,
      clientId: chatgptClientId,
      clientAssertionType: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      clientAssertion: makeAssertion('https://gateway.example.com/oauth/token'),
      redirectUri: chatgptRedirect,
      codeVerifier: verifier,
      resource: 'https://gateway.example.com/mcp',
    });
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
  });
});
