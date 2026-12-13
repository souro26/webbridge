import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  WebBridgeError,
  type TunnelAuthMessage,
  type TunnelChallengeMessage,
} from '@webbridge/shared';

export interface DeviceCredentials {
  deviceId: string;
  userId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  createdAt: string;
}

export interface PublicDeviceIdentity {
  deviceId: string;
  userId: string;
  publicKeyPem: string;
  createdAt: string;
}

/**
 * Abstraction for storing per-install Ed25519 device credentials.
 * Production Windows deployments should back this with Windows DPAPI or
 * Credential Manager rather than plaintext files.
 */
export interface DeviceCredentialStore {
  load(): Promise<DeviceCredentials | null>;
  save(credentials: DeviceCredentials): Promise<void>;
  delete(): Promise<void>;
}

export class InMemoryDeviceCredentialStore implements DeviceCredentialStore {
  private credentials: DeviceCredentials | null = null;

  async load(): Promise<DeviceCredentials | null> {
    return this.credentials ? { ...this.credentials } : null;
  }

  async save(credentials: DeviceCredentials): Promise<void> {
    this.credentials = { ...credentials };
  }

  async delete(): Promise<void> {
    this.credentials = null;
  }
}

/**
 * Development/test-only file-backed credential store.
 * SECURITY BOUNDARY: Plaintext JSON on disk (even with 0o600 permissions) is
 * readable by any process running under the same OS user and is NOT equivalent
 * to Windows DPAPI or Credential Manager.
 */
export class DevFileDeviceCredentialStore implements DeviceCredentialStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<DeviceCredentials | null> {
    if (!fs.existsSync(this.filePath)) {
      return null;
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    let parsed: Partial<DeviceCredentials>;
    try {
      parsed = JSON.parse(raw) as Partial<DeviceCredentials>;
    } catch {
      throw new WebBridgeError('VALIDATION_ERROR', 'Corrupted device credential file: invalid JSON');
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.deviceId !== 'string' ||
      parsed.deviceId.trim().length === 0 ||
      typeof parsed.userId !== 'string' ||
      parsed.userId.trim().length === 0 ||
      typeof parsed.publicKeyPem !== 'string' ||
      typeof parsed.privateKeyPem !== 'string' ||
      typeof parsed.createdAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.createdAt))
    ) {
      throw new WebBridgeError('VALIDATION_ERROR', 'Corrupted device credential file');
    }

    try {
      const pub = createPublicKey(parsed.publicKeyPem);
      const priv = createPrivateKey(parsed.privateKeyPem);
      if (pub.asymmetricKeyType !== 'ed25519' || priv.asymmetricKeyType !== 'ed25519') {
        throw new Error('Non-Ed25519 key');
      }
      const probeChallenge = randomBytes(32);
      const probeSignature = sign(null, probeChallenge, priv);
      if (!verify(null, probeChallenge, pub, probeSignature)) {
        throw new Error('Ed25519 keypair mismatch');
      }
    } catch {
      throw new WebBridgeError('VALIDATION_ERROR', 'Corrupted device credential file: invalid Ed25519 keypair');
    }

    return parsed as DeviceCredentials;
  }

  async save(credentials: DeviceCredentials): Promise<void> {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(credentials, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  }

  async delete(): Promise<void> {
    fs.rmSync(this.filePath, { force: true });
  }
}

export function generateDeviceIdentity(userId: string, deviceId?: string): DeviceCredentials {
  const trimmedUser = userId.trim();
  if (!trimmedUser) {
    throw new WebBridgeError('VALIDATION_ERROR', 'userId is required to generate device identity');
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  return {
    deviceId: deviceId?.trim() || `dev-${randomUUID()}`,
    userId: trimmedUser,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    createdAt: new Date().toISOString(),
  };
}

export function toPublicDeviceIdentity(credentials: DeviceCredentials): PublicDeviceIdentity {
  return {
    deviceId: credentials.deviceId,
    userId: credentials.userId,
    publicKeyPem: credentials.publicKeyPem,
    createdAt: credentials.createdAt,
  };
}

export function buildChallengeSigningTranscript(params: {
  challengeId: string;
  nonce: string;
  deviceId: string;
  userId: string;
  gatewayOrigin: string;
  issuedAt: string;
  expiresAt: string;
}): string {
  return JSON.stringify([
    'webbridge-tunnel-auth-v1',
    params.challengeId,
    params.nonce,
    params.deviceId,
    params.userId,
    params.gatewayOrigin,
    params.issuedAt,
    params.expiresAt,
  ]);
}

export function signTunnelChallenge(
  challenge: TunnelChallengeMessage,
  credentials: DeviceCredentials,
  clientVersion: string,
): TunnelAuthMessage {
  const transcript = buildChallengeSigningTranscript({
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
    deviceId: credentials.deviceId,
    userId: credentials.userId,
    gatewayOrigin: challenge.gatewayOrigin,
    issuedAt: challenge.issuedAt,
    expiresAt: challenge.expiresAt,
  });

  const privateKey = createPrivateKey(credentials.privateKeyPem);
  const signature = sign(null, Buffer.from(transcript, 'utf8'), privateKey).toString('base64url');

  return {
    type: 'tunnel_auth',
    challengeId: challenge.challengeId,
    deviceId: credentials.deviceId,
    userId: credentials.userId,
    signature,
    clientVersion,
    timestamp: new Date().toISOString(),
  };
}

interface StoredChallenge {
  challenge: TunnelChallengeMessage;
  connectionId: string;
  expiresAtMs: number;
  used: boolean;
}

export type VerifyChallengeResult =
  | { ok: true; deviceId: string; userId: string }
  | { ok: false; code: 'AUTH_FAILED' | 'TIMEOUT'; message: string };

/**
 * Verifies Ed25519 challenge-response handshakes with single-use nonces,
 * expiration checks, and connection-context binding.
 */
export class TunnelChallengeVerifier {
  private readonly challenges = new Map<string, StoredChallenge>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? 30_000;
    this.now = options?.now ?? (() => Date.now());
  }

  createChallenge(gatewayOrigin: string, connectionId: string): TunnelChallengeMessage {
    const currentMs = this.now();
    this.pruneExpired(currentMs);

    const challenge: TunnelChallengeMessage = {
      type: 'tunnel_challenge',
      challengeId: randomUUID(),
      nonce: randomBytes(32).toString('base64url'),
      gatewayOrigin,
      issuedAt: new Date(currentMs).toISOString(),
      expiresAt: new Date(currentMs + this.ttlMs).toISOString(),
    };

    this.challenges.set(challenge.challengeId, {
      challenge,
      connectionId,
      expiresAtMs: currentMs + this.ttlMs,
      used: false,
    });

    return challenge;
  }

  verifyAuth(
    auth: TunnelAuthMessage,
    registeredPublicKeyPem: string,
    context: { connectionId: string; expectedUserId?: string; expectedDeviceId?: string },
  ): VerifyChallengeResult {
    const currentMs = this.now();
    const stored = this.challenges.get(auth.challengeId);

    if (!stored) {
      return { ok: false, code: 'AUTH_FAILED', message: 'Unknown or expired tunnel challenge' };
    }

    if (stored.used) {
      return { ok: false, code: 'AUTH_FAILED', message: 'Tunnel challenge already used' };
    }

    // Mark used immediately before cryptographic check to prevent replay races.
    stored.used = true;

    if (stored.connectionId !== context.connectionId) {
      return { ok: false, code: 'AUTH_FAILED', message: 'Challenge does not belong to this connection' };
    }

    if (currentMs > stored.expiresAtMs) {
      this.challenges.delete(auth.challengeId);
      return { ok: false, code: 'TIMEOUT', message: 'Tunnel challenge expired' };
    }

    if (context.expectedDeviceId && auth.deviceId !== context.expectedDeviceId) {
      return { ok: false, code: 'AUTH_FAILED', message: 'Device ID mismatch' };
    }

    if (context.expectedUserId && auth.userId !== context.expectedUserId) {
      return { ok: false, code: 'AUTH_FAILED', message: 'User ID mismatch' };
    }

    const transcript = buildChallengeSigningTranscript({
      challengeId: stored.challenge.challengeId,
      nonce: stored.challenge.nonce,
      deviceId: auth.deviceId,
      userId: auth.userId,
      gatewayOrigin: stored.challenge.gatewayOrigin,
      issuedAt: stored.challenge.issuedAt,
      expiresAt: stored.challenge.expiresAt,
    });

    try {
      const publicKey = createPublicKey(registeredPublicKeyPem);
      const sigBuf = Buffer.from(auth.signature, 'base64url');
      const verified = verify(null, Buffer.from(transcript, 'utf8'), publicKey, sigBuf);
      if (!verified) {
        return { ok: false, code: 'AUTH_FAILED', message: 'Invalid Ed25519 challenge signature' };
      }
      this.challenges.delete(auth.challengeId);
      return { ok: true, deviceId: auth.deviceId, userId: auth.userId };
    } catch {
      return { ok: false, code: 'AUTH_FAILED', message: 'Malformed Ed25519 key or signature' };
    }
  }

  private pruneExpired(currentMs: number): void {
    for (const [id, entry] of this.challenges.entries()) {
      if (entry.used || currentMs > entry.expiresAtMs) {
        this.challenges.delete(id);
      }
    }
  }
}
