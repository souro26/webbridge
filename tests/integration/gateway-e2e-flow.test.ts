import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { BrowserController } from '@webbridge/browser-core';
import {
  createGatewayServer,
  InMemoryControlPlaneStore,
  loadGatewayConfig,
  type GatewayServerHandle,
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

function createMockBrowserController(label: string): BrowserController {
  return {
    getStatus: async () => ({
      extensionConnected: true,
      activeTab: {
        tabId: 1,
        url: `https://${label}.example.com`,
        title: `${label} Page`,
        status: 'complete',
      },
      lastError: null,
    }),
    openTab: async (input) => ({
      tabId: 2,
      url: input.url,
      title: 'Opened',
    }),
    navigate: async (input) => ({
      tabId: input.tabId ?? 1,
      url: input.url,
      title: 'Navigated',
    }),
    getPage: async () => ({
      tabId: 1,
      url: `https://${label}.example.com`,
      title: `${label} Page`,
      text: `Hello from ${label} browser`,
      elements: [{ ref: 'el-1', role: 'button', text: 'Submit' }],
      meta: { untrustedContent: true },
    }),
    click: async () => ({ ok: true }),
    type: async () => ({ ok: true }),
    scroll: async () => ({ ok: true, x: 0, y: 100 }),
    screenshot: async () => ({
      tabId: 1,
      url: `https://${label}.example.com`,
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 100,
      height: 100,
    }),
  };
}

function createWsTunnelSocket(url: string): TunnelSocketLike {
  return new WebSocket(url) as unknown as TunnelSocketLike;
}

async function waitForConnected(client: RemoteTunnelClient): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!client.isConnected()) {
    if (Date.now() > deadline) {
      throw new Error(`Tunnel failed to connect (state=${client.getState()})`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function pairAndAuthorizeUser(
  gatewayUrl: string,
  userId: string,
  deviceId: string,
  publicKeyPem: string,
): Promise<{ accessToken: string; clientId: string; refreshToken: string }> {
  // 1. Start pairing
  const startRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, publicKeyPem, deviceName: `Device ${deviceId}` }),
  });
  expect(startRes.status).toBe(201);
  const startJson = (await startRes.json()) as { pairingCode: string };

  // 2. Approve pairing as authenticated user (with CSRF token + cookie from GET /pair)
  const pairGetRes = await fetch(
    `${gatewayUrl}/pair?code=${encodeURIComponent(startJson.pairingCode)}`,
    { headers: { 'x-webbridge-dev-user': userId } },
  );
  expect(pairGetRes.status).toBe(200);
  const pairHtml = await pairGetRes.text();
  const pairCsrf = /name="csrf_token" value="([^"]+)"/.exec(pairHtml)?.[1] ?? '';
  const pairCookie = (pairGetRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

  const approveRes = await fetch(`${gatewayUrl}/api/pairing/approve`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-webbridge-dev-user': userId,
      Origin: gatewayUrl,
      Cookie: pairCookie,
    },
    body: JSON.stringify({ pairingCode: startJson.pairingCode, csrf_token: pairCsrf }),
  });
  expect(approveRes.status).toBe(200);

  // 3. Poll pairing status
  const pollRes = await fetch(`${gatewayUrl}/api/pairing/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: startJson.pairingCode, deviceId }),
  });
  expect(pollRes.status).toBe(200);
  const pollJson = (await pollRes.json()) as { status: string; userId: string };
  expect(pollJson).toEqual({ status: 'approved', deviceId, userId });

  // 4. Dynamic client registration (RFC 7591)
  const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test MCP Client',
      redirect_uris: ['http://127.0.0.1:49999/callback'],
    }),
  });
  expect(regRes.status).toBe(201);
  const regJson = (await regRes.json()) as { client_id: string };

  // 5. Authorization request + consent
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const state = randomBytes(16).toString('hex');

  const authGetUrl = new URL(`${gatewayUrl}/oauth/authorize`);
  authGetUrl.searchParams.set('response_type', 'code');
  authGetUrl.searchParams.set('client_id', regJson.client_id);
  authGetUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:49999/callback');
  authGetUrl.searchParams.set('code_challenge', challenge);
  authGetUrl.searchParams.set('code_challenge_method', 'S256');
  authGetUrl.searchParams.set('state', state);
  authGetUrl.searchParams.set('scope', 'mcp:tools');
  authGetUrl.searchParams.set('resource', `${gatewayUrl}/mcp`);

  const authGetRes = await fetch(authGetUrl, {
    headers: { 'x-webbridge-dev-user': userId },
  });
  expect(authGetRes.status).toBe(200);
  const html = await authGetRes.text();
  const csrfMatch = /name="csrf_token" value="([^"]+)"/.exec(html);
  expect(csrfMatch?.[1]).toBeTruthy();
  const setCookie = authGetRes.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0] ?? '';

  const formBody = new URLSearchParams({
    csrf_token: csrfMatch![1]!,
    response_type: 'code',
    client_id: regJson.client_id,
    redirect_uri: 'http://127.0.0.1:49999/callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    scope: 'mcp:tools',
    resource: `${gatewayUrl}/mcp`,
    deviceId,
    decision: 'approve',
  });

  const authPostRes = await fetch(`${gatewayUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-webbridge-dev-user': userId,
      Cookie: cookiePair,
    },
    body: formBody.toString(),
  });
  expect(authPostRes.status).toBe(302);
  const location = new URL(authPostRes.headers.get('location')!);
  expect(location.searchParams.get('state')).toBe(state);
  const code = location.searchParams.get('code')!;
  expect(code).toBeTruthy();

  // 6. Token exchange
  const tokenRes = await fetch(`${gatewayUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: regJson.client_id,
      redirect_uri: 'http://127.0.0.1:49999/callback',
      code_verifier: verifier,
      resource: `${gatewayUrl}/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return {
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
    clientId: regJson.client_id,
  };
}

describe('Remote MCP Gateway end-to-end integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('connects Streamable HTTP MCP client -> Gateway -> WSS Tunnel -> Companion -> Browser & SQLite with multi-user isolation', async () => {
    const logger = createLogger('gateway-e2e-test');
    const store = new InMemoryControlPlaneStore();
    const config = loadGatewayConfig({
      NODE_ENV: 'test',
      WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
      WEBBRIDGE_GATEWAY_PORT: '0',
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'integration-test-secret-key-32-bytes!',
    });

    // Start first to learn ephemeral port, then align publicBaseUrl for token issuer/audience checks.
    const gw: GatewayServerHandle = createGatewayServer({ config, store });
    const started = await gw.start();
    const gatewayUrl = `http://127.0.0.1:${started.port}`;
    await gw.stop();

    const alignedConfig = loadGatewayConfig({
      NODE_ENV: 'test',
      WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
      WEBBRIDGE_GATEWAY_PORT: String(started.port),
      WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'integration-test-secret-key-32-bytes!',
    });
    const gateway = createGatewayServer({ config: alignedConfig, store: new InMemoryControlPlaneStore() });
    await gateway.start();
    cleanups.push(() => gateway.stop());

    // Verify discovery endpoints + 401 WWW-Authenticate
    const unauthMcp = await fetch(`${gatewayUrl}/mcp`, { method: 'POST' });
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource');

    const prmRes = await fetch(`${gatewayUrl}/.well-known/oauth-protected-resource`);
    expect(prmRes.status).toBe(200);
    expect(await prmRes.json()).toMatchObject({ resource: `${gatewayUrl}/mcp` });

    const asRes = await fetch(`${gatewayUrl}/.well-known/oauth-authorization-server`);
    expect(asRes.status).toBe(200);
    expect(await asRes.json()).toMatchObject({
      issuer: gatewayUrl,
      code_challenge_methods_supported: ['S256'],
    });

    // Set up User A and User B with independent Companions, SQLite DBs, and Mock Browsers
    const credsA = generateDeviceIdentity('user-a', 'dev-a');
    const credsB = generateDeviceIdentity('user-b', 'dev-b');

    const authA = await pairAndAuthorizeUser(gatewayUrl, 'user-a', 'dev-a', credsA.publicKeyPem);
    const authB = await pairAndAuthorizeUser(gatewayUrl, 'user-b', 'dev-b', credsB.publicKeyPem);

    const dbA = initializeDatabase(':memory:');
    const dbB = initializeDatabase(':memory:');
    cleanups.push(async () => {
      dbA.close();
      dbB.close();
    });

    const repoA = new SqliteMemoryRepository(dbA.db);
    const repoB = new SqliteMemoryRepository(dbB.db);

    const tunnelUrl = gatewayUrl.replace(/^http:/, 'ws:') + '/tunnel';
    const tunnelA = new RemoteTunnelClient({
      gatewayUrl: tunnelUrl,
      credentials: credsA,
      clientVersion: '0.2.0',
      createSocket: createWsTunnelSocket,
      createSessionServer: () =>
        createWebBridgeMcpServer({
          browserController: createMockBrowserController('alice'),
          memoryRepository: repoA,
        }),
      logger,
    });
    const tunnelB = new RemoteTunnelClient({
      gatewayUrl: tunnelUrl,
      credentials: credsB,
      clientVersion: '0.2.0',
      createSocket: createWsTunnelSocket,
      createSessionServer: () =>
        createWebBridgeMcpServer({
          browserController: createMockBrowserController('bob'),
          memoryRepository: repoB,
        }),
      logger,
    });

    tunnelA.start();
    tunnelB.start();
    cleanups.push(() => tunnelA.stop());
    cleanups.push(() => tunnelB.stop());

    await Promise.all([waitForConnected(tunnelA), waitForConnected(tunnelB)]);

    // Connect two real MCP Clients via StreamableHTTPClientTransport
    const clientA = new Client({ name: 'claude-web-sim-a', version: '1.0.0' });
    const transportA = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${authA.accessToken}` },
      },
    });
    await clientA.connect(transportA);
    cleanups.push(() => clientA.close());

    const clientB = new Client({ name: 'chatgpt-web-sim-b', version: '1.0.0' });
    const transportB = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${authB.accessToken}` },
      },
    });
    await clientB.connect(transportB);
    cleanups.push(() => clientB.close());

    // 1. List all tools registered on the Companion
    const toolsA = await clientA.listTools();
    expect(toolsA.tools.length).toBeGreaterThanOrEqual(13);
    expect(toolsA.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['browser_get_page', 'get_relevant_context', 'save_user_feedback']),
    );

    // 2. Call browser_get_page concurrently for both users and verify strict isolation
    const [pageA, pageB] = await Promise.all([
      clientA.callTool({ name: 'browser_get_page', arguments: {} }),
      clientB.callTool({ name: 'browser_get_page', arguments: {} }),
    ]);

    const textA = (pageA.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    const textB = (pageB.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(textA).toContain('Hello from alice browser');
    expect(textA).not.toContain('bob');
    expect(textB).toContain('Hello from bob browser');
    expect(textB).not.toContain('alice');

    // 3. Call memory tools on User A and verify User B's memory stays isolated
    const savedA = await clientA.callTool({
      name: 'save_user_feedback',
      arguments: {
        taskCategory: 'email',
        revisedContent: 'Alice prefers concise bullet points.',
        extractedPreference: {
          category: 'writing_preference',
          content: 'Alice prefers concise bullet points.',
        },
      },
    });
    if (savedA.isError) {
      throw new Error(`save_user_feedback failed: ${JSON.stringify(savedA)}`);
    }

    const ctxB = await clientB.callTool({
      name: 'get_relevant_context',
      arguments: { query: 'concise bullet points' },
    });
    const ctxBText = (ctxB.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(ctxBText).not.toContain('Alice prefers concise bullet points');

    // 4. Cross-user session hijacking attempt returns 403 Forbidden
    expect(transportA.sessionId).toBeTruthy();
    const hijackRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authB.accessToken}`,
        'Mcp-Session-Id': transportA.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    });
    expect(hijackRes.status).toBe(403);
  });
});
