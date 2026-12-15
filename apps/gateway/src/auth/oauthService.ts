import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify,
  type JsonWebKey,
} from 'node:crypto';
import type { ControlPlaneStore, OAuthClientRecord } from '../store/controlPlaneStore.js';

export const SUPPORTED_SCOPES = ['mcp:tools', 'mcp:devices', 'offline_access'] as const;

export function hasRequiredScope(grantedScope: string, requiredScope: string): boolean {
  if (!grantedScope || typeof grantedScope !== 'string') return false;
  const scopes = grantedScope.trim().split(/\s+/).filter(Boolean);
  return scopes.includes(requiredScope);
}

export class OAuthError extends Error {
  constructor(
    public readonly errorCode:
      | 'invalid_request'
      | 'invalid_client'
      | 'invalid_grant'
      | 'unauthorized_client'
      | 'unsupported_grant_type'
      | 'invalid_scope'
      | 'access_denied'
      | 'invalid_token',
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

export interface VerifiedAccessToken {
  jti: string;
  userId: string;
  deviceId: string;
  clientId: string;
  scope: string;
  resource: string;
  expiresAtMs: number;
}

export interface RegisterClientInput {
  client_name?: unknown;
  redirect_uris?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
  token_endpoint_auth_method?: unknown;
}

export type ClientMetadataFetcher = (clientIdUrl: string) => Promise<unknown>;

export interface OAuthServiceOptions {
  publicBaseUrl: string;
  tokenSigningSecret: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  authCodeTtlSec: number;
  cimdCacheTtlMs?: number;
  fetchClientMetadata?: ClientMetadataFetcher;
  now?: () => number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function base64UrlEncodeJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function isValidRedirectUri(rawUri: string): boolean {
  if (!rawUri || rawUri.includes('#') || rawUri.includes('*')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }

  if (parsed.protocol === 'https:') {
    return parsed.hostname.length > 0;
  }

  if (parsed.protocol === 'http:') {
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  }

  return false;
}

export function isCimdClientId(clientId: string): boolean {
  if (!clientId || clientId.includes('#') || clientId.includes('*')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(clientId);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.length > 0 &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.pathname.length > 1
  );
}

function isDisallowedCimdHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  return false;
}

async function defaultFetchClientMetadata(clientIdUrl: string): Promise<unknown> {
  const parsed = new URL(clientIdUrl);
  if (isDisallowedCimdHost(parsed.hostname)) {
    throw new OAuthError('invalid_client', 'CIMD host is not permitted');
  }
  const response = await fetch(clientIdUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new OAuthError('invalid_client', `Failed to fetch CIMD metadata (${response.status})`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
    throw new OAuthError('invalid_client', 'CIMD metadata document exceeds maximum size');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OAuthError('invalid_client', 'CIMD metadata document is not valid JSON');
  }
}

export class OAuthService {
  private readonly now: () => number;
  private readonly cimdCacheTtlMs: number;
  private readonly fetchClientMetadata: ClientMetadataFetcher;
  private readonly cimdCache = new Map<string, { record: OAuthClientRecord; expiresAtMs: number }>();
  public readonly mcpResourceUrl: string;

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly options: OAuthServiceOptions,
  ) {
    this.now = options.now ?? (() => Date.now());
    this.cimdCacheTtlMs = options.cimdCacheTtlMs ?? 5 * 60 * 1000;
    this.fetchClientMetadata = options.fetchClientMetadata ?? defaultFetchClientMetadata;
    this.mcpResourceUrl = `${options.publicBaseUrl}/mcp`;
  }

  getProtectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.mcpResourceUrl,
      authorization_servers: [this.options.publicBaseUrl],
      scopes_supported: [...SUPPORTED_SCOPES],
      bearer_methods_supported: ['header'],
    };
  }

  getAuthorizationServerMetadata(): Record<string, unknown> {
    const base = this.options.publicBaseUrl;
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'private_key_jwt'],
      token_endpoint_auth_signing_alg_values_supported: ['RS256', 'ES256', 'EdDSA'],
      client_id_metadata_document_supported: true,
      scopes_supported: [...SUPPORTED_SCOPES],
    };
  }

  async registerClient(input: RegisterClientInput): Promise<Record<string, unknown>> {
    if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
      throw new OAuthError('invalid_request', 'redirect_uris must be a non-empty array');
    }

    const redirectUris: string[] = [];
    for (const uri of input.redirect_uris) {
      if (typeof uri !== 'string' || !isValidRedirectUri(uri)) {
        throw new OAuthError(
          'invalid_request',
          'Each redirect_uri must be a valid https:// or localhost http:// URI without fragments',
        );
      }
      redirectUris.push(uri);
    }

    const authMethod =
      input.token_endpoint_auth_method === 'client_secret_post' ? 'client_secret_post' : 'none';
    const clientName =
      typeof input.client_name === 'string' && input.client_name.trim().length > 0
        ? input.client_name.trim().slice(0, 128)
        : 'MCP Client';

    const clientId = `wb_client_${randomBytes(12).toString('hex')}`;
    const rawSecret =
      authMethod === 'client_secret_post' ? randomBytes(24).toString('base64url') : null;

    const record: OAuthClientRecord = {
      clientId,
      clientSecretHash: rawSecret ? sha256Hex(rawSecret) : null,
      clientName,
      redirectUris,
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      tokenEndpointAuthMethod: authMethod,
      createdAt: new Date(this.now()).toISOString(),
    };

    await this.store.saveOAuthClient(record);

    return {
      client_id: clientId,
      ...(rawSecret ? { client_secret: rawSecret } : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: record.grantTypes,
      response_types: record.responseTypes,
      token_endpoint_auth_method: authMethod,
    };
  }

  async validateAuthorizationRequest(params: {
    responseType?: string;
    clientId?: string;
    redirectUri?: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
    state?: string;
    scope?: string;
    resource?: string;
  }): Promise<{
    client: OAuthClientRecord;
    redirectUri: string;
    codeChallenge: string;
    state: string;
    scope: string;
    resource: string;
  }> {
    if (params.responseType !== 'code') {
      throw new OAuthError('invalid_request', 'response_type must be "code"');
    }
    if (!params.clientId) {
      throw new OAuthError('invalid_request', 'client_id is required');
    }

    const client = await this.resolveClient(params.clientId, 400);

    if (!params.redirectUri || !client.redirectUris.includes(params.redirectUri)) {
      throw new OAuthError('invalid_request', 'redirect_uri does not match registered URIs');
    }

    if (params.codeChallengeMethod !== 'S256' || !params.codeChallenge) {
      throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }

    if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.codeChallenge)) {
      throw new OAuthError('invalid_request', 'Invalid code_challenge format');
    }

    if (!params.state || params.state.trim().length === 0) {
      throw new OAuthError('invalid_request', 'state parameter is required for CSRF protection');
    }

    const requestedScopes = (params.scope?.trim() || 'mcp:tools')
      .split(/\s+/)
      .filter(Boolean);
    for (const s of requestedScopes) {
      if (!(SUPPORTED_SCOPES as readonly string[]).includes(s)) {
        throw new OAuthError('invalid_scope', `Unsupported scope: ${s}`);
      }
    }

    const resource = params.resource?.trim() || this.mcpResourceUrl;
    if (resource !== this.mcpResourceUrl) {
      throw new OAuthError('invalid_request', 'Invalid resource audience');
    }

    return {
      client,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scope: requestedScopes.join(' '),
      resource,
    };
  }

  async issueAuthorizationCode(params: {
    clientId: string;
    userId: string;
    deviceId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    scope: string;
  }): Promise<string> {
    const device = await this.store.getDevice(params.deviceId);
    if (!device || device.userId !== params.userId || device.revokedAt !== null) {
      throw new OAuthError('access_denied', 'Selected device is not paired or is revoked', 403);
    }

    const code = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + this.options.authCodeTtlSec * 1000).toISOString();

    await this.store.saveAuthCode({
      codeHash: sha256Hex(code),
      clientId: params.clientId,
      userId: params.userId,
      deviceId: params.deviceId,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      resource: params.resource,
      scope: params.scope,
      expiresAt,
      usedAt: null,
    });

    return code;
  }

  async exchangeAuthorizationCode(params: {
    code?: string;
    clientId?: string;
    clientSecret?: string;
    clientAssertionType?: string;
    clientAssertion?: string;
    redirectUri?: string;
    codeVerifier?: string;
    resource?: string;
  }): Promise<{
    access_token: string;
    token_type: 'Bearer';
    expires_in: number;
    refresh_token: string;
    scope: string;
  }> {
    if (!params.code || !params.redirectUri || !params.codeVerifier) {
      throw new OAuthError('invalid_request', 'Missing required token parameters');
    }

    const client = await this.authenticateClient(
      params.clientId,
      params.clientSecret,
      params.clientAssertionType,
      params.clientAssertion,
    );
    const nowIso = new Date(this.now()).toISOString();
    const record = await this.store.consumeAuthCode(sha256Hex(params.code), nowIso);

    if (!record) {
      throw new OAuthError('invalid_grant', 'Authorization code is invalid or already used');
    }
    if (this.now() >= Date.parse(record.expiresAt)) {
      throw new OAuthError('invalid_grant', 'Authorization code has expired');
    }
    if (record.clientId !== client.clientId || record.redirectUri !== params.redirectUri) {
      throw new OAuthError('invalid_grant', 'Authorization code binding mismatch');
    }
    if (params.resource && params.resource !== record.resource) {
      throw new OAuthError('invalid_grant', 'Resource audience mismatch');
    }

    const computedChallenge = sha256Base64Url(params.codeVerifier);
    if (!safeEqual(computedChallenge, record.codeChallenge)) {
      throw new OAuthError('invalid_grant', 'Invalid PKCE code_verifier');
    }

    const device = await this.store.getDevice(record.deviceId);
    if (!device || device.userId !== record.userId || device.revokedAt !== null) {
      throw new OAuthError('invalid_grant', 'Paired device is revoked or missing');
    }

    return this.issueTokenPair({
      familyId: randomUUID(),
      clientId: client.clientId,
      userId: record.userId,
      deviceId: record.deviceId,
      resource: record.resource,
      scope: record.scope,
    });
  }

  async refreshAccessToken(params: {
    refreshToken?: string;
    clientId?: string;
    clientSecret?: string;
    clientAssertionType?: string;
    clientAssertion?: string;
    resource?: string;
  }): Promise<{
    access_token: string;
    token_type: 'Bearer';
    expires_in: number;
    refresh_token: string;
    scope: string;
  }> {
    if (!params.refreshToken) {
      throw new OAuthError('invalid_request', 'refresh_token is required');
    }

    const client = await this.authenticateClient(
      params.clientId,
      params.clientSecret,
      params.clientAssertionType,
      params.clientAssertion,
    );
    const tokenHash = sha256Hex(params.refreshToken);
    const existing = await this.store.getRefreshToken(tokenHash);

    if (!existing) {
      throw new OAuthError('invalid_grant', 'Invalid refresh token');
    }

    const nowIso = new Date(this.now()).toISOString();
    if (existing.rotatedAt !== null) {
      // Refresh token reuse detected -> revoke entire token family immediately.
      await this.store.revokeRefreshTokenFamily(existing.familyId, nowIso);
      throw new OAuthError('invalid_grant', 'Refresh token reuse detected; family revoked');
    }

    if (existing.revokedAt !== null || this.now() >= Date.parse(existing.expiresAt)) {
      throw new OAuthError('invalid_grant', 'Refresh token is expired or revoked');
    }

    if (existing.clientId !== client.clientId) {
      throw new OAuthError('invalid_grant', 'Refresh token client mismatch');
    }

    if (params.resource && params.resource !== existing.resource) {
      throw new OAuthError('invalid_grant', 'Resource audience mismatch');
    }

    const device = await this.store.getDevice(existing.deviceId);
    if (!device || device.userId !== existing.userId || device.revokedAt !== null) {
      throw new OAuthError('invalid_grant', 'Paired device is revoked or missing');
    }

    const marked = await this.store.markRefreshTokenRotated(tokenHash, nowIso);
    if (!marked) {
      await this.store.revokeRefreshTokenFamily(existing.familyId, nowIso);
      throw new OAuthError('invalid_grant', 'Refresh token already rotated');
    }

    return this.issueTokenPair({
      familyId: existing.familyId,
      clientId: client.clientId,
      userId: existing.userId,
      deviceId: existing.deviceId,
      resource: existing.resource,
      scope: existing.scope,
    });
  }

  async revokeToken(params: {
    token?: string;
    clientId?: string;
    clientSecret?: string;
    clientAssertionType?: string;
    clientAssertion?: string;
  }): Promise<void> {
    if (!params.token) {
      throw new OAuthError('invalid_request', 'token is required');
    }
    if (params.clientId || params.clientAssertion) {
      await this.authenticateClient(
        params.clientId,
        params.clientSecret,
        params.clientAssertionType,
        params.clientAssertion,
      );
    }

    const nowIso = new Date(this.now()).toISOString();
    const tokenHash = sha256Hex(params.token);
    const refreshRecord = await this.store.getRefreshToken(tokenHash);
    if (refreshRecord) {
      await this.store.revokeRefreshTokenFamily(refreshRecord.familyId, nowIso);
      return;
    }

    try {
      const verified = this.parseAndVerifyJwt(params.token, false);
      await this.store.revokeAccessToken(
        verified.jti,
        new Date(verified.expiresAtMs).toISOString(),
      );
    } catch {
      // RFC 7009: invalid/unknown tokens succeed silently on revocation endpoint.
    }
  }

  async verifyAccessToken(token: string): Promise<VerifiedAccessToken> {
    const verified = this.parseAndVerifyJwt(token, true);
    if (await this.store.isAccessTokenRevoked(verified.jti)) {
      throw new OAuthError('invalid_token', 'Access token has been revoked', 401);
    }

    const device = await this.store.getDevice(verified.deviceId);
    if (!device || device.userId !== verified.userId || device.revokedAt !== null) {
      throw new OAuthError('invalid_token', 'Paired device is revoked or unknown', 401);
    }

    return verified;
  }

  private async resolveClient(clientId: string, errorStatus = 401): Promise<OAuthClientRecord> {
    const stored = await this.store.getOAuthClient(clientId);
    if (stored) {
      return stored;
    }
    if (!isCimdClientId(clientId)) {
      throw new OAuthError('invalid_client', 'Unknown client_id', errorStatus);
    }

    const cached = this.cimdCache.get(clientId);
    if (cached && this.now() < cached.expiresAtMs) {
      return cached.record;
    }

    let rawDoc: unknown;
    try {
      rawDoc = await this.fetchClientMetadata(clientId);
    } catch (err) {
      if (err instanceof OAuthError) {
        throw new OAuthError(err.errorCode, err.message, errorStatus);
      }
      throw new OAuthError('invalid_client', 'Failed to resolve CIMD client metadata', errorStatus);
    }

    const record = this.validateCimdDocument(clientId, rawDoc, errorStatus);
    if (this.cimdCache.size >= 500) {
      const oldest = this.cimdCache.keys().next().value;
      if (oldest !== undefined) this.cimdCache.delete(oldest);
    }
    this.cimdCache.set(clientId, {
      record,
      expiresAtMs: this.now() + this.cimdCacheTtlMs,
    });
    return record;
  }

  private validateCimdDocument(
    expectedClientId: string,
    rawDoc: unknown,
    errorStatus: number,
  ): OAuthClientRecord {
    if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
      throw new OAuthError('invalid_client', 'CIMD metadata must be a JSON object', errorStatus);
    }
    const doc = rawDoc as Record<string, unknown>;
    if (doc.client_id !== expectedClientId) {
      throw new OAuthError('invalid_client', 'CIMD client_id does not match URL', errorStatus);
    }
    if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
      throw new OAuthError('invalid_client', 'CIMD redirect_uris must be a non-empty array', errorStatus);
    }
    const redirectUris: string[] = [];
    for (const uri of doc.redirect_uris) {
      if (typeof uri !== 'string' || !isValidRedirectUri(uri) || !uri.startsWith('https://')) {
        throw new OAuthError(
          'invalid_client',
          'CIMD redirect_uris must be valid https:// URIs without fragments or wildcards',
          errorStatus,
        );
      }
      redirectUris.push(uri);
    }

    const authMethod = doc.token_endpoint_auth_method ?? 'none';
    if (authMethod !== 'none' && authMethod !== 'private_key_jwt') {
      throw new OAuthError(
        'invalid_client',
        'CIMD clients only support token_endpoint_auth_method="none" or "private_key_jwt"',
        errorStatus,
      );
    }

    let jwksUri: string | undefined;
    let inlineJwks: Array<Record<string, unknown>> | undefined;
    if (authMethod === 'private_key_jwt') {
      if (typeof doc.jwks_uri === 'string') {
        if (!isValidRedirectUri(doc.jwks_uri) || !doc.jwks_uri.startsWith('https://')) {
          throw new OAuthError('invalid_client', 'CIMD jwks_uri must be a valid https:// URL', errorStatus);
        }
        jwksUri = doc.jwks_uri;
      } else if (
        doc.jwks &&
        typeof doc.jwks === 'object' &&
        !Array.isArray(doc.jwks) &&
        Array.isArray((doc.jwks as { keys?: unknown }).keys)
      ) {
        inlineJwks = (doc.jwks as { keys: Array<Record<string, unknown>> }).keys;
      } else {
        throw new OAuthError(
          'invalid_client',
          'CIMD private_key_jwt client must provide jwks_uri or jwks',
          errorStatus,
        );
      }
    }

    if (
      doc.grant_types !== undefined &&
      (!Array.isArray(doc.grant_types) || !doc.grant_types.includes('authorization_code'))
    ) {
      throw new OAuthError('invalid_client', 'CIMD grant_types must include authorization_code', errorStatus);
    }
    if (
      doc.response_types !== undefined &&
      (!Array.isArray(doc.response_types) || !doc.response_types.includes('code'))
    ) {
      throw new OAuthError('invalid_client', 'CIMD response_types must include code', errorStatus);
    }

    const fallbackName = new URL(expectedClientId).hostname;
    const clientName =
      typeof doc.client_name === 'string' && doc.client_name.trim().length > 0
        ? doc.client_name.trim().slice(0, 128)
        : fallbackName;

    return {
      clientId: expectedClientId,
      clientSecretHash: null,
      clientName,
      redirectUris,
      grantTypes: Array.isArray(doc.grant_types)
        ? doc.grant_types.filter((g): g is string => typeof g === 'string')
        : ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      tokenEndpointAuthMethod: authMethod,
      ...(jwksUri ? { jwksUri } : {}),
      ...(inlineJwks ? { jwks: inlineJwks } : {}),
      ...(typeof doc.token_endpoint_auth_signing_alg === 'string'
        ? { tokenEndpointAuthSigningAlg: doc.token_endpoint_auth_signing_alg }
        : {}),
      createdAt: new Date(this.now()).toISOString(),
    };
  }

  private async authenticateClient(
    clientId: string | undefined,
    clientSecret?: string,
    clientAssertionType?: string,
    clientAssertion?: string,
  ): Promise<OAuthClientRecord> {
    let resolvedClientId = clientId?.trim() || '';
    if (
      !resolvedClientId &&
      clientAssertionType === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' &&
      clientAssertion
    ) {
      const parts = clientAssertion.split('.');
      if (parts.length === 3) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
            sub?: unknown;
          };
          if (typeof payload.sub === 'string' && payload.sub.trim()) {
            resolvedClientId = payload.sub.trim();
          }
        } catch {
          // Will fail below as invalid_client
        }
      }
    }

    if (!resolvedClientId) {
      throw new OAuthError('invalid_client', 'client_id is required', 401);
    }

    const client = await this.resolveClient(resolvedClientId, 401);
    if (client.tokenEndpointAuthMethod === 'client_secret_post') {
      if (!clientSecret || !client.clientSecretHash) {
        throw new OAuthError('invalid_client', 'Client secret required', 401);
      }
      if (!safeEqual(sha256Hex(clientSecret), client.clientSecretHash)) {
        throw new OAuthError('invalid_client', 'Invalid client secret', 401);
      }
    } else if (client.tokenEndpointAuthMethod === 'private_key_jwt') {
      if (
        clientAssertionType !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' ||
        !clientAssertion
      ) {
        throw new OAuthError('invalid_client', 'Valid private_key_jwt client_assertion is required', 401);
      }
      await this.verifyClientAssertion(client, clientAssertion);
    }
    return client;
  }

  private async verifyClientAssertion(client: OAuthClientRecord, assertion: string): Promise<void> {
    const parts = assertion.split('.');
    if (parts.length !== 3) {
      throw new OAuthError('invalid_client', 'Malformed client_assertion JWT', 401);
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new OAuthError('invalid_client', 'Invalid client_assertion encoding', 401);
    }

    const algMap = new Map<string, string | null>([
      ['RS256', 'RSA-SHA256'],
      ['RS384', 'RSA-SHA384'],
      ['RS512', 'RSA-SHA512'],
      ['ES256', 'SHA256'],
      ['ES384', 'SHA384'],
      ['ES512', 'SHA512'],
      ['EdDSA', null],
    ]);
    const alg = typeof header.alg === 'string' ? header.alg : '';
    if (!algMap.has(alg)) {
      throw new OAuthError('invalid_client', 'Unsupported client_assertion signing algorithm', 401);
    }
    if (client.tokenEndpointAuthSigningAlg && alg !== client.tokenEndpointAuthSigningAlg) {
      throw new OAuthError('invalid_client', 'client_assertion alg does not match client metadata', 401);
    }

    let jwkList: Array<Record<string, unknown>> = client.jwks ?? [];
    if (client.jwksUri) {
      let rawJwks: unknown;
      try {
        rawJwks = await this.fetchClientMetadata(client.jwksUri);
      } catch {
        throw new OAuthError('invalid_client', 'Failed to fetch client jwks_uri', 401);
      }
      if (
        !rawJwks ||
        typeof rawJwks !== 'object' ||
        !Array.isArray((rawJwks as { keys?: unknown }).keys)
      ) {
        throw new OAuthError('invalid_client', 'Invalid client JWKS document', 401);
      }
      jwkList = (rawJwks as { keys: Array<Record<string, unknown>> }).keys;
    }

    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    const candidates = kid ? jwkList.filter((k) => k.kid === kid) : jwkList;
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = Buffer.from(sigB64, 'base64url');
    const hashAlg = algMap.get(alg) ?? null;

    let verified = false;
    for (const rawJwk of candidates) {
      if (typeof rawJwk.use === 'string' && rawJwk.use !== 'sig') continue;
      if (typeof rawJwk.alg === 'string' && rawJwk.alg !== alg) continue;
      try {
        const keyObj = createPublicKey({ key: rawJwk as JsonWebKey, format: 'jwk' });
        const ok = verify(
          hashAlg,
          signingInput,
          alg.startsWith('ES') ? { key: keyObj, dsaEncoding: 'ieee-p1363' } : keyObj,
          signature,
        );
        if (ok) {
          verified = true;
          break;
        }
      } catch {
        // Try next candidate
      }
    }
    if (!verified) {
      throw new OAuthError('invalid_client', 'Invalid client_assertion signature', 401);
    }

    if (claims.iss !== client.clientId || claims.sub !== client.clientId) {
      throw new OAuthError('invalid_client', 'client_assertion iss/sub mismatch', 401);
    }
    const tokenEndpoint = `${this.options.publicBaseUrl}/oauth/token`;
    const validAudiences = new Set([tokenEndpoint, this.options.publicBaseUrl]);
    const audOk =
      (typeof claims.aud === 'string' && validAudiences.has(claims.aud)) ||
      (Array.isArray(claims.aud) && claims.aud.some((a) => typeof a === 'string' && validAudiences.has(a)));
    if (!audOk) {
      throw new OAuthError('invalid_client', 'client_assertion audience mismatch', 401);
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || nowSec >= claims.exp + 30) {
      throw new OAuthError('invalid_client', 'client_assertion has expired', 401);
    }
    if (typeof claims.nbf === 'number' && (!Number.isFinite(claims.nbf) || nowSec + 30 < claims.nbf)) {
      throw new OAuthError('invalid_client', 'client_assertion is not yet valid', 401);
    }
  }

  private async issueTokenPair(params: {
    familyId: string;
    clientId: string;
    userId: string;
    deviceId: string;
    resource: string;
    scope: string;
  }): Promise<{
    access_token: string;
    token_type: 'Bearer';
    expires_in: number;
    refresh_token: string;
    scope: string;
  }> {
    const nowSec = Math.floor(this.now() / 1000);
    const expSec = nowSec + this.options.accessTokenTtlSec;
    const jti = randomUUID();

    const header = base64UrlEncodeJson({ alg: 'HS256', typ: 'JWT' });
    const payload = base64UrlEncodeJson({
      jti,
      iss: this.options.publicBaseUrl,
      sub: params.userId,
      aud: params.resource,
      client_id: params.clientId,
      device_id: params.deviceId,
      scope: params.scope,
      iat: nowSec,
      exp: expSec,
    });

    const signingInput = `${header}.${payload}`;
    const signature = createHmac('sha256', this.options.tokenSigningSecret)
      .update(signingInput, 'utf8')
      .digest('base64url');

    const accessToken = `${signingInput}.${signature}`;
    const refreshToken = randomBytes(32).toString('base64url');
    const refreshExpiresAt = new Date(
      this.now() + this.options.refreshTokenTtlSec * 1000,
    ).toISOString();

    await this.store.saveRefreshToken({
      tokenHash: sha256Hex(refreshToken),
      familyId: params.familyId,
      clientId: params.clientId,
      userId: params.userId,
      deviceId: params.deviceId,
      resource: params.resource,
      scope: params.scope,
      expiresAt: refreshExpiresAt,
      rotatedAt: null,
      revokedAt: null,
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.options.accessTokenTtlSec,
      refresh_token: refreshToken,
      scope: params.scope,
    };
  }

  private parseAndVerifyJwt(token: string, checkExpiry: boolean): VerifiedAccessToken {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new OAuthError('invalid_token', 'Malformed bearer token', 401);
    }

    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const expectedSig = createHmac('sha256', this.options.tokenSigningSecret)
      .update(`${headerB64}.${payloadB64}`, 'utf8')
      .digest('base64url');

    if (!safeEqual(sigB64, expectedSig)) {
      throw new OAuthError('invalid_token', 'Invalid bearer token signature', 401);
    }

    let claims: Record<string, unknown>;
    try {
      claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      throw new OAuthError('invalid_token', 'Invalid bearer token payload', 401);
    }

    if (
      typeof claims.jti !== 'string' ||
      typeof claims.sub !== 'string' ||
      typeof claims.device_id !== 'string' ||
      typeof claims.client_id !== 'string' ||
      typeof claims.scope !== 'string' ||
      typeof claims.aud !== 'string' ||
      typeof claims.iss !== 'string' ||
      typeof claims.exp !== 'number'
    ) {
      throw new OAuthError('invalid_token', 'Missing required token claims', 401);
    }

    const scopes = claims.scope.trim().split(/\s+/).filter(Boolean);
    if (
      scopes.length === 0 ||
      !scopes.every((s) => (SUPPORTED_SCOPES as readonly string[]).includes(s))
    ) {
      throw new OAuthError('invalid_token', 'Invalid or unsupported token scope', 401);
    }

    if (claims.iss !== this.options.publicBaseUrl || claims.aud !== this.mcpResourceUrl) {
      throw new OAuthError('invalid_token', 'Token issuer or audience mismatch', 401);
    }

    const expiresAtMs = claims.exp * 1000;
    if (checkExpiry && this.now() >= expiresAtMs) {
      throw new OAuthError('invalid_token', 'Access token has expired', 401);
    }

    return {
      jti: claims.jti,
      userId: claims.sub,
      deviceId: claims.device_id,
      clientId: claims.client_id,
      scope: claims.scope,
      resource: claims.aud,
      expiresAtMs,
    };
  }
}
