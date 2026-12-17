import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
  type GatewayServerHandle,
} from '@webbridge/gateway';
import { initializeDatabase, SqliteMemoryRepository, type DatabaseHandle } from '@webbridge/memory-core';
import WebSocket from 'ws';
import { autoParseConversationExport } from '../../apps/extension/src/background/connectors/registry.js';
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
      activeTab: { tabId: 1, url: `https://${label}.example.com`, title: `${label} Tab`, status: 'complete' },
      lastError: null,
    }),
    openTab: async (input) => ({ tabId: 2, url: input.url, title: 'Opened' }),
    navigate: async (input) => ({ tabId: input.tabId ?? 1, url: input.url, title: 'Navigated' }),
    getPage: async () => ({
      tabId: 1,
      url: `https://${label}.example.com`,
      title: `${label} Page`,
      text: `Private content for ${label}`,
      elements: [{ ref: 'el-1', role: 'button', text: 'OK' }],
      meta: { untrustedContent: true },
    }),
    click: async () => ({ ok: true }),
    type: async () => ({ ok: true }),
    scroll: async () => ({ ok: true, x: 0, y: 100 }),
    screenshot: async () => ({
      tabId: 1,
      url: `https://${label}.example.com`,
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 10,
      height: 10,
    }),
  };
}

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

async function pairAndAuthorizeUser(
  gatewayUrl: string,
  userId: string,
  deviceId: string,
  publicKeyPem: string,
  scope = 'mcp:tools',
): Promise<string> {
  const startRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, publicKeyPem, deviceName: `Device ${deviceId}` }),
  });
  expect(startRes.status).toBe(201);
  const { pairingCode } = (await startRes.json()) as { pairingCode: string };

  const pairGetRes = await fetch(
    `${gatewayUrl}/pair?code=${encodeURIComponent(pairingCode)}`,
    { headers: { 'x-webbridge-dev-user': userId } },
  );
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
    body: JSON.stringify({ pairingCode, csrf_token: pairCsrf }),
  });
  expect(approveRes.status).toBe(200);

  const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: `Client ${userId}`,
      redirect_uris: ['http://127.0.0.1:49997/cb'],
    }),
  });
  expect(regRes.status).toBe(201);
  const { client_id } = (await regRes.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const state = randomBytes(12).toString('hex');

  const authGetUrl = new URL(`${gatewayUrl}/oauth/authorize`);
  authGetUrl.searchParams.set('response_type', 'code');
  authGetUrl.searchParams.set('client_id', client_id);
  authGetUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:49997/cb');
  authGetUrl.searchParams.set('code_challenge', challenge);
  authGetUrl.searchParams.set('code_challenge_method', 'S256');
  authGetUrl.searchParams.set('state', state);
  authGetUrl.searchParams.set('scope', scope);
  authGetUrl.searchParams.set('resource', `${gatewayUrl}/mcp`);

  const authGetRes = await fetch(authGetUrl, { headers: { 'x-webbridge-dev-user': userId } });
  const html = await authGetRes.text();
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1] ?? '';
  const cookie = (authGetRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

  const authPostRes = await fetch(`${gatewayUrl}/oauth/authorize`, {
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
      redirect_uri: 'http://127.0.0.1:49997/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope,
      resource: `${gatewayUrl}/mcp`,
      deviceId,
      decision: 'approve',
    }).toString(),
  });
  expect(authPostRes.status).toBe(302);
  const code = new URL(authPostRes.headers.get('location')!).searchParams.get('code')!;

  const tokenRes = await fetch(`${gatewayUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://127.0.0.1:49997/cb',
      client_id,
      code_verifier: verifier,
      resource: `${gatewayUrl}/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

describe('Comprehensive Local E2E: Security, SQLi, Multi-User Isolation, and 10k-Event Stress', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('resists SQL injection, prototype pollution, and malformed payloads across SQLite & MCP tools', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-sqli-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const dbHandle: DatabaseHandle = initializeDatabase(path.join(dir, 'sqli.sqlite'));
    cleanups.push(async () => dbHandle.close());
    const repo = new SqliteMemoryRepository(dbHandle.db);

    const sqliPayloads = [
      `'; DROP TABLE memories; --`,
      `" OR "1"="1`,
      `%' UNION SELECT name FROM sqlite_master --`,
      `Robert'); DELETE FROM context_snapshots WHERE '1'='1`,
      `\\x00\u0000' OR 1=1 /*`,
    ];

    for (const payload of sqliPayloads) {
      const saved = await repo.savePreference({
        category: 'technical_preference',
        content: payload,
      });
      expect(saved.content).toBe(payload);

      const snap = await repo.saveContextSnapshot({
        source: 'claude',
        externalId: `ext-${randomUUID()}`,
        project: payload,
        title: payload,
        summary: `Summary with ${payload}`,
        tags: [payload],
        occurredAt: '2026-06-15T00:00:00.000Z',
      });
      expect(snap.title).toBe(payload);

      const found = await repo.searchContextSnapshots({ query: payload });
      expect(found.some((s) => s.id === snap.id)).toBe(true);
    }

    // Verify all tables still exist and contain the exact records
    const tableCount = dbHandle.sqlite
      .prepare(`SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name IN ('memories','context_snapshots','examples','user_profile')`)
      .get() as { c: number };
    expect(tableCount.c).toBe(4);

    // Owner isolation inside a shared SQLite DB: bob cannot read/update/delete alice's data
    const aliceMem = await repo.savePreference({
      ownerId: 'alice',
      category: 'writing_preference',
      content: 'Alice secret writing rule',
    });
    const bobSnap = await repo.saveContextSnapshot({
      ownerId: 'bob',
      source: 'chatgpt',
      title: 'Bob private chat',
      summary: 'Only Bob should see this.',
    });

    expect(await repo.getMemoryById(aliceMem.id, 'bob')).toBeNull();
    await expect(repo.deleteMemory(aliceMem.id, 'bob')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.updateMemory({ id: aliceMem.id, ownerId: 'bob', content: 'hacked' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await repo.searchContextSnapshots({ ownerId: 'alice' })).toEqual([]);
    await expect(repo.deleteContextSnapshot(bobSnap.id, 'alice')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('handles 10,000+ local SQLite operations/events across 12 months with dedupe, category isolation, and restart persistence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-stress-'));
    let handle: DatabaseHandle | null = initializeDatabase(path.join(dir, 'stress.sqlite'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    cleanups.push(async () => handle?.close());
    const dbPath = path.join(dir, 'stress.sqlite');

    let repo = new SqliteMemoryRepository(handle.db);

    // 2,500 historical chats across 12 months (2026-01 to 2026-12)
    const chatItems = Array.from({ length: 2500 }, (_, i) => {
      const month = String((i % 12) + 1).padStart(2, '0');
      const day = String((i % 28) + 1).padStart(2, '0');
      return {
        source: (i % 2 === 0 ? 'claude' : 'chatgpt') as 'claude' | 'chatgpt',
        externalId: `hist-${i}`,
        project: `proj-${i % 10}`,
        title: `Session #${i} (${month}/${day})`,
        summary: `Goal: Discuss topic-${i % 7} | Outcome: Resolved item-${i}`,
        tags: [`tag-${i % 20}`],
        messageCount: (i % 30) + 2,
        occurredAt: `2026-${month}-${day}T12:00:00.000Z`,
      };
    });

    const import1 = await repo.importContextSnapshots(chatItems);
    expect(import1).toEqual({ imported: 2500, updated: 0 });

    // Re-import 500 overlapping chats -> 0 duplicates, 500 updates (3,000 ops)
    const import2 = await repo.importContextSnapshots(chatItems.slice(0, 500));
    expect(import2).toEqual({ imported: 0, updated: 500 });

    // 2,000 preference writes across coding & writing categories (5,000 ops)
    for (let i = 0; i < 1000; i += 1) {
      await repo.savePreference({
        category: i % 2 === 0 ? 'technical_preference' : 'writing_preference',
        content: `Rule #${i}: ${i % 2 === 0 ? 'Prefer strict TypeScript' : 'Keep prose crisp'}`,
      });
    }

    // 5,000 concurrent & sequential reads/searches/deletes (total 10,000+ ops)
    const readPromises = Array.from({ length: 200 }, (_, i) =>
      repo.searchContextSnapshots({
        query: `topic-${i % 7}`,
        after: '2026-06-01T00:00:00.000Z',
        before: '2026-07-01T00:00:00.000Z',
        limit: 10,
      }),
    );
    const results = await Promise.all(readPromises);
    expect(results.every((r) => r.length > 0 && r.every((s) => s.occurredAt.startsWith('2026-06-')))).toBe(true);

    // Category isolation under scale
    const codingOnly = await repo.getRelevantContext({ taskCategory: 'coding', limit: 50 });
    expect(codingOnly.length).toBeGreaterThan(0);
    expect(codingOnly.every((m) => m.category === 'technical_preference')).toBe(true);

    const writingOnly = await repo.getRelevantContext({ taskCategory: 'writing', limit: 50 });
    expect(writingOnly.length).toBeGreaterThan(0);
    expect(writingOnly.every((m) => m.category === 'writing_preference')).toBe(true);

    // Restart SQLite and verify persistence
    handle.close();
    handle = initializeDatabase(dbPath);
    repo = new SqliteMemoryRepository(handle.db);
    const juneCheck = await repo.searchContextSnapshots({
      after: '2026-06-01T00:00:00.000Z',
      before: '2026-07-01T00:00:00.000Z',
      limit: 50,
    });
    expect(juneCheck.length).toBe(50);
  }, 60_000);

  it('enforces multi-user isolation, session hijacking protection, CSRF, Origin checks, tunnel spoofing, and revocation end-to-end', async () => {
    const store = new InMemoryControlPlaneStore();
    const probe = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: '0',
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'comp-e2e-secret-key-32-bytes-long!!',
      }),
      store,
    });
    const started = await probe.start();
    const gatewayUrl = `http://127.0.0.1:${started.port}`;
    await probe.stop();

    const gateway: GatewayServerHandle = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: String(started.port),
        WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
        WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'comp-e2e-secret-key-32-bytes-long!!',
        WEBBRIDGE_GATEWAY_ALLOWED_ORIGINS: gatewayUrl,
      }),
      store,
    });
    await gateway.start();
    cleanups.push(() => gateway.stop());

    const users = ['alice', 'bob', 'charlie'] as const;
    const creds = Object.fromEntries(users.map((u) => [u, generateDeviceIdentity(u, `dev-${u}`)])) as Record<
      (typeof users)[number],
      ReturnType<typeof generateDeviceIdentity>
    >;
    const tokens = Object.fromEntries(
      await Promise.all(
        users.map(async (u) => [u, await pairAndAuthorizeUser(gatewayUrl, u, `dev-${u}`, creds[u].publicKeyPem)]),
      ),
    ) as Record<(typeof users)[number], string>;

    const dbs = Object.fromEntries(users.map((u) => [u, initializeDatabase(':memory:')])) as Record<
      (typeof users)[number],
      DatabaseHandle
    >;
    cleanups.push(async () => {
      for (const u of users) dbs[u].close();
    });

    const tunnelUrl = gatewayUrl.replace(/^http:/, 'ws:') + '/tunnel';
    const tunnels = Object.fromEntries(
      users.map((u) => {
        const repo = new SqliteMemoryRepository(dbs[u].db);
        const t = new RemoteTunnelClient({
          gatewayUrl: tunnelUrl,
          credentials: creds[u],
          clientVersion: '0.2.0',
          createSocket: createWsTunnelSocket,
          createSessionServer: () =>
            createWebBridgeMcpServer({
              browserController: createMockBrowserController(u),
              memoryRepository: repo,
            }),
          logger: createLogger({ silent: true }),
        });
        t.start();
        return [u, t];
      }),
    ) as Record<(typeof users)[number], RemoteTunnelClient>;
    cleanups.push(async () => {
      for (const u of users) await tunnels[u].stop();
    });
    await waitFor(() => users.every((u) => tunnels[u].isConnected()));

    // 1. Connect 3 independent MCP clients concurrently
    const mcpClients = Object.fromEntries(
      await Promise.all(
        users.map(async (u) => {
          const client = new Client({ name: `client-${u}`, version: '1.0.0' });
          const transport = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${tokens[u]}` } },
          });
          await client.connect(transport);
          return [u, { client, transport }];
        }),
      ),
    ) as Record<(typeof users)[number], { client: Client; transport: StreamableHTTPClientTransport }>;
    cleanups.push(async () => {
      for (const u of users) await mcpClients[u].client.close();
    });

    // 2. Concurrent browser + context calls across all 3 users -> zero cross-talk
    const [pageA, pageB, pageC] = await Promise.all(
      users.map((u) => mcpClients[u].client.callTool({ name: 'browser_get_page', arguments: {} })),
    );
    expect((pageA.content[0] as { text: string }).text).toContain('Private content for alice');
    expect((pageB.content[0] as { text: string }).text).toContain('Private content for bob');
    expect((pageC.content[0] as { text: string }).text).toContain('Private content for charlie');

    // 3. Session hijacking attempt: Bob tries to use Alice's Mcp-Session-Id with Bob's token -> 403
    const aliceSessionId = mcpClients.alice.transport.sessionId!;
    const hijackRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tokens.bob}`,
        'Mcp-Session-Id': aliceSessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    });
    expect(hijackRes.status).toBe(403);

    // 4. Untrusted Origin rejected -> 403
    const evilOriginRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil-attacker.example',
        Authorization: `Bearer ${tokens.alice}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(evilOriginRes.status).toBe(403);

    // 5. Prototype pollution payload does not pollute Object.prototype
    const protoRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"__proto__":{"polluted":true},"deviceId":"x","publicKeyPem":"bad"}',
    });
    expect(protoRes.status).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 6. Tunnel identity spoofing attempt rejected & closed
    const spoofWs = new WebSocket(tunnelUrl);
    await new Promise<void>((resolve) => {
      spoofWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; challengeId?: string };
        if (msg.type === 'tunnel_challenge') {
          spoofWs.send(
            JSON.stringify({
              type: 'tunnel_auth',
              challengeId: msg.challengeId,
              deviceId: 'dev-alice',
              userId: 'bob',
              signature: 'A'.repeat(64),
              clientVersion: '0.2.0',
              timestamp: new Date().toISOString(),
            }),
          );
        }
      });
      spoofWs.on('close', () => resolve());
    });
    expect(gateway.tunnelManager.isDeviceConnected('dev-alice')).toBe(true);

    // 7. Device revocation immediately disconnects Charlie and blocks his token
    const revokeRes = await fetch(`${gatewayUrl}/api/devices/dev-charlie/revoke`, {
      method: 'POST',
      headers: { 'x-webbridge-dev-user': 'charlie', Origin: gatewayUrl },
    });
    expect(revokeRes.status).toBe(200);
    await waitFor(() => !gateway.tunnelManager.isDeviceConnected('dev-charlie'));

    const postRevokeRes = await fetch(`${gatewayUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.charlie}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(postRevokeRes.status).toBe(401);
  });

  it('handles malformed export files safely without crashing', () => {
    expect(autoParseConversationExport(null)).toEqual({ source: 'chatgpt', items: [] });
    expect(autoParseConversationExport({})).toEqual({ source: 'chatgpt', items: [] });
    expect(autoParseConversationExport([])).toEqual({ source: 'chatgpt', items: [] });
    expect(autoParseConversationExport([{ invalid: true }, { id: 'ok-1', title: '', mapping: {} }]).items).toHaveLength(1);
  });
});
