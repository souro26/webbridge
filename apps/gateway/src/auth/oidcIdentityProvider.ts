import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { GatewayLogger } from '../logger.js';
import type { ControlPlaneStore } from '../store/controlPlaneStore.js';
import type { AuthenticatedUser, IdentityProvider } from './identityProvider.js';

export type OidcFetchFn = typeof fetch;

export interface OidcIdentityProviderOptions {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
  scopes?: string;
  sessionTtlSec?: number;
  transactionTtlSec?: number;
  discoveryCacheTtlMs?: number;
  jwksCacheTtlMs?: number;
  clockSkewSec?: number;
  maxIdTokenAgeSec?: number;
  isProduction?: boolean;
  store: ControlPlaneStore;
  logger?: GatewayLogger;
  fetchFn?: OidcFetchFn;
  now?: () => number;
}

interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

interface CachedJwk {
  kid?: string;
  alg?: string;
  kty?: string;
  use?: string;
  keyObject: KeyObject;
}

export class OidcAuthError extends Error {
  constructor(
    public readonly code:
      | 'oidc_config_error'
      | 'oidc_invalid_state'
      | 'oidc_invalid_token'
      | 'oidc_unavailable',
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'OidcAuthError';
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function sanitizeReturnTo(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  return trimmed;
}

function normalizeIssuer(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function validateProviderEndpoint(urlStr: string, isProduction: boolean, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new OidcAuthError('oidc_config_error', `Invalid OIDC ${label} URL`, 502);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new OidcAuthError('oidc_config_error', `OIDC ${label} must not contain credentials`, 502);
  }
  if (isProduction) {
    if (parsed.protocol !== 'https:') {
      throw new OidcAuthError('oidc_config_error', `OIDC ${label} must use https:// in production`, 502);
    }
    return;
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new OidcAuthError('oidc_config_error', `Invalid OIDC ${label} scheme`, 502);
  }
}

const SUPPORTED_JWT_ALGS = new Map<string, string | null>([
  ['RS256', 'RSA-SHA256'],
  ['RS384', 'RSA-SHA384'],
  ['RS512', 'RSA-SHA512'],
  ['ES256', 'SHA256'],
  ['ES384', 'SHA384'],
  ['ES512', 'SHA512'],
  ['EdDSA', null],
]);

export class OidcIdentityProvider implements IdentityProvider {
  public readonly name = 'oidc';
  public readonly isProductionSafe = true;

  private readonly issuerUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly callbackUrl: string;
  private readonly scopes: string;
  private readonly sessionTtlSec: number;
  private readonly transactionTtlSec: number;
  private readonly discoveryCacheTtlMs: number;
  private readonly jwksCacheTtlMs: number;
  private readonly clockSkewSec: number;
  private readonly maxIdTokenAgeSec: number;
  private readonly isProduction: boolean;
  private readonly store: ControlPlaneStore;
  private readonly logger?: GatewayLogger;
  private readonly fetchFn: OidcFetchFn;
  private readonly now: () => number;

  private discoveryCache: { doc: OidcDiscoveryDoc; expiresAtMs: number } | null = null;
  private jwksCache: { keys: CachedJwk[]; expiresAtMs: number } | null = null;

  constructor(options: OidcIdentityProviderOptions) {
    this.isProduction = options.isProduction ?? process.env.NODE_ENV === 'production';
    this.issuerUrl = normalizeIssuer(options.issuerUrl);
    this.clientId = options.clientId.trim();
    this.clientSecret = options.clientSecret.trim();
    this.callbackUrl = options.callbackUrl.trim();
    this.scopes = options.scopes?.trim() || 'openid';
    this.sessionTtlSec = options.sessionTtlSec ?? 86_400;
    this.transactionTtlSec = options.transactionTtlSec ?? 300;
    this.discoveryCacheTtlMs = options.discoveryCacheTtlMs ?? 15 * 60 * 1000;
    this.jwksCacheTtlMs = options.jwksCacheTtlMs ?? 10 * 60 * 1000;
    this.clockSkewSec = options.clockSkewSec ?? 30;
    this.maxIdTokenAgeSec = options.maxIdTokenAgeSec ?? 600;
    this.store = options.store;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());

    if (!this.issuerUrl || !this.clientId || !this.clientSecret || !this.callbackUrl) {
      throw new Error('CONFIGURATION_ERROR: OIDC issuerUrl, clientId, clientSecret, and callbackUrl are required');
    }
    validateProviderEndpoint(this.issuerUrl, this.isProduction, 'issuer');
    validateProviderEndpoint(this.callbackUrl, this.isProduction, 'callbackUrl');
  }

  async authenticateRequest(req: IncomingMessage): Promise<AuthenticatedUser | null> {
    const cookies = parseCookies(req);
    const sessionToken = cookies.wb_session;
    if (!sessionToken || sessionToken.length < 16) {
      return null;
    }
    const session = await this.store.getGatewaySession(sha256Hex(sessionToken));
    if (!session || session.revokedAt !== null) {
      return null;
    }
    if (this.now() >= Date.parse(session.expiresAt)) {
      return null;
    }
    return {
      userId: session.userId,
      displayName: `OIDC (${session.userId})`,
    };
  }

  async authenticateFormSubmission(): Promise<AuthenticatedUser | null> {
    // Production OIDC never trusts userId or metadata submitted in HTML forms.
    return null;
  }

  async startLogin(rawReturnTo?: string): Promise<{
    authorizationUrl: string;
    txCookieValue: string;
  }> {
    const discovery = await this.getDiscovery();
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = sha256Base64Url(codeVerifier);
    const txSecret = randomBytes(24).toString('base64url');
    const returnTo = sanitizeReturnTo(rawReturnTo);
    const expiresAt = new Date(this.now() + this.transactionTtlSec * 1000).toISOString();

    await this.store.saveOidcLoginTransaction({
      state,
      txSecretHash: sha256Hex(txSecret),
      nonce,
      codeVerifier,
      returnTo,
      expiresAt,
      consumedAt: null,
    });

    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', this.clientId);
    authUrl.searchParams.set('redirect_uri', this.callbackUrl);
    authUrl.searchParams.set('scope', this.scopes);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    return {
      authorizationUrl: authUrl.toString(),
      txCookieValue: txSecret,
    };
  }

  async handleCallback(params: {
    code?: string;
    state?: string;
    txCookie?: string;
  }): Promise<{
    sessionToken: string;
    returnTo: string;
    user: AuthenticatedUser;
  }> {
    if (!params.code || !params.state || !params.txCookie) {
      throw new OidcAuthError('oidc_invalid_state', 'Missing OIDC callback parameters or transaction cookie', 400);
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const pendingTx = await this.store.getOidcLoginTransaction(params.state);
    if (!pendingTx || pendingTx.consumedAt !== null) {
      throw new OidcAuthError('oidc_invalid_state', 'Invalid or already used OIDC state', 400);
    }

    if (nowMs >= Date.parse(pendingTx.expiresAt)) {
      throw new OidcAuthError('oidc_invalid_state', 'OIDC login transaction has expired', 400);
    }

    if (!safeEqualString(sha256Hex(params.txCookie), pendingTx.txSecretHash)) {
      throw new OidcAuthError('oidc_invalid_state', 'OIDC transaction binding mismatch', 403);
    }

    const tx = await this.store.consumeOidcLoginTransaction(params.state, nowIso);
    if (!tx) {
      throw new OidcAuthError('oidc_invalid_state', 'Invalid or already used OIDC state', 400);
    }

    const discovery = await this.getDiscovery();
    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: this.callbackUrl,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code_verifier: tx.codeVerifier,
    });

    let tokenRes: Response;
    try {
      tokenRes = await this.fetchFn(discovery.token_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: tokenBody.toString(),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      this.logger?.warn('OIDC token endpoint request failed');
      throw new OidcAuthError('oidc_unavailable', 'Identity provider token endpoint unavailable', 503);
    }

    if (!tokenRes.ok) {
      this.logger?.warn('OIDC token endpoint rejected authorization code', { status: tokenRes.status });
      throw new OidcAuthError('oidc_invalid_token', 'Identity provider rejected authorization code', 401);
    }

    let tokenJson: Record<string, unknown>;
    try {
      tokenJson = (await tokenRes.json()) as Record<string, unknown>;
    } catch {
      throw new OidcAuthError('oidc_unavailable', 'Malformed OIDC token response', 502);
    }

    const idToken = typeof tokenJson.id_token === 'string' ? tokenJson.id_token : '';
    if (!idToken) {
      throw new OidcAuthError('oidc_invalid_token', 'Identity provider did not return an id_token', 401);
    }

    const verifiedClaims = await this.verifyIdToken(idToken, discovery, tx.nonce);
    const identity = await this.store.resolveOrCreateExternalIdentity(
      verifiedClaims.iss,
      verifiedClaims.sub,
      nowIso,
    );

    const sessionToken = randomBytes(32).toString('base64url');
    const sessionExpiresAt = new Date(nowMs + this.sessionTtlSec * 1000).toISOString();
    await this.store.createGatewaySession({
      sessionHash: sha256Hex(sessionToken),
      userId: identity.userId,
      issuer: verifiedClaims.iss,
      subject: verifiedClaims.sub,
      createdAt: nowIso,
      expiresAt: sessionExpiresAt,
      revokedAt: null,
    });

    this.logger?.info('OIDC user session established', {
      userId: identity.userId,
      issuer: verifiedClaims.iss,
    });

    return {
      sessionToken,
      returnTo: tx.returnTo,
      user: {
        userId: identity.userId,
        displayName: `OIDC (${identity.userId})`,
      },
    };
  }

  async logout(req: IncomingMessage): Promise<boolean> {
    const cookies = parseCookies(req);
    const sessionToken = cookies.wb_session;
    if (!sessionToken) return false;
    return this.store.revokeGatewaySession(
      sha256Hex(sessionToken),
      new Date(this.now()).toISOString(),
    );
  }

  private async getDiscovery(): Promise<OidcDiscoveryDoc> {
    if (this.discoveryCache && this.now() < this.discoveryCache.expiresAtMs) {
      return this.discoveryCache.doc;
    }

    const discoveryUrl = `${this.issuerUrl}/.well-known/openid-configuration`;
    let res: Response;
    try {
      res = await this.fetchFn(discoveryUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      this.logger?.warn('OIDC discovery endpoint unreachable');
      throw new OidcAuthError('oidc_unavailable', 'Identity provider discovery unavailable', 503);
    }

    if (!res.ok) {
      throw new OidcAuthError('oidc_unavailable', `Identity provider discovery failed (${res.status})`, 503);
    }

    let raw: Record<string, unknown>;
    try {
      raw = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new OidcAuthError('oidc_unavailable', 'Malformed OIDC discovery document', 502);
    }

    const docIssuer = typeof raw.issuer === 'string' ? normalizeIssuer(raw.issuer) : '';
    const authEndpoint = typeof raw.authorization_endpoint === 'string' ? raw.authorization_endpoint : '';
    const tokenEndpoint = typeof raw.token_endpoint === 'string' ? raw.token_endpoint : '';
    const jwksUri = typeof raw.jwks_uri === 'string' ? raw.jwks_uri : '';

    if (docIssuer !== this.issuerUrl || !authEndpoint || !tokenEndpoint || !jwksUri) {
      throw new OidcAuthError('oidc_config_error', 'OIDC discovery metadata mismatch or incomplete', 502);
    }

    validateProviderEndpoint(authEndpoint, this.isProduction, 'authorization_endpoint');
    validateProviderEndpoint(tokenEndpoint, this.isProduction, 'token_endpoint');
    validateProviderEndpoint(jwksUri, this.isProduction, 'jwks_uri');

    const doc: OidcDiscoveryDoc = {
      issuer: docIssuer,
      authorization_endpoint: authEndpoint,
      token_endpoint: tokenEndpoint,
      jwks_uri: jwksUri,
    };
    this.discoveryCache = {
      doc,
      expiresAtMs: this.now() + this.discoveryCacheTtlMs,
    };
    return doc;
  }

  private async getJwks(jwksUri: string, forceRefresh = false): Promise<CachedJwk[]> {
    if (!forceRefresh && this.jwksCache && this.now() < this.jwksCache.expiresAtMs) {
      return this.jwksCache.keys;
    }

    let res: Response;
    try {
      res = await this.fetchFn(jwksUri, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new OidcAuthError('oidc_unavailable', 'Identity provider JWKS unavailable', 503);
    }

    if (!res.ok) {
      throw new OidcAuthError('oidc_unavailable', `Identity provider JWKS failed (${res.status})`, 503);
    }

    let raw: Record<string, unknown>;
    try {
      raw = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new OidcAuthError('oidc_unavailable', 'Malformed OIDC JWKS document', 502);
    }

    if (!Array.isArray(raw.keys)) {
      throw new OidcAuthError('oidc_unavailable', 'OIDC JWKS missing keys array', 502);
    }

    const parsedKeys: CachedJwk[] = [];
    for (const item of raw.keys) {
      if (!item || typeof item !== 'object') continue;
      const jwk = item as JsonWebKey & { kid?: string; alg?: string; use?: string };
      if (jwk.use && jwk.use !== 'sig') continue;
      try {
        const keyObject = createPublicKey({ key: jwk, format: 'jwk' });
        parsedKeys.push({
          ...(typeof jwk.kid === 'string' ? { kid: jwk.kid } : {}),
          ...(typeof jwk.alg === 'string' ? { alg: jwk.alg } : {}),
          ...(typeof jwk.kty === 'string' ? { kty: jwk.kty } : {}),
          ...(typeof jwk.use === 'string' ? { use: jwk.use } : {}),
          keyObject,
        });
      } catch {
        // Ignore unsupported JWK entries.
      }
    }

    if (parsedKeys.length === 0) {
      throw new OidcAuthError('oidc_unavailable', 'No usable signing keys in JWKS', 502);
    }

    this.jwksCache = {
      keys: parsedKeys,
      expiresAtMs: this.now() + this.jwksCacheTtlMs,
    };
    return parsedKeys;
  }

  private async verifyIdToken(
    idToken: string,
    discovery: OidcDiscoveryDoc,
    expectedNonce: string,
  ): Promise<{ iss: string; sub: string }> {
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new OidcAuthError('oidc_invalid_token', 'Malformed OIDC id_token', 401);
    }

    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new OidcAuthError('oidc_invalid_token', 'Invalid OIDC id_token encoding', 401);
    }

    const alg = typeof header.alg === 'string' ? header.alg : '';
    if (!SUPPORTED_JWT_ALGS.has(alg)) {
      throw new OidcAuthError('oidc_invalid_token', 'Unsupported OIDC id_token signature algorithm', 401);
    }
    const kid = typeof header.kid === 'string' ? header.kid : undefined;

    let keys = await this.getJwks(discovery.jwks_uri, false);
    let candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
    if (kid && candidates.length === 0) {
      // Safe JWKS key rotation: refresh once when an unknown kid is encountered.
      keys = await this.getJwks(discovery.jwks_uri, true);
      candidates = keys.filter((k) => k.kid === kid);
    }
    if (candidates.length === 0) {
      throw new OidcAuthError('oidc_invalid_token', 'No matching JWKS key for id_token', 401);
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = Buffer.from(sigB64, 'base64url');
    const hashAlg = SUPPORTED_JWT_ALGS.get(alg) ?? null;

    let signatureValid = false;
    for (const candidate of candidates) {
      if (candidate.alg && candidate.alg !== alg) continue;
      try {
        const ok = verify(
          hashAlg,
          signingInput,
          alg.startsWith('ES') ? { key: candidate.keyObject, dsaEncoding: 'ieee-p1363' } : candidate.keyObject,
          signature,
        );
        if (ok) {
          signatureValid = true;
          break;
        }
      } catch {
        // Try next candidate if multiple keys lack kid.
      }
    }

    if (!signatureValid) {
      throw new OidcAuthError('oidc_invalid_token', 'Invalid OIDC id_token signature', 401);
    }

    const iss = typeof claims.iss === 'string' ? normalizeIssuer(claims.iss) : '';
    if (iss !== discovery.issuer) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token issuer mismatch', 401);
    }

    const audValid =
      claims.aud === this.clientId ||
      (Array.isArray(claims.aud) &&
        claims.aud.includes(this.clientId) &&
        (claims.aud.length === 1 || claims.azp === this.clientId));
    if (!audValid) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token audience mismatch', 401);
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token missing valid iat claim', 401);
    }
    if (claims.iat > nowSec + this.clockSkewSec) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token issued in the future', 401);
    }
    if (nowSec - claims.iat > this.maxIdTokenAgeSec + this.clockSkewSec) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token is too old', 401);
    }
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || nowSec >= claims.exp + this.clockSkewSec) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token has expired', 401);
    }
    if (typeof claims.nbf === 'number' && (!Number.isFinite(claims.nbf) || nowSec + this.clockSkewSec < claims.nbf)) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token is not yet valid', 401);
    }

    const nonce = typeof claims.nonce === 'string' ? claims.nonce : '';
    if (!nonce || !safeEqualString(nonce, expectedNonce)) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token nonce mismatch', 401);
    }

    const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    if (!sub) {
      throw new OidcAuthError('oidc_invalid_token', 'OIDC id_token missing subject', 401);
    }

    return { iss, sub };
  }
}
