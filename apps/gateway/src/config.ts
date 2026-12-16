import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEFAULT_TUNNEL_MAX_FRAME_BYTES } from '@webbridge/shared';

export interface OidcGatewayConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  sessionTtlSec: number;
}

export interface GatewayConfig {
  instanceId: string;
  isProduction: boolean;
  host: string;
  port: number;
  publicBaseUrl: string;
  dbPath: string;
  tokenSigningSecret: string;
  allowLocalDevAuth: boolean;
  oidc?: OidcGatewayConfig;
  allowedOrigins: string[];
  maxFrameBytes: number;
  maxHttpBodyBytes: number;
  maxSessionsPerUser: number;
  maxSessionsPerDevice: number;
  maxPendingRequestsPerSession: number;
  sessionTtlMs: number;
  idleEvictGraceMs?: number;
  requestTimeoutMs: number;
  tunnelAuthTimeoutMs: number;
  tunnelHeartbeatIntervalMs: number;
  tunnelHeartbeatTimeoutMs: number;
  pairingCodeTtlMs: number;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  authCodeTtlSec: number;
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
  oauthRegisterRateLimitMax: number;
  oauthAuthorizeRateLimitMax: number;
  oauthTokenRateLimitMax: number;
  pairingRateLimitMax: number;
}

export function getDefaultGatewayDbPath(): string {
  return path.join(os.homedir(), '.webbridge', 'gateway.sqlite');
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*')) {
    throw new Error(`CONFIGURATION_ERROR: Invalid or wildcard origin "${raw}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`CONFIGURATION_ERROR: Malformed origin "${raw}"`);
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new Error(`CONFIGURATION_ERROR: Origin must be scheme://host[:port] without path or credentials: "${raw}"`);
  }
  return parsed.origin;
}

export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const host = env.WEBBRIDGE_GATEWAY_HOST?.trim() || '127.0.0.1';
  const port = parsePort(env.WEBBRIDGE_GATEWAY_PORT, 8787);
  const isProd = env.NODE_ENV === 'production';
  const rawPublicUrl = env.WEBBRIDGE_GATEWAY_PUBLIC_URL?.trim();
  const publicBaseUrl = (rawPublicUrl || `http://${host}:${port}`).replace(/\/+$/, '');

  let parsedPublicUrl: URL;
  try {
    parsedPublicUrl = new URL(publicBaseUrl);
  } catch {
    throw new Error(`CONFIGURATION_ERROR: Malformed WEBBRIDGE_GATEWAY_PUBLIC_URL "${publicBaseUrl}"`);
  }
  if (parsedPublicUrl.username !== '' || parsedPublicUrl.password !== '') {
    throw new Error('CONFIGURATION_ERROR: WEBBRIDGE_GATEWAY_PUBLIC_URL must not contain credentials');
  }
  if (isProd) {
    if (!rawPublicUrl) {
      throw new Error(
        'CONFIGURATION_ERROR: WEBBRIDGE_GATEWAY_PUBLIC_URL is required in production',
      );
    }
    if (parsedPublicUrl.protocol !== 'https:') {
      throw new Error(
        'SECURITY_ERROR: WEBBRIDGE_GATEWAY_PUBLIC_URL must use https:// in production',
      );
    }
  } else if (parsedPublicUrl.protocol !== 'http:' && parsedPublicUrl.protocol !== 'https:') {
    throw new Error(
      'CONFIGURATION_ERROR: WEBBRIDGE_GATEWAY_PUBLIC_URL must use http:// or https://',
    );
  }

  const allowLocalDevAuth =
    env.WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH === 'true' ||
    (!isProd && env.WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH !== 'false');

  if (isProd && allowLocalDevAuth) {
    throw new Error(
      'SECURITY_ERROR: Local dev auth adapter cannot be enabled when NODE_ENV=production',
    );
  }

  const tokenSigningSecret =
    env.WEBBRIDGE_GATEWAY_TOKEN_SECRET?.trim() || randomBytes(32).toString('hex');

  if (isProd && !env.WEBBRIDGE_GATEWAY_TOKEN_SECRET?.trim()) {
    throw new Error(
      'CONFIGURATION_ERROR: WEBBRIDGE_GATEWAY_TOKEN_SECRET is required in production',
    );
  }

  const allowedOrigins = (env.WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(normalizeOrigin);

  if (isProd && allowedOrigins.length === 0) {
    throw new Error(
      'CONFIGURATION_ERROR: WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS must be explicitly configured in production',
    );
  }

  const oidcIssuerRaw = env.WEBBRIDGE_OIDC_ISSUER?.trim() || '';
  const oidcClientId = env.WEBBRIDGE_OIDC_CLIENT_ID?.trim() || '';
  const oidcClientSecret = env.WEBBRIDGE_OIDC_CLIENT_SECRET?.trim() || '';
  const anyOidcSet = Boolean(oidcIssuerRaw || oidcClientId || oidcClientSecret);
  const allOidcSet = Boolean(oidcIssuerRaw && oidcClientId && oidcClientSecret);

  if (isProd && !allOidcSet) {
    throw new Error(
      'CONFIGURATION_ERROR: WEBBRIDGE_OIDC_ISSUER, WEBBRIDGE_OIDC_CLIENT_ID, and WEBBRIDGE_OIDC_CLIENT_SECRET are required in production',
    );
  }
  if (anyOidcSet && !allOidcSet) {
    throw new Error(
      'CONFIGURATION_ERROR: Partial OIDC configuration provided; set WEBBRIDGE_OIDC_ISSUER, WEBBRIDGE_OIDC_CLIENT_ID, and WEBBRIDGE_OIDC_CLIENT_SECRET together',
    );
  }

  let oidc: OidcGatewayConfig | undefined;
  if (allOidcSet) {
    let parsedIssuer: URL;
    try {
      parsedIssuer = new URL(oidcIssuerRaw);
    } catch {
      throw new Error(`CONFIGURATION_ERROR: Malformed WEBBRIDGE_OIDC_ISSUER "${oidcIssuerRaw}"`);
    }
    if (
      parsedIssuer.username !== '' ||
      parsedIssuer.password !== '' ||
      parsedIssuer.search !== '' ||
      parsedIssuer.hash !== ''
    ) {
      throw new Error('CONFIGURATION_ERROR: WEBBRIDGE_OIDC_ISSUER must not contain credentials, query, or hash');
    }
    if (isProd && parsedIssuer.protocol !== 'https:') {
      throw new Error('SECURITY_ERROR: WEBBRIDGE_OIDC_ISSUER must use https:// in production');
    }
    oidc = {
      issuerUrl: oidcIssuerRaw.replace(/\/+$/, ''),
      clientId: oidcClientId,
      clientSecret: oidcClientSecret,
      scopes: env.WEBBRIDGE_OIDC_SCOPES?.trim() || 'openid',
      sessionTtlSec: parsePositiveInt(env.WEBBRIDGE_OIDC_SESSION_TTL_SEC, 86_400),
    };
  }

  return {
    instanceId: env.WEBBRIDGE_GATEWAY_INSTANCE_ID?.trim() || `gw-${randomBytes(6).toString('hex')}`,
    isProduction: isProd,
    host,
    port,
    publicBaseUrl,
    dbPath: env.WEBBRIDGE_GATEWAY_DB_PATH?.trim() || getDefaultGatewayDbPath(),
    tokenSigningSecret,
    allowLocalDevAuth,
    ...(oidc ? { oidc } : {}),
    allowedOrigins,
    maxFrameBytes: parsePositiveInt(env.WEBBRIDGE_GATEWAY_MAX_FRAME_BYTES, DEFAULT_TUNNEL_MAX_FRAME_BYTES),
    maxHttpBodyBytes: parsePositiveInt(env.WEBBRIDGE_GATEWAY_MAX_BODY_BYTES, 2 * 1024 * 1024),
    maxSessionsPerUser: parsePositiveInt(env.WEBBRIDGE_GATEWAY_MAX_SESSIONS_PER_USER, 10),
    maxSessionsPerDevice: parsePositiveInt(env.WEBBRIDGE_GATEWAY_MAX_SESSIONS_PER_DEVICE, 5),
    maxPendingRequestsPerSession: parsePositiveInt(
      env.WEBBRIDGE_GATEWAY_MAX_PENDING_REQUESTS,
      32,
    ),
    sessionTtlMs: parsePositiveInt(env.WEBBRIDGE_GATEWAY_SESSION_TTL_MS, 30 * 60 * 1000),
    idleEvictGraceMs: parsePositiveInt(env.WEBBRIDGE_GATEWAY_IDLE_EVICT_GRACE_MS, 5_000),
    requestTimeoutMs: parsePositiveInt(env.WEBBRIDGE_GATEWAY_REQUEST_TIMEOUT_MS, 30_000),
    tunnelAuthTimeoutMs: parsePositiveInt(env.WEBBRIDGE_GATEWAY_TUNNEL_AUTH_TIMEOUT_MS, 5_000),
    tunnelHeartbeatIntervalMs: parsePositiveInt(
      env.WEBBRIDGE_GATEWAY_HEARTBEAT_INTERVAL_MS,
      20_000,
    ),
    tunnelHeartbeatTimeoutMs: parsePositiveInt(
      env.WEBBRIDGE_GATEWAY_HEARTBEAT_TIMEOUT_MS,
      10_000,
    ),
    pairingCodeTtlMs: parsePositiveInt(env.WEBBRIDGE_GATEWAY_PAIRING_TTL_MS, 5 * 60 * 1000),
    accessTokenTtlSec: parsePositiveInt(env.WEBBRIDGE_GATEWAY_ACCESS_TOKEN_TTL_SEC, 15 * 60),
    refreshTokenTtlSec: parsePositiveInt(
      env.WEBBRIDGE_GATEWAY_REFRESH_TOKEN_TTL_SEC,
      7 * 24 * 60 * 60,
    ),
    authCodeTtlSec: parsePositiveInt(env.WEBBRIDGE_GATEWAY_AUTH_CODE_TTL_SEC, 120),
    rateLimitMaxRequests: parsePositiveInt(env.WEBBRIDGE_GATEWAY_RATE_LIMIT_MAX, 120),
    rateLimitWindowMs: parsePositiveInt(env.WEBBRIDGE_GATEWAY_RATE_LIMIT_WINDOW_MS, 60_000),
    oauthRegisterRateLimitMax: parsePositiveInt(
      env.WEBBRIDGE_GATEWAY_OAUTH_REGISTER_RATE_LIMIT_MAX,
      20,
    ),
    oauthAuthorizeRateLimitMax: parsePositiveInt(
      env.WEBBRIDGE_GATEWAY_OAUTH_AUTHORIZE_RATE_LIMIT_MAX,
      60,
    ),
    oauthTokenRateLimitMax: parsePositiveInt(env.WEBBRIDGE_GATEWAY_OAUTH_TOKEN_RATE_LIMIT_MAX, 120),
    pairingRateLimitMax: parsePositiveInt(env.WEBBRIDGE_GATEWAY_PAIRING_RATE_LIMIT_MAX, 30),
  };
}
