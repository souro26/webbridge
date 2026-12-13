import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseTunnelMessage } from '@webbridge/shared';
import {
  DevFileDeviceCredentialStore,
  generateDeviceIdentity,
  InMemoryDeviceCredentialStore,
  signTunnelChallenge,
  toPublicDeviceIdentity,
  TunnelChallengeVerifier,
} from '../../apps/mcp-server/src/transport/deviceAuth.js';

describe('Tunnel wire protocol schemas', () => {
  it('validates all 8 tunnel message types and rejects unknown or oversized frames', () => {
    const now = new Date().toISOString();
    const sessionId = randomUUID();
    const correlationId = randomUUID();
    const challengeId = randomUUID();

    const validMessages = [
      {
        type: 'tunnel_challenge',
        challengeId,
        nonce: 'a'.repeat(32),
        gatewayOrigin: 'https://gateway.webbridge.dev',
        issuedAt: now,
        expiresAt: now,
      },
      {
        type: 'tunnel_auth',
        challengeId,
        deviceId: 'dev-123',
        userId: 'user-1',
        signature: 's'.repeat(64),
        clientVersion: '0.2.0',
        timestamp: now,
      },
      {
        type: 'tunnel_auth_ack',
        challengeId,
        authenticated: true,
        deviceId: 'dev-123',
        timestamp: now,
      },
      {
        type: 'session_open',
        sessionId,
        userId: 'user-1',
        deviceId: 'dev-123',
        timestamp: now,
      },
      {
        type: 'session_close',
        sessionId,
        reason: 'Client closed',
        timestamp: now,
      },
      {
        type: 'mcp_frame',
        sessionId,
        correlationId,
        deviceId: 'dev-123',
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        },
        timestamp: now,
      },
      {
        type: 'tunnel_ping',
        seq: 1,
        timestamp: now,
      },
      {
        type: 'tunnel_pong',
        seq: 1,
        timestamp: now,
      },
    ];

    for (const msg of validMessages) {
      expect(parseTunnelMessage(JSON.stringify(msg)).type).toBe(msg.type);
    }

    // Reject unknown message type
    expect(() =>
      parseTunnelMessage(JSON.stringify({ type: 'unknown_type', timestamp: now })),
    ).toThrow(/Malformed or unknown tunnel message/);

    // Reject extra unvalidated fields (.strict())
    expect(() =>
      parseTunnelMessage(JSON.stringify({ type: 'tunnel_ping', seq: 1, timestamp: now, extra: 'x' })),
    ).toThrow(/Malformed or unknown tunnel message/);

    // Reject invalid JSON-RPC payload inside mcp_frame
    expect(() =>
      parseTunnelMessage(
        JSON.stringify({
          type: 'mcp_frame',
          sessionId,
          correlationId,
          deviceId: 'dev-123',
          payload: { notJsonRpc: true },
          timestamp: now,
        }),
      ),
    ).toThrow(/Malformed or unknown tunnel message/);

    // Reject oversized frame before parsing
    expect(() => parseTunnelMessage('x'.repeat(200), 100)).toThrow(/exceeds maximum allowed size/);
  });
});

describe('Ed25519 device authentication and credential stores', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generates Ed25519 identities, keeps private keys out of public views, and supports stores', async () => {
    const creds = generateDeviceIdentity('user-42');
    expect(creds.deviceId).toMatch(/^dev-/);
    expect(creds.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(creds.privateKeyPem).toContain('BEGIN PRIVATE KEY');

    const pub = toPublicDeviceIdentity(creds) as unknown as Record<string, unknown>;
    expect(pub.privateKeyPem).toBeUndefined();

    const memStore = new InMemoryDeviceCredentialStore();
    expect(await memStore.load()).toBeNull();
    await memStore.save(creds);
    expect((await memStore.load())?.deviceId).toBe(creds.deviceId);
    await memStore.delete();
    expect(await memStore.load()).toBeNull();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dev-cred-'));
    tempDirs.push(dir);
    const fileStore = new DevFileDeviceCredentialStore(path.join(dir, 'device-key.json'));
    await fileStore.save(creds);
    expect((await fileStore.load())?.publicKeyPem).toBe(creds.publicKeyPem);
    expect(fs.readdirSync(dir)).toEqual(['device-key.json']);
    await fileStore.delete();
    expect(await fileStore.load()).toBeNull();

    // Corrupted / partial credential files are rejected cleanly
    const corruptPath = path.join(dir, 'corrupt.json');
    const corruptStore = new DevFileDeviceCredentialStore(corruptPath);
    fs.writeFileSync(corruptPath, '{"deviceId": "dev-1"');
    await expect(corruptStore.load()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    fs.writeFileSync(
      corruptPath,
      JSON.stringify({
        deviceId: 'dev-1',
        userId: 'user-1',
        publicKeyPem: 'not-a-pem',
        privateKeyPem: 'not-a-pem',
        createdAt: new Date().toISOString(),
      }),
    );
    await expect(corruptStore.load()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // Two individually valid but unrelated Ed25519 keys must be rejected
    const otherCreds = generateDeviceIdentity('user-1');
    fs.writeFileSync(
      corruptPath,
      JSON.stringify({
        deviceId: creds.deviceId,
        userId: creds.userId,
        publicKeyPem: creds.publicKeyPem,
        privateKeyPem: otherCreds.privateKeyPem,
        createdAt: creds.createdAt,
      }),
    );
    await expect(corruptStore.load()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('verifies valid Ed25519 challenge-response and rejects replay, expiry, wrong context, or wrong key', () => {
    let clock = 1_000_000;
    const verifier = new TunnelChallengeVerifier({ ttlMs: 30_000, now: () => clock });
    const creds = generateDeviceIdentity('user-1');
    const otherCreds = generateDeviceIdentity('user-1');

    // 1. Valid handshake succeeds
    const c1 = verifier.createChallenge('https://gateway.example', 'conn-1');
    const auth1 = signTunnelChallenge(c1, creds, '0.2.0');
    expect(
      verifier.verifyAuth(auth1, creds.publicKeyPem, {
        connectionId: 'conn-1',
        expectedUserId: 'user-1',
      }),
    ).toEqual({ ok: true, deviceId: creds.deviceId, userId: 'user-1' });

    // 2. Reused challenge is rejected
    expect(
      verifier.verifyAuth(auth1, creds.publicKeyPem, {
        connectionId: 'conn-1',
        expectedUserId: 'user-1',
      }),
    ).toMatchObject({ ok: false, code: 'AUTH_FAILED' });

    // 3. Expired challenge is rejected
    const c2 = verifier.createChallenge('https://gateway.example', 'conn-2');
    const auth2 = signTunnelChallenge(c2, creds, '0.2.0');
    clock += 30_001;
    expect(
      verifier.verifyAuth(auth2, creds.publicKeyPem, { connectionId: 'conn-2' }),
    ).toMatchObject({ ok: false, code: 'TIMEOUT' });

    // 4. Connection context mismatch is rejected
    const c3 = verifier.createChallenge('https://gateway.example', 'conn-3');
    const auth3 = signTunnelChallenge(c3, creds, '0.2.0');
    expect(
      verifier.verifyAuth(auth3, creds.publicKeyPem, { connectionId: 'conn-other' }),
    ).toMatchObject({ ok: false, code: 'AUTH_FAILED' });

    // 5. Wrong public key is rejected
    const c4 = verifier.createChallenge('https://gateway.example', 'conn-4');
    const auth4 = signTunnelChallenge(c4, creds, '0.2.0');
    expect(
      verifier.verifyAuth(auth4, otherCreds.publicKeyPem, { connectionId: 'conn-4' }),
    ).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
  });
});
