import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  InMemoryControlPlaneStore,
  isValidRedirectUri,
  LocalDevIdentityProvider,
  LocalInProcessBroker,
  OAuthError,
  OAuthService,
  PairingService,
  SlidingWindowRateLimiter,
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
});
