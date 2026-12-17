import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebBridgeError } from '@webbridge/shared';
import { WebSocketServer } from 'ws';
import {
  buildCsrfCookieHeader,
  issueSignedCsrfToken,
  validateSameOriginRequest,
  verifySignedCsrfToken,
} from './auth/csrf.js';
import { LocalDevIdentityProvider, type IdentityProvider } from './auth/identityProvider.js';
import { OidcAuthError, OidcIdentityProvider } from './auth/oidcIdentityProvider.js';
import { hasRequiredScope, OAuthError, OAuthService } from './auth/oauthService.js';
import type { GatewayConfig } from './config.js';
import { createGatewayLogger, type GatewayLogger } from './logger.js';
import { SlidingWindowRateLimiter, type RateLimiter } from './middleware/rateLimiter.js';
import { McpSessionRouter } from './mcp/sessionRouter.js';
import { PairingService } from './pairing/pairingService.js';
import { SqliteControlPlaneStore, type ControlPlaneStore } from './store/controlPlaneStore.js';
import {
  LocalInProcessBroker,
  LocalTunnelConnectionRegistry,
  type CoordinationBroker,
  type TunnelConnectionRegistry,
} from './tunnel/connectionRegistry.js';
import { TunnelManager } from './tunnel/tunnelManager.js';

export interface CreateGatewayServerDeps {
  config: GatewayConfig;
  store?: ControlPlaneStore;
  registry?: TunnelConnectionRegistry;
  broker?: CoordinationBroker;
  identityProvider?: IdentityProvider;
  rateLimiter?: RateLimiter;
  logger?: GatewayLogger;
}

export interface GatewayServerHandle {
  readonly server: http.Server;
  readonly store: ControlPlaneStore;
  readonly oauthService: OAuthService;
  readonly pairingService: PairingService;
  readonly tunnelManager: TunnelManager;
  readonly sessionRouter: McpSessionRouter;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
}

const MCP_ALLOWED_METHODS = ['GET', 'POST', 'DELETE', 'OPTIONS'] as const;
const MCP_CORS_ALLOWED_HEADERS =
  'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID';
const MCP_CORS_EXPOSED_HEADERS = 'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(body));
}

function writeHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    ...(extraHeaders ?? {}),
  });
  res.end(html);
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new WebBridgeError('VALIDATION_ERROR', `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.byteLength === 0) return undefined;
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new WebBridgeError('VALIDATION_ERROR', 'Invalid JSON request body');
  }
}

async function readFormOrJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, string>> {
  const raw = await readRawBody(req, maxBytes);
  const text = raw.toString('utf8');
  const contentType = req.headers['content-type'] ?? '';
  if (contentType.includes('application/json')) {
    const parsed = JSON.parse(text || '{}') as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function createGatewayServer(deps: CreateGatewayServerDeps): GatewayServerHandle {
  const { config } = deps;
  const logger = deps.logger ?? createGatewayLogger('gateway');
  const store = deps.store ?? new SqliteControlPlaneStore(config.dbPath);
  const registry = deps.registry ?? new LocalTunnelConnectionRegistry();
  const broker = deps.broker ?? new LocalInProcessBroker();
  const identityProvider =
    deps.identityProvider ??
    (config.oidc
      ? new OidcIdentityProvider({
          issuerUrl: config.oidc.issuerUrl,
          clientId: config.oidc.clientId,
          clientSecret: config.oidc.clientSecret,
          callbackUrl: `${config.publicBaseUrl}/auth/callback`,
          scopes: config.oidc.scopes,
          sessionTtlSec: config.oidc.sessionTtlSec,
          isProduction: config.isProduction,
          store,
          logger,
        })
      : new LocalDevIdentityProvider(config.allowLocalDevAuth));
  const rateLimiter =
    deps.rateLimiter ??
    new SlidingWindowRateLimiter(config.rateLimitMaxRequests, config.rateLimitWindowMs);
  const oauthRegisterLimiter = new SlidingWindowRateLimiter(
    config.oauthRegisterRateLimitMax,
    config.rateLimitWindowMs,
  );
  const oauthAuthorizeLimiter = new SlidingWindowRateLimiter(
    config.oauthAuthorizeRateLimitMax,
    config.rateLimitWindowMs,
  );
  const oauthTokenLimiter = new SlidingWindowRateLimiter(
    config.oauthTokenRateLimitMax,
    config.rateLimitWindowMs,
  );
  const oauthRefreshLimiter = new SlidingWindowRateLimiter(
    Math.max(config.oauthTokenRateLimitMax * 2, 240),
    config.rateLimitWindowMs,
  );
  const pairingLimiter = new SlidingWindowRateLimiter(
    config.pairingRateLimitMax,
    config.rateLimitWindowMs,
  );
  const pairingPollLimiter = new SlidingWindowRateLimiter(
    Math.max(config.pairingRateLimitMax * 4, 120),
    config.rateLimitWindowMs,
  );

  function checkRateLimit(limiter: RateLimiter, key: string, res: ServerResponse, message: string): boolean {
    const result = limiter.consume(key);
    if (!result.allowed) {
      writeJson(
        res,
        429,
        { error: 'rate_limit_exceeded', message },
        { 'Retry-After': String(result.retryAfterSec) },
      );
      return false;
    }
    return true;
  }

  const oauthService = new OAuthService(store, {
    publicBaseUrl: config.publicBaseUrl,
    tokenSigningSecret: config.tokenSigningSecret,
    accessTokenTtlSec: config.accessTokenTtlSec,
    refreshTokenTtlSec: config.refreshTokenTtlSec,
    authCodeTtlSec: config.authCodeTtlSec,
  });

  const pairingService = new PairingService(store, broker, config.pairingCodeTtlMs);

  let sessionRouterRef: McpSessionRouter | null = null;
  const tunnelManager = new TunnelManager({
    instanceId: config.instanceId,
    gatewayOrigin: config.publicBaseUrl,
    maxFrameBytes: config.maxFrameBytes,
    authTimeoutMs: config.tunnelAuthTimeoutMs,
    heartbeatIntervalMs: config.tunnelHeartbeatIntervalMs,
    heartbeatTimeoutMs: config.tunnelHeartbeatTimeoutMs,
    store,
    registry,
    broker,
    logger,
    onInboundMcpFrame: (userId, deviceId, frame) => {
      sessionRouterRef?.handleInboundMcpFrame(userId, deviceId, frame);
    },
    onTunnelDisconnected: (deviceId, reason) => {
      void sessionRouterRef?.handleTunnelDisconnected(deviceId, reason);
    },
  });

  const sessionRouter = new McpSessionRouter({
    maxSessionsPerUser: config.maxSessionsPerUser,
    maxSessionsPerDevice: config.maxSessionsPerDevice,
    maxPendingRequestsPerSession: config.maxPendingRequestsPerSession,
    sessionTtlMs: config.sessionTtlMs,
    idleEvictGraceMs: config.idleEvictGraceMs,
    requestTimeoutMs: config.requestTimeoutMs,
    tunnelManager,
    logger,
  });
  sessionRouterRef = sessionRouter;

  const isSecureCookie = config.isProduction || config.publicBaseUrl.startsWith('https://');
  const gatewayOrigin = new URL(config.publicBaseUrl).origin;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxFrameBytes,
  });

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', config.publicBaseUrl);
    if (url.pathname !== '/tunnel') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      tunnelManager.handleConnection(ws, req);
    });
  });

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', config.publicBaseUrl);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    const remoteIp = req.socket.remoteAddress ?? 'unknown';

    try {
      // 1. Health & Discovery Metadata
      if (method === 'GET' && pathname === '/health') {
        writeJson(res, 200, {
          status: 'ok',
          instanceId: config.instanceId,
          connectedDevices: tunnelManager.getConnectedDeviceCount(),
          activeSessions: sessionRouter.getActiveSessionCount(),
          authAdapter: identityProvider.name,
          productionSafeAuth: identityProvider.isProductionSafe,
        });
        return;
      }

      if (
        method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        writeJson(res, 200, oauthService.getProtectedResourceMetadata());
        return;
      }

      if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
        writeJson(res, 200, oauthService.getAuthorizationServerMetadata());
        return;
      }

      // 1b. Production OIDC Login, Callback & Logout
      if (method === 'GET' && pathname === '/auth/login') {
        if (!(identityProvider instanceof OidcIdentityProvider)) {
          writeJson(res, 404, { error: 'not_found', message: 'OIDC login is not enabled' });
          return;
        }
        const { authorizationUrl, txCookieValue } = await identityProvider.startLogin(
          url.searchParams.get('return_to') ?? undefined,
        );
        res.writeHead(302, {
          Location: authorizationUrl,
          'Set-Cookie': buildCsrfCookieHeader({
            name: 'wb_oidc_tx',
            value: txCookieValue,
            path: '/auth/callback',
            isSecure: isSecureCookie,
            maxAgeSec: 300,
          }),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/auth/callback') {
        if (!(identityProvider instanceof OidcIdentityProvider)) {
          writeJson(res, 404, { error: 'not_found', message: 'OIDC callback is not enabled' });
          return;
        }
        const cookies = parseCookies(req);
        const result = await identityProvider.handleCallback({
          code: url.searchParams.get('code') ?? undefined,
          state: url.searchParams.get('state') ?? undefined,
          txCookie: cookies.wb_oidc_tx,
        });
        res.writeHead(302, {
          Location: result.returnTo,
          'Set-Cookie': [
            buildCsrfCookieHeader({
              name: 'wb_session',
              value: result.sessionToken,
              path: '/',
              isSecure: isSecureCookie,
              maxAgeSec: config.oidc?.sessionTtlSec ?? 86_400,
            }),
            buildCsrfCookieHeader({
              name: 'wb_oidc_tx',
              value: '',
              path: '/auth/callback',
              isSecure: isSecureCookie,
              maxAgeSec: 0,
            }),
          ],
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      if (method === 'POST' && pathname === '/auth/logout') {
        if (!validateSameOriginRequest(req, gatewayOrigin)) {
          writeJson(res, 403, { error: 'forbidden_origin', message: 'Cross-origin logout rejected' });
          return;
        }
        if (identityProvider instanceof OidcIdentityProvider) {
          await identityProvider.logout(req);
        }
        const acceptsHtml = (req.headers.accept ?? '').includes('text/html');
        const logoutCookie = buildCsrfCookieHeader({
          name: 'wb_session',
          value: '',
          path: '/',
          isSecure: isSecureCookie,
          maxAgeSec: 0,
        });
        if (acceptsHtml) {
          writeHtml(
            res,
            200,
            `<!doctype html><html><head><title>Signed Out</title></head><body><h1>Signed Out</h1><p>Your WebBridge session has been revoked.</p><p><a href="/auth/login?return_to=/pair">Sign in again</a></p></body></html>`,
            { 'Set-Cookie': logoutCookie },
          );
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Set-Cookie': logoutCookie,
        });
        res.end(JSON.stringify({ loggedOut: true }));
        return;
      }

      // 2. OAuth 2.1 Dynamic Client Registration
      if (method === 'POST' && pathname === '/oauth/register') {
        if (!checkRateLimit(oauthRegisterLimiter, `register:ip:${remoteIp}`, res, 'OAuth registration rate limit exceeded')) {
          return;
        }
        const body = (await readJsonBody(req, config.maxHttpBodyBytes)) as Record<string, unknown>;
        const registered = await oauthService.registerClient(body ?? {});
        writeJson(res, 201, registered);
        return;
      }

      // 3. OAuth 2.1 Authorization Endpoint (GET consent UI)
      if (method === 'GET' && pathname === '/oauth/authorize') {
        if (!checkRateLimit(oauthAuthorizeLimiter, `authz:ip:${remoteIp}`, res, 'OAuth authorization rate limit exceeded')) {
          return;
        }
        const clientIdParam = url.searchParams.get('client_id') ?? undefined;
        if (
          clientIdParam &&
          !checkRateLimit(oauthAuthorizeLimiter, `authz:client:${clientIdParam}`, res, 'OAuth client authorization rate limit exceeded')
        ) {
          return;
        }
        const validated = await oauthService.validateAuthorizationRequest({
          responseType: url.searchParams.get('response_type') ?? undefined,
          clientId: clientIdParam,
          redirectUri: url.searchParams.get('redirect_uri') ?? undefined,
          codeChallenge: url.searchParams.get('code_challenge') ?? undefined,
          codeChallengeMethod: url.searchParams.get('code_challenge_method') ?? undefined,
          state: url.searchParams.get('state') ?? undefined,
          scope: url.searchParams.get('scope') ?? undefined,
          resource: url.searchParams.get('resource') ?? undefined,
        });

        const user = await identityProvider.authenticateRequest(req);
        if (!user && identityProvider instanceof OidcIdentityProvider) {
          const returnTo = `${pathname}${url.search}`;
          res.writeHead(302, {
            Location: `/auth/login?return_to=${encodeURIComponent(returnTo)}`,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        const devices = user
          ? (await pairingService.listDevices(user.userId)).filter((d) => d.revokedAt === null)
          : [];
        const csrfToken = randomBytes(24).toString('base64url');

        const deviceOptionsHtml =
          devices.length > 0
            ? devices
                .map(
                  (d, idx) =>
                    `<label><input type="radio" name="deviceId" value="${escapeHtml(d.deviceId)}" ${idx === 0 ? 'checked' : ''} required /> ${escapeHtml(d.deviceName || d.deviceId)} (${escapeHtml(d.deviceId)})</label><br/>`,
                )
                .join('')
            : '<p>No paired devices found for this account.</p>';

        const userSectionHtml = user
          ? `<p>Signed in as <strong>${escapeHtml(user.userId)}</strong></p>`
          : config.allowLocalDevAuth
            ? `<label>Local Dev User ID: <input type="text" name="userId" placeholder="user-1" required /></label><br/>`
            : `<p>Authentication required.</p>`;

        writeHtml(
          res,
          200,
          `<!doctype html>
<html><head><title>WebBridge Authorization</title></head>
<body>
  <h1>Authorize ${escapeHtml(validated.client.clientName)}</h1>
  <p>Requested scopes: <code>${escapeHtml(validated.scope)}</code></p>
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
    <input type="hidden" name="response_type" value="code" />
    <input type="hidden" name="client_id" value="${escapeHtml(validated.client.clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(validated.redirectUri)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(validated.codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="S256" />
    <input type="hidden" name="state" value="${escapeHtml(validated.state)}" />
    <input type="hidden" name="scope" value="${escapeHtml(validated.scope)}" />
    <input type="hidden" name="resource" value="${escapeHtml(validated.resource)}" />
    ${userSectionHtml}
    <h3>Select Device</h3>
    ${deviceOptionsHtml}
    <br/>
    <button type="submit" name="decision" value="approve">Approve</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </form>
</body></html>`,
          {
            'Set-Cookie': buildCsrfCookieHeader({
              name: 'wb_oauth_csrf',
              value: csrfToken,
              path: '/oauth/authorize',
              isSecure: isSecureCookie,
            }),
          },
        );
        return;
      }

      // 4. OAuth 2.1 Authorization Endpoint (POST consent)
      if (method === 'POST' && pathname === '/oauth/authorize') {
        if (!checkRateLimit(oauthAuthorizeLimiter, `authz:ip:${remoteIp}`, res, 'OAuth authorization rate limit exceeded')) {
          return;
        }
        const fields = await readFormOrJsonBody(req, config.maxHttpBodyBytes);
        if (
          fields.client_id &&
          !checkRateLimit(oauthAuthorizeLimiter, `authz:client:${fields.client_id}`, res, 'OAuth client authorization rate limit exceeded')
        ) {
          return;
        }
        const cookies = parseCookies(req);
        if (
          !fields.csrf_token ||
          !cookies.wb_oauth_csrf ||
          !safeEqualString(fields.csrf_token, cookies.wb_oauth_csrf)
        ) {
          writeJson(res, 403, { error: 'invalid_request', error_description: 'CSRF token mismatch' });
          return;
        }

        const validated = await oauthService.validateAuthorizationRequest({
          responseType: fields.response_type,
          clientId: fields.client_id,
          redirectUri: fields.redirect_uri,
          codeChallenge: fields.code_challenge,
          codeChallengeMethod: fields.code_challenge_method,
          state: fields.state,
          scope: fields.scope,
          resource: fields.resource,
        });

        const redirectTarget = new URL(validated.redirectUri);
        if (fields.decision === 'deny') {
          redirectTarget.searchParams.set('error', 'access_denied');
          redirectTarget.searchParams.set('state', validated.state);
          res.writeHead(302, { Location: redirectTarget.toString() });
          res.end();
          return;
        }

        const user =
          (await identityProvider.authenticateRequest(req)) ??
          (await identityProvider.authenticateFormSubmission(fields));
        if (!user) {
          writeJson(res, 401, { error: 'access_denied', error_description: 'User authentication failed' });
          return;
        }
        if (!checkRateLimit(oauthAuthorizeLimiter, `authz:user:${user.userId}`, res, 'User authorization rate limit exceeded')) {
          return;
        }

        const deviceId = fields.deviceId?.trim() ?? '';
        const code = await oauthService.issueAuthorizationCode({
          clientId: validated.client.clientId,
          userId: user.userId,
          deviceId,
          redirectUri: validated.redirectUri,
          codeChallenge: validated.codeChallenge,
          resource: validated.resource,
          scope: validated.scope,
        });

        redirectTarget.searchParams.set('code', code);
        redirectTarget.searchParams.set('state', validated.state);
        res.writeHead(302, { Location: redirectTarget.toString() });
        res.end();
        return;
      }

      // 5. OAuth 2.1 Token Endpoint
      if (method === 'POST' && pathname === '/oauth/token') {
        const fields = await readFormOrJsonBody(req, config.maxHttpBodyBytes);
        const grantType = fields.grant_type;
        if (grantType === 'refresh_token') {
          if (
            !checkRateLimit(
              oauthRefreshLimiter,
              `refresh:${fields.client_id ?? 'unknown'}:${remoteIp}`,
              res,
              'OAuth token refresh rate limit exceeded',
            )
          ) {
            return;
          }
          const tokens = await oauthService.refreshAccessToken({
            refreshToken: fields.refresh_token,
            clientId: fields.client_id,
            clientSecret: fields.client_secret,
            clientAssertionType: fields.client_assertion_type,
            clientAssertion: fields.client_assertion,
            resource: fields.resource,
          });
          writeJson(res, 200, tokens);
          return;
        }
        if (!checkRateLimit(oauthTokenLimiter, `token:ip:${remoteIp}`, res, 'OAuth token rate limit exceeded')) {
          return;
        }
        if (
          fields.client_id &&
          !checkRateLimit(oauthTokenLimiter, `token:client:${fields.client_id}`, res, 'OAuth client token rate limit exceeded')
        ) {
          return;
        }
        if (grantType === 'authorization_code') {
          const tokens = await oauthService.exchangeAuthorizationCode({
            code: fields.code,
            clientId: fields.client_id,
            clientSecret: fields.client_secret,
            clientAssertionType: fields.client_assertion_type,
            clientAssertion: fields.client_assertion,
            redirectUri: fields.redirect_uri,
            codeVerifier: fields.code_verifier,
            resource: fields.resource,
          });
          writeJson(res, 200, tokens);
          return;
        }
        throw new OAuthError('unsupported_grant_type', 'Unsupported grant_type');
      }

      // 6. OAuth 2.1 Token Revocation (RFC 7009)
      if (method === 'POST' && pathname === '/oauth/revoke') {
        const fields = await readFormOrJsonBody(req, config.maxHttpBodyBytes);
        await oauthService.revokeToken({
          token: fields.token,
          clientId: fields.client_id,
          clientSecret: fields.client_secret,
          clientAssertionType: fields.client_assertion_type,
          clientAssertion: fields.client_assertion,
        });
        res.writeHead(200);
        res.end();
        return;
      }

      // 7. Device Pairing Endpoints
      if (method === 'POST' && pathname === '/api/pairing/start') {
        if (!checkRateLimit(pairingLimiter, `pairing_start:ip:${remoteIp}`, res, 'Device pairing rate limit exceeded')) {
          return;
        }
        const body = (await readJsonBody(req, config.maxHttpBodyBytes)) as Record<string, unknown>;
        const deviceId = String(body?.deviceId ?? '');
        if (
          deviceId &&
          !checkRateLimit(pairingLimiter, `pairing_start:device:${deviceId}`, res, 'Device pairing rate limit exceeded')
        ) {
          return;
        }
        const result = await pairingService.startPairing({
          deviceId,
          publicKeyPem: String(body?.publicKeyPem ?? ''),
          ...(typeof body?.deviceName === 'string' ? { deviceName: body.deviceName } : {}),
        });
        writeJson(res, 201, {
          ...result,
          verificationUri: `${config.publicBaseUrl}/pair?code=${encodeURIComponent(result.pairingCode)}`,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/pairing/poll') {
        if (!checkRateLimit(pairingPollLimiter, `pairing_poll:ip:${remoteIp}`, res, 'Pairing poll rate limit exceeded')) {
          return;
        }
        const body = (await readJsonBody(req, config.maxHttpBodyBytes)) as Record<string, unknown>;
        const deviceId = String(body?.deviceId ?? '');
        if (
          deviceId &&
          !checkRateLimit(pairingPollLimiter, `pairing_poll:device:${deviceId}`, res, 'Pairing poll rate limit exceeded')
        ) {
          return;
        }
        const status = await pairingService.getPairingStatus(
          String(body?.pairingCode ?? ''),
          deviceId,
        );
        writeJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/pair') {
        const user = await identityProvider.authenticateRequest(req);
        if (!user) {
          if (identityProvider instanceof OidcIdentityProvider) {
            const returnTo = `${pathname}${url.search}`;
            res.writeHead(302, {
              Location: `/auth/login?return_to=${encodeURIComponent(returnTo)}`,
              'Cache-Control': 'no-store',
            });
            res.end();
            return;
          }
          writeJson(res, 401, { error: 'unauthorized', message: 'User authentication required' });
          return;
        }
        const code = url.searchParams.get('code') ?? '';
        const csrfToken = issueSignedCsrfToken({
          secret: config.tokenSigningSecret,
          userId: user.userId,
        });
        writeHtml(
          res,
          200,
          `<!doctype html>
<html><head><title>Pair WebBridge Device</title></head>
<body>
  <h1>Approve Device Pairing</h1>
  <p>Signed in as <strong>${escapeHtml(user.userId)}</strong></p>
  <form method="POST" action="/api/pairing/approve">
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
    <label>Pairing Code: <input type="text" name="pairingCode" value="${escapeHtml(code)}" required /></label><br/>
    <button type="submit">Approve Device</button>
  </form>
  ${
    identityProvider instanceof OidcIdentityProvider
      ? '<form method="POST" action="/auth/logout" style="margin-top:16px"><button type="submit">Log out</button></form>'
      : ''
  }
</body></html>`,
          {
            'Set-Cookie': buildCsrfCookieHeader({
              name: 'wb_pairing_csrf',
              value: csrfToken,
              path: '/api/pairing/approve',
              isSecure: isSecureCookie,
            }),
          },
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/pairing/approve') {
        if (!checkRateLimit(pairingLimiter, `pairing_approve:ip:${remoteIp}`, res, 'Pairing approval rate limit exceeded')) {
          return;
        }
        const user = await identityProvider.authenticateRequest(req);
        if (!user) {
          writeJson(res, 401, { error: 'unauthorized', message: 'User authentication required' });
          return;
        }
        if (!checkRateLimit(pairingLimiter, `pairing_approve:user:${user.userId}`, res, 'User pairing approval rate limit exceeded')) {
          return;
        }
        if (!validateSameOriginRequest(req, gatewayOrigin)) {
          writeJson(res, 403, { error: 'forbidden_origin', message: 'Cross-origin pairing approval rejected' });
          return;
        }
        const fields = await readFormOrJsonBody(req, config.maxHttpBodyBytes);
        const cookies = parseCookies(req);
        if (
          !verifySignedCsrfToken({
            formToken: fields.csrf_token,
            cookieToken: cookies.wb_pairing_csrf,
            secret: config.tokenSigningSecret,
            userId: user.userId,
          })
        ) {
          writeJson(res, 403, { error: 'invalid_csrf', message: 'Missing, invalid, or expired CSRF token' });
          return;
        }
        const device = await pairingService.approvePairing(fields.pairingCode ?? '', user.userId);
        const contentType = req.headers['content-type'] ?? '';
        const acceptHeader = req.headers.accept ?? '';
        const prefersHtml =
          contentType.includes('application/x-www-form-urlencoded') ||
          (acceptHeader.includes('text/html') && !acceptHeader.includes('application/json'));
        if (prefersHtml) {
          writeHtml(
            res,
            200,
            `<!doctype html><html><body style="font-family:Inter,system-ui,sans-serif;background:#FAF6F0;color:#1B2A4A;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;">
              <div style="background:#FFFDF9;border:1px solid #E6DDD0;border-radius:12px;padding:24px 28px;max-width:420px;text-align:center;box-shadow:0 4px 16px rgba(45,34,24,0.06);">
                <h1 style="margin:0 0 8px;font-size:20px;">Tether Connected</h1>
                <p style="margin:0 0 14px;font-size:14px;color:#5C4A3E;"><strong>${escapeHtml(device.deviceName ?? device.deviceId)}</strong> is now paired to your account.</p>
                <p style="margin:0 0 16px;font-size:13px;color:#6E5A4F;">You can close this tab and return to the Tether extension.</p>
                <button onclick="window.close()" style="padding:8px 16px;border-radius:8px;border:none;background:#1E3A5F;color:#FAF6F0;font-weight:600;cursor:pointer;">Close Tab</button>
              </div>
              <script>setTimeout(() => { try { window.close(); } catch {} }, 1500);</script>
            </body></html>`,
          );
          return;
        }
        writeJson(res, 200, { paired: true, device });
        return;
      }

      if (method === 'GET' && pathname === '/api/devices') {
        const user = await identityProvider.authenticateRequest(req);
        if (!user) {
          writeJson(res, 401, { error: 'unauthorized', message: 'User authentication required' });
          return;
        }
        const devices = await pairingService.listDevices(user.userId);
        writeJson(res, 200, { devices });
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/devices/') && pathname.endsWith('/revoke')) {
        const user = await identityProvider.authenticateRequest(req);
        if (!user) {
          writeJson(res, 401, { error: 'unauthorized', message: 'User authentication required' });
          return;
        }
        if (!validateSameOriginRequest(req, gatewayOrigin)) {
          writeJson(res, 403, { error: 'forbidden_origin', message: 'Cross-origin device revocation rejected' });
          return;
        }
        const deviceId = decodeURIComponent(
          pathname.slice('/api/devices/'.length, -'/revoke'.length),
        );
        const revoked = await pairingService.revokeDevice(deviceId, user.userId);
        if (!revoked) {
          writeJson(res, 404, { error: 'not_found', message: 'Device not found' });
          return;
        }
        writeJson(res, 200, { revoked: true, deviceId });
        return;
      }

      // 8. Streamable HTTP MCP Endpoint (/mcp)
      if (pathname === '/mcp') {
        // 8a. Origin security validation (separate from CORS)
        const rawOrigin = req.headers.origin;
        let normalizedOrigin: string | null = null;
        if (typeof rawOrigin === 'string') {
          try {
            normalizedOrigin = new URL(rawOrigin.trim()).origin;
          } catch {
            writeJson(res, 403, { error: 'forbidden_origin', message: 'Malformed Origin header' });
            return;
          }
          if (normalizedOrigin === 'null') {
            writeJson(res, 403, { error: 'forbidden_origin', message: 'Opaque Origin not allowed' });
            return;
          }
          const isAllowedOrigin =
            config.allowedOrigins.length > 0
              ? config.allowedOrigins.includes(normalizedOrigin)
              : normalizedOrigin === gatewayOrigin;
          if (!isAllowedOrigin) {
            writeJson(res, 403, { error: 'forbidden_origin', message: 'Origin not allowed' });
            return;
          }
        } else {
          const secFetchSite = req.headers['sec-fetch-site'];
          if (typeof secFetchSite === 'string' && secFetchSite.trim().toLowerCase() === 'cross-site') {
            writeJson(res, 403, {
              error: 'forbidden_origin',
              message: 'Cross-site browser request missing allowed Origin header',
            });
            return;
          }
        }

        // 8b. Restrictive CORS for explicitly configured origins (non-credentialed, no wildcard)
        const isCorsAllowedOrigin =
          normalizedOrigin !== null && config.allowedOrigins.includes(normalizedOrigin);
        if (isCorsAllowedOrigin && normalizedOrigin) {
          res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Expose-Headers', MCP_CORS_EXPOSED_HEADERS);
        }

        // 8c. OPTIONS preflight handling for /mcp
        if (method === 'OPTIONS') {
          const requestedMethod = req.headers['access-control-request-method'];
          if (
            typeof requestedMethod === 'string' &&
            !(MCP_ALLOWED_METHODS as readonly string[]).includes(
              requestedMethod.trim().toUpperCase(),
            )
          ) {
            writeJson(res, 405, {
              error: 'method_not_allowed',
              message: 'Requested CORS method is not allowed on /mcp',
            });
            return;
          }
          if (isCorsAllowedOrigin) {
            res.setHeader('Access-Control-Allow-Methods', MCP_ALLOWED_METHODS.join(', '));
            res.setHeader('Access-Control-Allow-Headers', MCP_CORS_ALLOWED_HEADERS);
            res.setHeader('Access-Control-Max-Age', '600');
          }
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }

        if (!checkRateLimit(rateLimiter, `ip:${remoteIp}`, res, 'IP rate limit exceeded')) {
          return;
        }

        const authHeader = req.headers.authorization;
        const match = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
        if (!match?.[1]) {
          writeJson(
            res,
            401,
            { error: 'invalid_token', error_description: 'Bearer token required' },
            {
              'WWW-Authenticate': `Bearer resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource"`,
            },
          );
          return;
        }

        let auth;
        try {
          auth = await oauthService.verifyAccessToken(match[1]);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid bearer token';
          writeJson(
            res,
            401,
            { error: 'invalid_token', error_description: message },
            {
              'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource"`,
            },
          );
          return;
        }

        if (!hasRequiredScope(auth.scope, 'mcp:tools')) {
          writeJson(
            res,
            403,
            {
              error: 'insufficient_scope',
              error_description: 'Access token lacks required scope: mcp:tools',
              scope: 'mcp:tools',
            },
            {
              'WWW-Authenticate': `Bearer error="insufficient_scope", scope="mcp:tools", resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource"`,
            },
          );
          return;
        }

        const userLimit = rateLimiter.consume(`user:${auth.userId}`);
        if (!userLimit.allowed) {
          writeJson(
            res,
            429,
            { error: 'rate_limit_exceeded', message: 'User rate limit exceeded' },
            { 'Retry-After': String(userLimit.retryAfterSec) },
          );
          return;
        }

        const parsedBody =
          method === 'POST' ? await readJsonBody(req, config.maxHttpBodyBytes) : undefined;
        await sessionRouter.handleHttpRequest(req, res, parsedBody, auth);
        return;
      }

      writeJson(res, 404, { error: 'not_found', message: 'Route not found' });
    } catch (err) {
      if (err instanceof OAuthError) {
        logger.warn('OAuth request rejected', {
          pathname,
          statusCode: err.statusCode,
          errorCode: err.errorCode,
          message: err.message,
        });
        writeJson(res, err.statusCode, {
          error: err.errorCode,
          error_description: err.message,
        });
        return;
      }
      if (err instanceof OidcAuthError) {
        writeJson(res, err.statusCode, {
          error: err.code,
          message: err.message,
        });
        return;
      }
      if (err instanceof WebBridgeError) {
        const status =
          err.code === 'AUTH_FAILED'
            ? 401
            : err.code === 'TIMEOUT'
              ? 408
              : 400;
        writeJson(res, status, { error: err.code, message: err.message });
        return;
      }
      logger.error('Unhandled Gateway HTTP error', {
        pathname,
        method,
        message: err instanceof Error ? err.message : String(err),
      });
      writeJson(res, 500, { error: 'internal_error', message: 'Internal server error' });
    }
  }

  return {
    server,
    store,
    oauthService,
    pairingService,
    tunnelManager,
    sessionRouter,
    async start() {
      await new Promise<void>((resolve, reject) => {
        // Keep the event loop alive while async socket binding completes on Node 24+.
        const keepAlive = setInterval(() => {}, 60_000);
        const onError = (err: Error) => {
          clearInterval(keepAlive);
          reject(err);
        };
        server.once('error', onError);
        server.listen(config.port, config.host, () => {
          clearInterval(keepAlive);
          server.removeListener('error', onError);
          resolve();
        });
      });
      const addr = server.address() as AddressInfo;
      return {
        host: addr.address,
        port: addr.port,
        url: `http://${addr.address}:${addr.port}`,
      };
    },
    async stop() {
      await sessionRouter.stop();
      await tunnelManager.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    },
  };
}
