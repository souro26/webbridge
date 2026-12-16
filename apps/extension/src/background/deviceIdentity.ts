export interface ExtensionDeviceIdentity {
  deviceId: string;
  publicKeyPem: string;
  privateKey: CryptoKey;
}

interface StoredIdentityRecord {
  id: 'primary';
  deviceId: string;
  publicKeyPem: string;
  privateKey: CryptoKey;
}

const DB_NAME = 'webbridge-device-identity-v1';
const STORE_NAME = 'identity';

function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open identity IndexedDB'));
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function spkiToPem(spkiBuffer: ArrayBuffer): string {
  const b64 = bytesToBase64(new Uint8Array(spkiBuffer));
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

export async function getOrCreateExtensionIdentity(): Promise<ExtensionDeviceIdentity> {
  const db = await openIdentityDb();
  try {
    const existing = await new Promise<StoredIdentityRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('primary');
      req.onsuccess = () => resolve(req.result as StoredIdentityRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error('Failed to read device identity'));
    });

    if (existing?.deviceId && existing?.publicKeyPem && existing?.privateKey) {
      return {
        deviceId: existing.deviceId,
        publicKeyPem: existing.publicKeyPem,
        privateKey: existing.privateKey,
      };
    }

    const keyPair = (await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      false,
      ['sign', 'verify'],
    )) as CryptoKeyPair;

    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    const publicKeyPem = spkiToPem(spki);
    const deviceId = `ext-${crypto.randomUUID()}`;
    const record: StoredIdentityRecord = {
      id: 'primary',
      deviceId,
      publicKeyPem,
      privateKey: keyPair.privateKey,
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('Failed to persist device identity'));
    });

    return {
      deviceId,
      publicKeyPem,
      privateKey: keyPair.privateKey,
    };
  } finally {
    db.close();
  }
}

export async function signChallengeTranscript(
  privateKey: CryptoKey,
  transcript: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(transcript);
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, bytes);
  return bytesToBase64Url(new Uint8Array(sig));
}
