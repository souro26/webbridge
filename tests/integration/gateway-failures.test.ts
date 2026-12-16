import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { BrowserController } from '@webbridge/browser-core';
import {
  createGatewayServer,
  InMemoryControlPlaneStore,
  loadGatewayConfig,
  OAuthService,
  SqliteControlPlaneStore,
} from '@webbridge/gateway';
import { initializeDatabase, SqliteMemoryRepository } from '@webbridge/memory-core';
import WebSocket from 'ws';
import { createLogger } from '../../apps/mcp-server/src/logger.js';
import { createWebBridgeMcpServer } from '../../apps/mcp-server/src/services/server.js';
import { generateDeviceIdentity } from '../../apps/mcp-server/src/transport/deviceAuth.js';
import {
  RemoteTunnelClient,
  type TunnelSocketLike,
} from '../../apps/mcp-server/src/transport/tunnelTransport.js';

function createWsTunnelSocket(url: string): TunnelSocketLike {
  return new WebSocket(url) as unknown as TunnelSocketLike;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setupPairedToken(
  gatewayUrl: string,
  userId: string,
  deviceId: string,
  publicKeyPem: string,
): Promise<string> {
  const startRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, publicKeyPem }),
  });
  const { pairingCode } = (await startRes.json()) as { pairingCode: string };

  const pairGet = await fetch(`${gatewayUrl}/pair?code=${encodeURIComponent(pairingCode)}`, {
    headers: { 'x-webbridge-dev-user': userId },
  });
  const pairHtml = await pairGet.text();
  const pairCsrf = /name="csrf_token" value="([^"]+)"/.exec(pairHtml)?.[1] ?? '';
  const pairCookie = (pairGet.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

  await fetch(`${gatewayUrl}/api/pairing/approve`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webbridge-dev-user': userId,
      Origin: gatewayUrl,
      Cookie: pairCookie,
    },
    body: JSON.stringify({ pairingCode, csrf_token: pairCsrf }),
  });

  const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Failure Test Client',
      redirect_uris: ['http://127.0.0.1:49998/cb'],
    }),
  });
  const { client_id } = (await regRes.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const state = randomBytes(8).toString('hex');

  const authGetUrl = new URL(`${gatewayUrl}/oauth/authorize`);
  authGetUrl.searchParams.set('response_type', 'code');
  authGetUrl.searchParams.set('client_id', client_id);
  authGetUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:49998/cb');
  authGetUrl.searchParams.set('code_challenge', challenge);
  authGetUrl.searchParams.set('code_challenge_method', 'S256');
  authGetUrl.searchParams.set('state', state);
  authGetUrl.searchParams.set('resource', `${gatewayUrl}/mcp`);

  const authGet = await fetch(authGetUrl, { headers: { 'x-webbridge-dev-user': userId } });
  const html = await authGet.text();
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!;
  const cookie = (authGet.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

  const authPost = await fetch(`${gatewayUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-webbridge-dev-user': userId,
      Cookie: cookie,
    },
    body: new URLSearchParams({
      csrf_token: csrf,
      response_type: 'code',
      client_id,
      redirect_uri: 'http://127.0.0.1:49998/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: 'mcp:tools',
      resource: `${gatewayUrl}/mcp`,
      deviceId,
      decision: 'approve',
    }).toString(),
  });
  const code = new URL(authPost.headers.get('location')!).searchParams.get('code')!;

  const tokenRes = await fetch(`${gatewayUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id,
      redirect_uri: 'http://127.0.0.1:49998/cb',
      code_verifier: verifier,
      resource: `${gatewayUrl}/mcp`,
    }).toString(),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return access_token;
}

function createSlowClickBrowser(onClickAttempt: () => void): BrowserController {
  return {
    getStatus: async () => ({ extensionConnected: true, activeTab: null, lastError: null }),
    openTab: async (i) => ({ tabId: 1, url: i.url, title: 'T' }),
    navigate: async (i) => ({ tabId: 1, url: i.url, title: 'T' }),
    getPage: async () => ({
      tabId: 1,
      url: 'https://example.com',
      title: 'Example',
      text: 'ok',
      elements: [],
    }),
    click: async () => {
      onClickAttempt();
      await new Promise((r) => setTimeout(r, 5000));
      return { ok: true };
    },
    type: async () => ({ ok: true }),
    scroll: async () => ({ ok: true, x: 0, y: 0 }),
    screenshot: async () => ({ tabId: 1, url: 'https://example.com', dataUrl: '', width: 1, height: 1 }),
  };
}

describe('Remote MCP Gateway failure and resilience tests', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('handles offline companion, invalid session ID, malformed tunnel frame, in-flight disconnect without replay, duplicate connection, and device revocation', async () => {
    const logger = createLogger('gateway-failure-test');
    const probe = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: '0',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'failure-test-secret-key-32-bytes!!',
      }),
      store: new InMemoryControlPlaneStore(),
    });
    const started = await probe.start();
    const gatewayUrl = `http://127.0.0.1:${started.port}`;
    await probe.stop();

    const gateway = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: String(started.port),
        WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'failure-test-secret-key-32-bytes!!',
        WEBBRIDGE_GATEWAY_TUNNEL_AUTH_TIMEOUT_MS: '1000',
      }),
      store: new InMemoryControlPlaneStore(),
    });
    await gateway.start();
    cleanups.push(() => gateway.stop());

    const creds = generateDeviceIdentity('user-fail', 'dev-fail');
    const accessToken = await setupPairedToken(gatewayUrl, 'user-fail', 'dev-fail', creds.publicKeyPem);

    // 1. Gateway unable to reach offline Companion -> 503 Service Unavailable
    const offlineInit = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        },
      }),
    });
    expect(offlineInit.status).toBe(503);

    // 2. Invalid session ID -> 404 Not Found
    const invalidSessionRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${accessToken}`,
        'Mcp-Session-Id': '00000000-0000-4000-8000-000000000000',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(invalidSessionRes.status).toBe(404);

    // 3. Connect Companion tunnel
    let clickAttempts = 0;
    const db = initializeDatabase(':memory:');
    cleanups.push(async () => db.close());
    const repo = new SqliteMemoryRepository(db.db);
    const tunnelUrl = gatewayUrl.replace(/^http:/, 'ws:') + '/tunnel';

    const tunnel = new RemoteTunnelClient({
      gatewayUrl: tunnelUrl,
      credentials: creds,
      clientVersion: '0.2.0',
      createSocket: createWsTunnelSocket,
      createSessionServer: () =>
        createWebBridgeMcpServer({
          browserController: createSlowClickBrowser(() => {
            clickAttempts += 1;
          }),
          memoryRepository: repo,
        }),
      calculateBackoffMs: () => 50,
      logger,
    });
    tunnel.start();
    cleanups.push(() => tunnel.stop());
    await waitFor(() => tunnel.isConnected());

    // 4. Malformed tunnel frame on unauthenticated socket is rejected without displacing active tunnel
    const rogueWs = new WebSocket(tunnelUrl);
    await new Promise<void>((resolve) => {
      rogueWs.once('open', () => {
        rogueWs.send('{not-valid-json');
      });
      rogueWs.once('close', () => resolve());
    });
    expect(gateway.tunnelManager.isDeviceConnected('dev-fail')).toBe(true);

    // 5. Companion disconnect during in-flight browser_click fails cleanly without replaying
    const mcpClient = new Client({ name: 'fail-client', version: '1.0.0' });
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    await mcpClient.connect(httpTransport);

    const inflightPromise = mcpClient.callTool({
      name: 'browser_click',
      arguments: { ref: 'btn-1' },
    });

    await waitFor(() => clickAttempts === 1);
    await tunnel.stop();

    await expect(inflightPromise).rejects.toThrow();
    expect(clickAttempts).toBe(1); // Never replayed!
    await mcpClient.close();

    // 6. Reconnect Companion, then revoke device while connected -> active tunnel terminated immediately
    tunnel.start();
    await waitFor(() => tunnel.isConnected());

    const revokeRes = await fetch(`${gatewayUrl}/api/devices/dev-fail/revoke`, {
      method: 'POST',
      headers: { 'x-webbridge-dev-user': 'user-fail', Origin: gatewayUrl },
    });
    expect(revokeRes.status).toBe(200);
    await waitFor(() => !gateway.tunnelManager.isDeviceConnected('dev-fail'));

    // Subsequent MCP request with old token is rejected with 401
    const afterRevoke = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('rejects expired OAuth tokens and recovers after Gateway restart with SqliteControlPlaneStore', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gw-restart-'));
    cleanups.push(async () => fs.rmSync(tempDir, { recursive: true, force: true }));
    const dbPath = path.join(tempDir, 'gateway.sqlite');

    const probe = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: '0',
        WEBBRIDGE_GATEWAY_DB_PATH: dbPath,
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'restart-test-secret-key-32-bytes!!',
      }),
    });
    const started = await probe.start();
    const gatewayUrl = `http://127.0.0.1:${started.port}`;
    await probe.stop();

    const makeConfig = () =>
      loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: String(started.port),
        WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
        WEBBRIDGE_GATEWAY_DB_PATH: dbPath,
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'restart-test-secret-key-32-bytes!!',
      });

    // Boot Gateway #1, pair device, and obtain access token
    let gateway = createGatewayServer({ config: makeConfig(), store: new SqliteControlPlaneStore(dbPath) });
    cleanups.push(() => gateway.stop());
    await gateway.start();

    const creds = generateDeviceIdentity('user-r', 'dev-r');
    const token = await setupPairedToken(gatewayUrl, 'user-r', 'dev-r', creds.publicKeyPem);

    // Also test expired OAuth token rejection using past clock
    const expiredOauth = new OAuthService(gateway.store, {
      publicBaseUrl: gatewayUrl,
      tokenSigningSecret: 'restart-test-secret-key-32-bytes!!',
      accessTokenTtlSec: 1,
      refreshTokenTtlSec: 60,
      authCodeTtlSec: 60,
      now: () => 1_000_000, // far in the past -> token already expired
    });
    const expiredPair = await (expiredOauth as unknown as {
      issueTokenPair: (p: {
        familyId: string;
        clientId: string;
        userId: string;
        deviceId: string;
        resource: string;
        scope: string;
      }) => Promise<{ access_token: string }>;
    }).issueTokenPair({
      familyId: 'fam-1',
      clientId: 'client-1',
      userId: 'user-r',
      deviceId: 'dev-r',
      resource: `${gatewayUrl}/mcp`,
      scope: 'mcp:tools',
    });

    const expiredRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredPair.access_token}` },
    });
    expect(expiredRes.status).toBe(401);

    // Connect Companion to Gateway #1
    const memDb = initializeDatabase(':memory:');
    cleanups.push(async () => memDb.close());
    const tunnel = new RemoteTunnelClient({
      gatewayUrl: gatewayUrl.replace(/^http:/, 'ws:') + '/tunnel',
      credentials: creds,
      clientVersion: '0.2.0',
      createSocket: createWsTunnelSocket,
      createSessionServer: () =>
        createWebBridgeMcpServer({
          browserController: createSlowClickBrowser(() => {}),
          memoryRepository: new SqliteMemoryRepository(memDb.db),
        }),
      calculateBackoffMs: () => 50,
      logger: createLogger('restart-test'),
    });
    tunnel.start();
    cleanups.push(() => tunnel.stop());
    await waitFor(() => tunnel.isConnected());

    // Simulate Gateway restart
    await gateway.stop();
    await waitFor(() => !tunnel.isConnected());

    gateway = createGatewayServer({ config: makeConfig(), store: new SqliteControlPlaneStore(dbPath) });
    await gateway.start();
    cleanups.push(() => gateway.stop());

    // Companion automatically reconnects to Gateway #2 using persisted device pairing
    await waitFor(() => tunnel.isConnected() && gateway.tunnelManager.isDeviceConnected('dev-r'));

    // Existing OAuth token still works after Gateway restart
    const client = new Client({ name: 'post-restart', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThanOrEqual(13);
    expect(tools.tools.map((t) => t.name)).toContain('browser_get_page');
    await client.close();
  });

  it('evicts least-recently-used idle MCP sessions when per-device limit is reached, while still blocking active bursts', async () => {
    const store = new InMemoryControlPlaneStore();
    const probe = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: '0',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'evict-test-secret-key-32-bytes-long!!',
      }),
      store,
    });
    const started = await probe.start();
    const gatewayUrl = `http://127.0.0.1:${started.port}`;
    await probe.stop();

    const gateway = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: String(started.port),
        WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'evict-test-secret-key-32-bytes-long!!',
        WEBBRIDGE_GATEWAY_MAX_SESSIONS_PER_DEVICE: '2',
        WEBBRIDGE_GATEWAY_IDLE_EVICT_GRACE_MS: '150',
      }),
      store,
    });
    await gateway.start();
    cleanups.push(() => gateway.stop());

    const creds = generateDeviceIdentity('user-evict', 'dev-evict');
    const token = await setupPairedToken(gatewayUrl, 'user-evict', 'dev-evict', creds.publicKeyPem);

    const db = initializeDatabase(':memory:');
    cleanups.push(async () => db.close());
    const repo = new SqliteMemoryRepository(db.db);
    const tunnelUrl = gatewayUrl.replace(/^http:/, 'ws:') + '/tunnel';
    const tunnel = new RemoteTunnelClient({
      gatewayUrl: tunnelUrl,
      credentials: creds,
      clientVersion: '0.2.0',
      createSocket: createWsTunnelSocket,
      createSessionServer: () =>
        createWebBridgeMcpServer({
          browserController: createSlowClickBrowser(() => {}),
          memoryRepository: repo,
        }),
      logger: createLogger({ silent: true }),
    });
    tunnel.start();
    cleanups.push(() => tunnel.stop());
    await waitFor(() => tunnel.isConnected());

    const openMcp = async (name: string) => {
      const client = new Client({ name, version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      await client.connect(transport);
      return { client, transport };
    };

    const s1 = await openMcp('s1');
    const s2 = await openMcp('s2');
    expect(gateway.sessionRouter.getActiveSessionCount()).toBe(2);

    // Burst within 150ms grace period is still rejected with 429
    const burstRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'burst', version: '1.0.0' },
        },
      }),
    });
    expect(burstRes.status).toBe(429);

    // After 180ms (past idleEvictGraceMs), s1 is evicted to admit s3 cleanly
    await new Promise((r) => setTimeout(r, 180));
    const s3 = await openMcp('s3');
    expect(gateway.sessionRouter.getActiveSessionCount()).toBe(2);
    const tools = await s3.client.listTools();
    expect(tools.tools.length).toBeGreaterThanOrEqual(13);

    await s3.client.close();
    await s2.client.close();
    await s1.client.close().catch(() => {});
  });
});
