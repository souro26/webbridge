import { createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebBridgeError } from '@webbridge/shared';
import type { ControlPlaneStore, PairedDeviceRecord } from '../store/controlPlaneStore.js';
import type { CoordinationBroker } from '../tunnel/connectionRegistry.js';

const DEVICE_ID_REGEX = /^[a-zA-Z0-9._:-]{1,128}$/;

export interface StartPairingInput {
  deviceId: string;
  publicKeyPem: string;
  deviceName?: string;
}

export interface StartPairingResult {
  pairingCode: string;
  deviceId: string;
  expiresAt: string;
}

export interface PairingStatusResult {
  status: 'pending' | 'approved' | 'expired';
  deviceId: string;
  userId?: string;
}

export class PairingService {
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly broker: CoordinationBroker,
    private readonly pairingCodeTtlMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async startPairing(input: StartPairingInput): Promise<StartPairingResult> {
    const deviceId = input.deviceId.trim();
    if (!DEVICE_ID_REGEX.test(deviceId)) {
      throw new WebBridgeError('VALIDATION_ERROR', 'Invalid deviceId format');
    }

    if (typeof input.publicKeyPem !== 'string' || input.publicKeyPem.trim().length === 0) {
      throw new WebBridgeError('VALIDATION_ERROR', 'publicKeyPem is required');
    }

    // Reject anything that looks like a private key or non-Ed25519 key.
    if (input.publicKeyPem.includes('PRIVATE KEY')) {
      throw new WebBridgeError(
        'VALIDATION_ERROR',
        'Private keys must never be transmitted to the Gateway',
      );
    }

    try {
      const pubKey = createPublicKey(input.publicKeyPem);
      if (pubKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('Non-Ed25519 key');
      }
    } catch {
      throw new WebBridgeError('VALIDATION_ERROR', 'Invalid Ed25519 public key');
    }

    const currentMs = this.now();
    const pairingCode = randomBytes(12).toString('base64url');
    const createdAt = new Date(currentMs).toISOString();
    const expiresAt = new Date(currentMs + this.pairingCodeTtlMs).toISOString();

    await this.store.createPairingRequest({
      pairingCode,
      deviceId,
      publicKeyPem: input.publicKeyPem,
      ...(input.deviceName?.trim() ? { deviceName: input.deviceName.trim().slice(0, 128) } : {}),
      createdAt,
      expiresAt,
      consumedAt: null,
      approvedByUserId: null,
    });

    return { pairingCode, deviceId, expiresAt };
  }

  async approvePairing(pairingCode: string, userId: string): Promise<PairedDeviceRecord> {
    const trimmedCode = pairingCode.trim();
    const trimmedUser = userId.trim();
    if (!trimmedCode || !trimmedUser) {
      throw new WebBridgeError('VALIDATION_ERROR', 'pairingCode and userId are required');
    }

    const request = await this.store.getPairingRequest(trimmedCode);
    if (!request) {
      throw new WebBridgeError('AUTH_FAILED', 'Invalid or unknown pairing code');
    }

    const providedBuf = Buffer.from(trimmedCode, 'utf8');
    const expectedBuf = Buffer.from(request.pairingCode, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      throw new WebBridgeError('AUTH_FAILED', 'Invalid pairing code');
    }

    if (request.consumedAt !== null) {
      throw new WebBridgeError('AUTH_FAILED', 'Pairing code has already been used');
    }

    const currentMs = this.now();
    if (currentMs >= Date.parse(request.expiresAt)) {
      throw new WebBridgeError('TIMEOUT', 'Pairing code has expired');
    }

    const nowIso = new Date(currentMs).toISOString();
    const consumed = await this.store.consumePairingRequest(trimmedCode, trimmedUser, nowIso);
    if (!consumed) {
      throw new WebBridgeError('AUTH_FAILED', 'Pairing code has already been used');
    }

    const pairedDevice: PairedDeviceRecord = {
      deviceId: request.deviceId,
      userId: trimmedUser,
      publicKeyPem: request.publicKeyPem,
      ...(request.deviceName ? { deviceName: request.deviceName } : {}),
      pairedAt: nowIso,
      revokedAt: null,
    };

    await this.store.upsertPairedDevice(pairedDevice);
    return pairedDevice;
  }

  async getPairingStatus(pairingCode: string, deviceId: string): Promise<PairingStatusResult> {
    const request = await this.store.getPairingRequest(pairingCode.trim());
    if (!request || request.deviceId !== deviceId.trim()) {
      throw new WebBridgeError('AUTH_FAILED', 'Invalid pairing code or deviceId');
    }

    if (request.consumedAt !== null && request.approvedByUserId) {
      return {
        status: 'approved',
        deviceId: request.deviceId,
        userId: request.approvedByUserId,
      };
    }

    if (this.now() >= Date.parse(request.expiresAt)) {
      return { status: 'expired', deviceId: request.deviceId };
    }

    return { status: 'pending', deviceId: request.deviceId };
  }

  async listDevices(userId: string): Promise<PairedDeviceRecord[]> {
    return this.store.listDevicesByUser(userId);
  }

  async revokeDevice(deviceId: string, userId: string): Promise<boolean> {
    const revokedAt = new Date(this.now()).toISOString();
    const revoked = await this.store.revokeDevice(deviceId, userId, revokedAt);
    if (revoked) {
      await this.broker.publishDeviceRevocation({ deviceId, userId, revokedAt });
    }
    return revoked;
  }
}
