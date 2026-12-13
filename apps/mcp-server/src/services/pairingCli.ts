import os from 'node:os';
import { WebBridgeError } from '@webbridge/shared';
import { toGatewayHttpBaseUrl } from '../config.js';
import {
  type DeviceCredentialStore,
  type DeviceCredentials,
  generateDeviceIdentity,
  type PublicDeviceIdentity,
  toPublicDeviceIdentity,
} from '../transport/deviceAuth.js';

export interface PairingPromptInfo {
  deviceId: string;
  pairingCode: string;
  verificationUri: string;
  expiresAt: string;
}

export interface PairDeviceWithGatewayOptions {
  gatewayUrl: string;
  credentialStore: DeviceCredentialStore;
  deviceId?: string;
  deviceName?: string;
  force?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  onPrompt?: (info: PairingPromptInfo) => void;
}

export async function pairDeviceWithGateway(
  options: PairDeviceWithGatewayOptions,
): Promise<PublicDeviceIdentity> {
  const baseUrl = toGatewayHttpBaseUrl(options.gatewayUrl);
  const existing = await options.credentialStore.load();
  if (existing && !options.force) {
    throw new WebBridgeError(
      'VALIDATION_ERROR',
      `Device is already paired (deviceId=${existing.deviceId}, userId=${existing.userId}). Pass --force to re-pair.`,
    );
  }

  const generated = generateDeviceIdentity('pending-pairing', options.deviceId);
  const deviceName = options.deviceName?.trim() || os.hostname();

  const startRes = await fetch(`${baseUrl}/api/pairing/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: generated.deviceId,
      publicKeyPem: generated.publicKeyPem,
      deviceName,
    }),
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    throw new WebBridgeError(
      'TRANSPORT_ERROR',
      `Gateway pairing start failed (${startRes.status}): ${errText || startRes.statusText}`,
    );
  }

  const startData = (await startRes.json()) as {
    pairingCode: string;
    deviceId: string;
    expiresAt: string;
    verificationUri: string;
  };

  options.onPrompt?.({
    deviceId: startData.deviceId,
    pairingCode: startData.pairingCode,
    verificationUri: startData.verificationUri,
    expiresAt: startData.expiresAt,
  });

  const pollIntervalMs = options.pollIntervalMs ?? 1500;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const pollRes = await fetch(`${baseUrl}/api/pairing/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairingCode: startData.pairingCode,
        deviceId: generated.deviceId,
      }),
    });

    if (!pollRes.ok) {
      const errText = await pollRes.text().catch(() => '');
      throw new WebBridgeError(
        'TRANSPORT_ERROR',
        `Gateway pairing poll failed (${pollRes.status}): ${errText || pollRes.statusText}`,
      );
    }

    const pollData = (await pollRes.json()) as {
      status: 'pending' | 'approved' | 'expired';
      deviceId: string;
      userId?: string;
    };

    if (pollData.status === 'approved' && pollData.userId) {
      const credentials: DeviceCredentials = {
        deviceId: generated.deviceId,
        userId: pollData.userId,
        publicKeyPem: generated.publicKeyPem,
        privateKeyPem: generated.privateKeyPem,
        createdAt: generated.createdAt,
      };
      await options.credentialStore.save(credentials);
      return toPublicDeviceIdentity(credentials);
    }

    if (pollData.status === 'expired') {
      throw new WebBridgeError('TIMEOUT', 'Pairing code expired before approval');
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new WebBridgeError('TIMEOUT', 'Timed out waiting for device pairing approval');
}
