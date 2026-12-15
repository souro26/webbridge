import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface PairedDeviceRecord {
  deviceId: string;
  userId: string;
  publicKeyPem: string;
  deviceName?: string;
  pairedAt: string;
  revokedAt: string | null;
}

export interface PairingRequestRecord {
  pairingCode: string;
  deviceId: string;
  publicKeyPem: string;
  deviceName?: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  approvedByUserId: string | null;
}

export interface OAuthClientRecord {
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'private_key_jwt';
  jwksUri?: string;
  jwks?: Array<Record<string, unknown>>;
  tokenEndpointAuthSigningAlg?: string;
  createdAt: string;
}

export interface OAuthAuthCodeRecord {
  codeHash: string;
  clientId: string;
  userId: string;
  deviceId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  expiresAt: string;
  usedAt: string | null;
}

export interface OAuthRefreshTokenRecord {
  tokenHash: string;
  familyId: string;
  clientId: string;
  userId: string;
  deviceId: string;
  resource: string;
  scope: string;
  expiresAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
}

export interface OidcLoginTransactionRecord {
  state: string;
  txSecretHash: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  expiresAt: string;
  consumedAt: string | null;
}

export interface GatewaySessionRecord {
  sessionHash: string;
  userId: string;
  issuer: string;
  subject: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface ExternalIdentityRecord {
  issuer: string;
  subject: string;
  userId: string;
  createdAt: string;
  lastLoginAt: string;
}

/**
 * Persistent control-plane metadata store.
 * PRIVACY INVARIANT: Must ONLY store user/device identity references, public keys,
 * pairing/revocation state, and OAuth metadata — NEVER user memories, profiles,
 * webpage content, screenshots, or MCP tool payloads.
 */
export interface ControlPlaneStore {
  createPairingRequest(record: PairingRequestRecord): Promise<void>;
  getPairingRequest(pairingCode: string): Promise<PairingRequestRecord | null>;
  consumePairingRequest(
    pairingCode: string,
    approvedByUserId: string,
    consumedAt: string,
  ): Promise<boolean>;

  upsertPairedDevice(device: PairedDeviceRecord): Promise<void>;
  getDevice(deviceId: string): Promise<PairedDeviceRecord | null>;
  listDevicesByUser(userId: string): Promise<PairedDeviceRecord[]>;
  revokeDevice(deviceId: string, userId: string, revokedAt: string): Promise<boolean>;

  saveOAuthClient(client: OAuthClientRecord): Promise<void>;
  getOAuthClient(clientId: string): Promise<OAuthClientRecord | null>;

  saveAuthCode(record: OAuthAuthCodeRecord): Promise<void>;
  consumeAuthCode(codeHash: string, usedAt: string): Promise<OAuthAuthCodeRecord | null>;

  saveRefreshToken(record: OAuthRefreshTokenRecord): Promise<void>;
  getRefreshToken(tokenHash: string): Promise<OAuthRefreshTokenRecord | null>;
  markRefreshTokenRotated(tokenHash: string, rotatedAt: string): Promise<boolean>;
  revokeRefreshTokenFamily(familyId: string, revokedAt: string): Promise<void>;
  revokeRefreshToken(tokenHash: string, revokedAt: string): Promise<void>;

  revokeAccessToken(jti: string, expiresAt: string): Promise<void>;
  isAccessTokenRevoked(jti: string): Promise<boolean>;

  resolveOrCreateExternalIdentity(
    issuer: string,
    subject: string,
    nowIso: string,
  ): Promise<ExternalIdentityRecord>;
  getExternalIdentity(issuer: string, subject: string): Promise<ExternalIdentityRecord | null>;

  saveOidcLoginTransaction(record: OidcLoginTransactionRecord): Promise<void>;
  getOidcLoginTransaction(state: string): Promise<OidcLoginTransactionRecord | null>;
  consumeOidcLoginTransaction(
    state: string,
    consumedAt: string,
  ): Promise<OidcLoginTransactionRecord | null>;

  createGatewaySession(record: GatewaySessionRecord): Promise<void>;
  getGatewaySession(sessionHash: string): Promise<GatewaySessionRecord | null>;
  revokeGatewaySession(sessionHash: string, revokedAt: string): Promise<boolean>;
  revokeGatewaySessionsByUser(userId: string, revokedAt: string): Promise<void>;

  close(): Promise<void>;
}

export class InMemoryControlPlaneStore implements ControlPlaneStore {
  private readonly pairingRequests = new Map<string, PairingRequestRecord>();
  private readonly devices = new Map<string, PairedDeviceRecord>();
  private readonly oauthClients = new Map<string, OAuthClientRecord>();
  private readonly authCodes = new Map<string, OAuthAuthCodeRecord>();
  private readonly refreshTokens = new Map<string, OAuthRefreshTokenRecord>();
  private readonly revokedJtis = new Map<string, string>();
  private readonly externalIdentities = new Map<string, ExternalIdentityRecord>();
  private readonly oidcTransactions = new Map<string, OidcLoginTransactionRecord>();
  private readonly gatewaySessions = new Map<string, GatewaySessionRecord>();

  private assertOpen(): void {
    // InMemoryControlPlaneStore remains usable in tests; only SqliteControlPlaneStore guards native DB handle.
  }

  async createPairingRequest(record: PairingRequestRecord): Promise<void> {
    this.assertOpen();
    this.pairingRequests.set(record.pairingCode, { ...record });
  }

  async getPairingRequest(pairingCode: string): Promise<PairingRequestRecord | null> {
    this.assertOpen();
    const found = this.pairingRequests.get(pairingCode);
    return found ? { ...found } : null;
  }

  async consumePairingRequest(
    pairingCode: string,
    approvedByUserId: string,
    consumedAt: string,
  ): Promise<boolean> {
    this.assertOpen();
    const existing = this.pairingRequests.get(pairingCode);
    if (!existing || existing.consumedAt !== null) return false;
    this.pairingRequests.set(pairingCode, {
      ...existing,
      consumedAt,
      approvedByUserId,
    });
    return true;
  }

  async upsertPairedDevice(device: PairedDeviceRecord): Promise<void> {
    this.assertOpen();
    this.devices.set(device.deviceId, { ...device });
  }

  async getDevice(deviceId: string): Promise<PairedDeviceRecord | null> {
    this.assertOpen();
    const found = this.devices.get(deviceId);
    return found ? { ...found } : null;
  }

  async listDevicesByUser(userId: string): Promise<PairedDeviceRecord[]> {
    this.assertOpen();
    return Array.from(this.devices.values())
      .filter((d) => d.userId === userId)
      .map((d) => ({ ...d }));
  }

  async revokeDevice(deviceId: string, userId: string, revokedAt: string): Promise<boolean> {
    this.assertOpen();
    const existing = this.devices.get(deviceId);
    if (!existing || existing.userId !== userId) return false;
    this.devices.set(deviceId, { ...existing, revokedAt });
    return true;
  }

  async saveOAuthClient(client: OAuthClientRecord): Promise<void> {
    this.assertOpen();
    this.oauthClients.set(client.clientId, {
      ...client,
      redirectUris: [...client.redirectUris],
      grantTypes: [...client.grantTypes],
      responseTypes: [...client.responseTypes],
    });
  }

  async getOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    this.assertOpen();
    const found = this.oauthClients.get(clientId);
    return found
      ? {
          ...found,
          redirectUris: [...found.redirectUris],
          grantTypes: [...found.grantTypes],
          responseTypes: [...found.responseTypes],
        }
      : null;
  }

  async saveAuthCode(record: OAuthAuthCodeRecord): Promise<void> {
    this.assertOpen();
    this.authCodes.set(record.codeHash, { ...record });
  }

  async consumeAuthCode(codeHash: string, usedAt: string): Promise<OAuthAuthCodeRecord | null> {
    this.assertOpen();
    const existing = this.authCodes.get(codeHash);
    if (!existing || existing.usedAt !== null) return null;
    this.authCodes.set(codeHash, { ...existing, usedAt });
    return { ...existing };
  }

  async saveRefreshToken(record: OAuthRefreshTokenRecord): Promise<void> {
    this.assertOpen();
    this.refreshTokens.set(record.tokenHash, { ...record });
  }

  async getRefreshToken(tokenHash: string): Promise<OAuthRefreshTokenRecord | null> {
    this.assertOpen();
    const found = this.refreshTokens.get(tokenHash);
    return found ? { ...found } : null;
  }

  async markRefreshTokenRotated(tokenHash: string, rotatedAt: string): Promise<boolean> {
    this.assertOpen();
    const existing = this.refreshTokens.get(tokenHash);
    if (!existing || existing.rotatedAt !== null || existing.revokedAt !== null) return false;
    this.refreshTokens.set(tokenHash, { ...existing, rotatedAt });
    return true;
  }

  async revokeRefreshTokenFamily(familyId: string, revokedAt: string): Promise<void> {
    this.assertOpen();
    for (const [hash, record] of this.refreshTokens.entries()) {
      if (record.familyId === familyId && record.revokedAt === null) {
        this.refreshTokens.set(hash, { ...record, revokedAt });
      }
    }
  }

  async revokeRefreshToken(tokenHash: string, revokedAt: string): Promise<void> {
    this.assertOpen();
    const existing = this.refreshTokens.get(tokenHash);
    if (existing && existing.revokedAt === null) {
      this.refreshTokens.set(tokenHash, { ...existing, revokedAt });
    }
  }

  async revokeAccessToken(jti: string, expiresAt: string): Promise<void> {
    this.assertOpen();
    this.revokedJtis.set(jti, expiresAt);
  }

  async isAccessTokenRevoked(jti: string): Promise<boolean> {
    this.assertOpen();
    return this.revokedJtis.has(jti);
  }

  async resolveOrCreateExternalIdentity(
    issuer: string,
    subject: string,
    nowIso: string,
  ): Promise<ExternalIdentityRecord> {
    const key = `${issuer}\0${subject}`;
    const existing = this.externalIdentities.get(key);
    if (existing) {
      const updated = { ...existing, lastLoginAt: nowIso };
      this.externalIdentities.set(key, updated);
      return { ...updated };
    }
    const userId = `usr_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24)}`;
    for (const other of this.externalIdentities.values()) {
      if (other.userId === userId) {
        throw new Error('Conflicting external identity mapping');
      }
    }
    const created: ExternalIdentityRecord = {
      issuer,
      subject,
      userId,
      createdAt: nowIso,
      lastLoginAt: nowIso,
    };
    this.externalIdentities.set(key, created);
    return { ...created };
  }

  async getExternalIdentity(
    issuer: string,
    subject: string,
  ): Promise<ExternalIdentityRecord | null> {
    const found = this.externalIdentities.get(`${issuer}\0${subject}`);
    return found ? { ...found } : null;
  }

  async saveOidcLoginTransaction(record: OidcLoginTransactionRecord): Promise<void> {
    this.oidcTransactions.set(record.state, { ...record });
  }

  async getOidcLoginTransaction(state: string): Promise<OidcLoginTransactionRecord | null> {
    const existing = this.oidcTransactions.get(state);
    return existing ? { ...existing } : null;
  }

  async consumeOidcLoginTransaction(
    state: string,
    consumedAt: string,
  ): Promise<OidcLoginTransactionRecord | null> {
    const existing = this.oidcTransactions.get(state);
    if (!existing || existing.consumedAt !== null) return null;
    const updated = { ...existing, consumedAt };
    this.oidcTransactions.set(state, updated);
    return { ...updated };
  }

  async createGatewaySession(record: GatewaySessionRecord): Promise<void> {
    this.gatewaySessions.set(record.sessionHash, { ...record });
  }

  async getGatewaySession(sessionHash: string): Promise<GatewaySessionRecord | null> {
    const found = this.gatewaySessions.get(sessionHash);
    return found ? { ...found } : null;
  }

  async revokeGatewaySession(sessionHash: string, revokedAt: string): Promise<boolean> {
    const existing = this.gatewaySessions.get(sessionHash);
    if (!existing || existing.revokedAt !== null) return false;
    this.gatewaySessions.set(sessionHash, { ...existing, revokedAt });
    return true;
  }

  async revokeGatewaySessionsByUser(userId: string, revokedAt: string): Promise<void> {
    for (const [hash, session] of this.gatewaySessions.entries()) {
      if (session.userId === userId && session.revokedAt === null) {
        this.gatewaySessions.set(hash, { ...session, revokedAt });
      }
    }
  }

  async close(): Promise<void> {
    // No-op for in-memory store.
  }
}

/**
 * Local/single-node SQLite control-plane metadata store.
 * Can be swapped for PostgreSQL without modifying Gateway business logic.
 */
export class SqliteControlPlaneStore implements ControlPlaneStore {
  private readonly db: Database.Database;
  private closed = false;
  private closingPromise: Promise<void> | null = null;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private assertOpen(): void {
    if (this.closed || !this.db.open) {
      throw new Error('SqliteControlPlaneStore is closed');
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pairing_requests (
        pairing_code TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        public_key_pem TEXT NOT NULL,
        device_name TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        approved_by_user_id TEXT
      );

      CREATE TABLE IF NOT EXISTS paired_devices (
        device_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        public_key_pem TEXT NOT NULL,
        device_name TEXT,
        paired_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_paired_devices_user ON paired_devices(user_id);

      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        grant_types_json TEXT NOT NULL,
        response_types_json TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        rotated_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_refresh_family ON oauth_refresh_tokens(family_id);

      CREATE TABLE IF NOT EXISTS revoked_access_tokens (
        jti TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS external_identities (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_login_at TEXT NOT NULL,
        PRIMARY KEY (issuer, subject)
      );

      CREATE TABLE IF NOT EXISTS oidc_login_transactions (
        state TEXT PRIMARY KEY,
        tx_secret_hash TEXT NOT NULL,
        nonce TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        return_to TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS gateway_sessions (
        session_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_sessions_user ON gateway_sessions(user_id);
    `);
  }

  async createPairingRequest(record: PairingRequestRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO pairing_requests (
          pairing_code, device_id, public_key_pem, device_name, created_at, expires_at, consumed_at, approved_by_user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.pairingCode,
        record.deviceId,
        record.publicKeyPem,
        record.deviceName ?? null,
        record.createdAt,
        record.expiresAt,
        record.consumedAt,
        record.approvedByUserId,
      );
  }

  async getPairingRequest(pairingCode: string): Promise<PairingRequestRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM pairing_requests WHERE pairing_code = ?')
      .get(pairingCode) as Record<string, string | null> | undefined;
    if (!row) return null;
    return {
      pairingCode: row.pairing_code as string,
      deviceId: row.device_id as string,
      publicKeyPem: row.public_key_pem as string,
      ...(row.device_name ? { deviceName: row.device_name } : {}),
      createdAt: row.created_at as string,
      expiresAt: row.expires_at as string,
      consumedAt: row.consumed_at ?? null,
      approvedByUserId: row.approved_by_user_id ?? null,
    };
  }

  async consumePairingRequest(
    pairingCode: string,
    approvedByUserId: string,
    consumedAt: string,
  ): Promise<boolean> {
    this.assertOpen();
    const result = this.db
      .prepare(
        `UPDATE pairing_requests
         SET consumed_at = ?, approved_by_user_id = ?
         WHERE pairing_code = ? AND consumed_at IS NULL`,
      )
      .run(consumedAt, approvedByUserId, pairingCode);
    return result.changes > 0;
  }

  async upsertPairedDevice(device: PairedDeviceRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO paired_devices (device_id, user_id, public_key_pem, device_name, paired_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           user_id = excluded.user_id,
           public_key_pem = excluded.public_key_pem,
           device_name = excluded.device_name,
           paired_at = excluded.paired_at,
           revoked_at = excluded.revoked_at`,
      )
      .run(
        device.deviceId,
        device.userId,
        device.publicKeyPem,
        device.deviceName ?? null,
        device.pairedAt,
        device.revokedAt,
      );
  }

  async getDevice(deviceId: string): Promise<PairedDeviceRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM paired_devices WHERE device_id = ?')
      .get(deviceId) as Record<string, string | null> | undefined;
    if (!row) return null;
    return {
      deviceId: row.device_id as string,
      userId: row.user_id as string,
      publicKeyPem: row.public_key_pem as string,
      ...(row.device_name ? { deviceName: row.device_name } : {}),
      pairedAt: row.paired_at as string,
      revokedAt: row.revoked_at ?? null,
    };
  }

  async listDevicesByUser(userId: string): Promise<PairedDeviceRecord[]> {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM paired_devices WHERE user_id = ? ORDER BY paired_at DESC')
      .all(userId) as Array<Record<string, string | null>>;
    return rows.map((row) => ({
      deviceId: row.device_id as string,
      userId: row.user_id as string,
      publicKeyPem: row.public_key_pem as string,
      ...(row.device_name ? { deviceName: row.device_name } : {}),
      pairedAt: row.paired_at as string,
      revokedAt: row.revoked_at ?? null,
    }));
  }

  async revokeDevice(deviceId: string, userId: string, revokedAt: string): Promise<boolean> {
    this.assertOpen();
    const result = this.db
      .prepare('UPDATE paired_devices SET revoked_at = ? WHERE device_id = ? AND user_id = ?')
      .run(revokedAt, deviceId, userId);
    return result.changes > 0;
  }

  async saveOAuthClient(client: OAuthClientRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO oauth_clients (
          client_id, client_secret_hash, client_name, redirect_uris_json,
          grant_types_json, response_types_json, token_endpoint_auth_method, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        client.clientId,
        client.clientSecretHash,
        client.clientName,
        JSON.stringify(client.redirectUris),
        JSON.stringify(client.grantTypes),
        JSON.stringify(client.responseTypes),
        client.tokenEndpointAuthMethod,
        client.createdAt,
      );
  }

  async getOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
      .get(clientId) as Record<string, string | null> | undefined;
    if (!row) return null;
    return {
      clientId: row.client_id as string,
      clientSecretHash: row.client_secret_hash ?? null,
      clientName: row.client_name as string,
      redirectUris: JSON.parse(row.redirect_uris_json as string) as string[],
      grantTypes: JSON.parse(row.grant_types_json as string) as string[],
      responseTypes: JSON.parse(row.response_types_json as string) as string[],
      tokenEndpointAuthMethod: row.token_endpoint_auth_method as 'none' | 'client_secret_post' | 'private_key_jwt',
      createdAt: row.created_at as string,
    };
  }

  async saveAuthCode(record: OAuthAuthCodeRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO oauth_auth_codes (
          code_hash, client_id, user_id, device_id, redirect_uri,
          code_challenge, resource, scope, expires_at, used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.codeHash,
        record.clientId,
        record.userId,
        record.deviceId,
        record.redirectUri,
        record.codeChallenge,
        record.resource,
        record.scope,
        record.expiresAt,
        record.usedAt,
      );
  }

  async consumeAuthCode(codeHash: string, usedAt: string): Promise<OAuthAuthCodeRecord | null> {
    this.assertOpen();
    const txn = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM oauth_auth_codes WHERE code_hash = ? AND used_at IS NULL')
        .get(codeHash) as Record<string, string | null> | undefined;
      if (!row) return null;
      this.db
        .prepare('UPDATE oauth_auth_codes SET used_at = ? WHERE code_hash = ?')
        .run(usedAt, codeHash);
      return {
        codeHash: row.code_hash as string,
        clientId: row.client_id as string,
        userId: row.user_id as string,
        deviceId: row.device_id as string,
        redirectUri: row.redirect_uri as string,
        codeChallenge: row.code_challenge as string,
        resource: row.resource as string,
        scope: row.scope as string,
        expiresAt: row.expires_at as string,
        usedAt,
      };
    });
    return txn();
  }

  async saveRefreshToken(record: OAuthRefreshTokenRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO oauth_refresh_tokens (
          token_hash, family_id, client_id, user_id, device_id,
          resource, scope, expires_at, rotated_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.tokenHash,
        record.familyId,
        record.clientId,
        record.userId,
        record.deviceId,
        record.resource,
        record.scope,
        record.expiresAt,
        record.rotatedAt,
        record.revokedAt,
      );
  }

  async getRefreshToken(tokenHash: string): Promise<OAuthRefreshTokenRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?')
      .get(tokenHash) as Record<string, string | null> | undefined;
    if (!row) return null;
    return {
      tokenHash: row.token_hash as string,
      familyId: row.family_id as string,
      clientId: row.client_id as string,
      userId: row.user_id as string,
      deviceId: row.device_id as string,
      resource: row.resource as string,
      scope: row.scope as string,
      expiresAt: row.expires_at as string,
      rotatedAt: row.rotated_at ?? null,
      revokedAt: row.revoked_at ?? null,
    };
  }

  async markRefreshTokenRotated(tokenHash: string, rotatedAt: string): Promise<boolean> {
    this.assertOpen();
    const result = this.db
      .prepare(
        `UPDATE oauth_refresh_tokens
         SET rotated_at = ?
         WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL`,
      )
      .run(rotatedAt, tokenHash);
    return result.changes > 0;
  }

  async revokeRefreshTokenFamily(familyId: string, revokedAt: string): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        'UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
      )
      .run(revokedAt, familyId);
  }

  async revokeRefreshToken(tokenHash: string, revokedAt: string): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        'UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      )
      .run(revokedAt, tokenHash);
  }

  async revokeAccessToken(jti: string, expiresAt: string): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        'INSERT OR REPLACE INTO revoked_access_tokens (jti, expires_at) VALUES (?, ?)',
      )
      .run(jti, expiresAt);
  }

  async isAccessTokenRevoked(jti: string): Promise<boolean> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT 1 FROM revoked_access_tokens WHERE jti = ?')
      .get(jti);
    return row !== undefined;
  }

  async resolveOrCreateExternalIdentity(
    issuer: string,
    subject: string,
    nowIso: string,
  ): Promise<ExternalIdentityRecord> {
    this.assertOpen();
    const txn = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM external_identities WHERE issuer = ? AND subject = ?')
        .get(issuer, subject) as Record<string, string> | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE external_identities SET last_login_at = ? WHERE issuer = ? AND subject = ?')
          .run(nowIso, issuer, subject);
        return {
          issuer: existing.issuer as string,
          subject: existing.subject as string,
          userId: existing.user_id as string,
          createdAt: existing.created_at as string,
          lastLoginAt: nowIso,
        };
      }
      const userId = `usr_${createHash('sha256').update(`${issuer}\0${subject}`, 'utf8').digest('hex').slice(0, 24)}`;
      this.db
        .prepare(
          `INSERT INTO external_identities (issuer, subject, user_id, created_at, last_login_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(issuer, subject, userId, nowIso, nowIso);
      return {
        issuer,
        subject,
        userId,
        createdAt: nowIso,
        lastLoginAt: nowIso,
      };
    });
    return txn();
  }

  async getExternalIdentity(
    issuer: string,
    subject: string,
  ): Promise<ExternalIdentityRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM external_identities WHERE issuer = ? AND subject = ?')
      .get(issuer, subject) as Record<string, string> | undefined;
    if (!row) return null;
    return {
      issuer: row.issuer as string,
      subject: row.subject as string,
      userId: row.user_id as string,
      createdAt: row.created_at as string,
      lastLoginAt: row.last_login_at as string,
    };
  }

  async saveOidcLoginTransaction(record: OidcLoginTransactionRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO oidc_login_transactions (
          state, tx_secret_hash, nonce, code_verifier, return_to, expires_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.state,
        record.txSecretHash,
        record.nonce,
        record.codeVerifier,
        record.returnTo,
        record.expiresAt,
        record.consumedAt,
      );
  }

  async getOidcLoginTransaction(state: string): Promise<OidcLoginTransactionRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM oidc_login_transactions WHERE state = ?')
      .get(state) as Record<string, string | null> | undefined;
    if (!row) return null;
    return {
      state: row.state as string,
      txSecretHash: row.tx_secret_hash as string,
      nonce: row.nonce as string,
      codeVerifier: row.code_verifier as string,
      returnTo: row.return_to as string,
      expiresAt: row.expires_at as string,
      consumedAt: row.consumed_at ?? null,
    };
  }

  async consumeOidcLoginTransaction(
    state: string,
    consumedAt: string,
  ): Promise<OidcLoginTransactionRecord | null> {
    this.assertOpen();
    const txn = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM oidc_login_transactions WHERE state = ? AND consumed_at IS NULL')
        .get(state) as Record<string, string | null> | undefined;
      if (!row) return null;
      this.db
        .prepare('UPDATE oidc_login_transactions SET consumed_at = ? WHERE state = ?')
        .run(consumedAt, state);
      return {
        state: row.state as string,
        txSecretHash: row.tx_secret_hash as string,
        nonce: row.nonce as string,
        codeVerifier: row.code_verifier as string,
        returnTo: row.return_to as string,
        expiresAt: row.expires_at as string,
        consumedAt,
      };
    });
    return txn();
  }

  async createGatewaySession(record: GatewaySessionRecord): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO gateway_sessions (
          session_hash, user_id, issuer, subject, created_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.sessionHash,
        record.userId,
        record.issuer,
        record.subject,
        record.createdAt,
        record.expiresAt,
        record.revokedAt,
      );
  }

  async getGatewaySession(sessionHash: string): Promise<GatewaySessionRecord | null> {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM gateway_sessions WHERE session_hash = ?')
      .get(sessionHash) as Record<string, string | null> | undefined;
    if (!row) return null;
    return {
      sessionHash: row.session_hash as string,
      userId: row.user_id as string,
      issuer: row.issuer as string,
      subject: row.subject as string,
      createdAt: row.created_at as string,
      expiresAt: row.expires_at as string,
      revokedAt: row.revoked_at ?? null,
    };
  }

  async revokeGatewaySession(sessionHash: string, revokedAt: string): Promise<boolean> {
    this.assertOpen();
    const result = this.db
      .prepare(
        'UPDATE gateway_sessions SET revoked_at = ? WHERE session_hash = ? AND revoked_at IS NULL',
      )
      .run(revokedAt, sessionHash);
    return result.changes > 0;
  }

  async revokeGatewaySessionsByUser(userId: string, revokedAt: string): Promise<void> {
    this.assertOpen();
    this.db
      .prepare(
        'UPDATE gateway_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      )
      .run(revokedAt, userId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      this.closed = true;
      if (this.db.open) {
        this.db.close();
      }
    })();
    return this.closingPromise;
  }
}
