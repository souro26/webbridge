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
  type GatewayServerHandle,
} from '@webbridge/gateway';
import { initializeDatabase, SqliteMemoryRepository, type DatabaseHandle } from '@webbridge/memory-core';
import WebSocket from 'ws';
import { createLogger } from '../../apps/mcp-server/src/logger.js';
import { createWebBridgeMcpServer } from '../../apps/mcp-server/src/services/server.js';
import { generateDeviceIdentity } from '../../apps/mcp-server/src/transport/deviceAuth.js';
import {
  RemoteTunnelClient,
  type TunnelSocketLike,
} from '../../apps/mcp-server/src/transport/tunnelTransport.js';

function createMockBrowserController(): BrowserController {
  return {
    getStatus: async () => ({
      extensionConnected: false,
      activeTab: null,
      lastError: null,
    }),
    openTab: async (input) => ({ tabId: 1, url: input.url, title: 'Tab' }),
    navigate: async (input) => ({ tabId: input.tabId ?? 1, url: input.url, title: 'Tab' }),
    getPage: async () => ({
      tabId: 1,
      url: 'https://example.com',
      title: 'Example',
      text: 'Example',
      elements: [],
      meta: { untrustedContent: true },
    }),
    click: async () => ({ ok: true }),
    type: async () => ({ ok: true }),
    scroll: async () => ({ ok: true, x: 0, y: 0 }),
    screenshot: async () => ({
      tabId: 1,
      url: 'https://example.com',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 1,
      height: 1,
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

async function authorizeClientToken(
  gatewayUrl: string,
  userId: string,
  deviceId: string,
  clientName: string,
): Promise<string> {
  const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: ['http://127.0.0.1:49999/callback'],
    }),
  });
  expect(regRes.status).toBe(201);
  const regJson = (await regRes.json()) as { client_id: string };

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
  const cookiePair = (authGetRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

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
  const code = location.searchParams.get('code')!;

  const tokenRes = await fetch(`${gatewayUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://127.0.0.1:49999/callback',
      client_id: regJson.client_id,
      code_verifier: verifier,
      resource: `${gatewayUrl}/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

function parseToolJson<T>(result: { content: Array<{ type: string; text?: string }> }): T {
  const text = result.content[0]?.text ?? '{}';
  return JSON.parse(text) as T;
}

describe('Style Memory cross-client remote MCP regression', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('shares consistent SQLite-backed memories across two independent remote MCP clients and across Companion restart', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-cross-client-'));
    cleanups.push(async () => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
    const dbPath = path.join(tempDir, 'webbridge.sqlite');

    const store = new InMemoryControlPlaneStore();
    const probeConfig = loadGatewayConfig({
      NODE_ENV: 'test',
      WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
      WEBBRIDGE_GATEWAY_PORT: '0',
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'style-memory-cross-client-secret-32b!',
    });
    const probeGw = createGatewayServer({ config: probeConfig, store });
    const started = await probeGw.start();
    const gatewayUrl = `http://127.0.0.1:${started.port}`;
    await probeGw.stop();

    const alignedConfig = loadGatewayConfig({
      NODE_ENV: 'test',
      WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
      WEBBRIDGE_GATEWAY_PORT: String(started.port),
      WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
      WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH: 'true',
      WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'style-memory-cross-client-secret-32b!',
    });
    const gateway: GatewayServerHandle = createGatewayServer({ config: alignedConfig, store });
    await gateway.start();
    cleanups.push(async () => {
      await gateway.stop();
    });

    const userId = 'user-cross-1';
    const identity = generateDeviceIdentity(userId, 'dev-cross-1');

    // Pair the Companion device
    const startRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: identity.deviceId,
        publicKeyPem: identity.publicKeyPem,
        deviceName: 'Cross-Client Companion',
      }),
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

    // Issue two independent OAuth tokens (simulating Claude.ai and ChatGPT Web)
    const claudeToken = await authorizeClientToken(
      gatewayUrl,
      userId,
      identity.deviceId,
      'Claude.ai Remote MCP',
    );
    const chatgptToken = await authorizeClientToken(
      gatewayUrl,
      userId,
      identity.deviceId,
      'ChatGPT Web Remote MCP',
    );

    const tunnelUrl = gatewayUrl.replace(/^http:/, 'ws:') + '/tunnel';
    const startCompanion = async () => {
      const dbHandle: DatabaseHandle = initializeDatabase(dbPath);
      const memoryRepository = new SqliteMemoryRepository(dbHandle.db);
      const logger = createLogger({ silent: true });
      const tunnel = new RemoteTunnelClient({
        gatewayUrl: tunnelUrl,
        credentials: identity,
        clientVersion: '0.2.0',
        createSocket: createWsTunnelSocket,
        createSessionServer: () =>
          createWebBridgeMcpServer({
            browserController: createMockBrowserController(),
            memoryRepository,
            logger,
          }),
        logger,
      });
      tunnel.start();
      await waitForConnected(tunnel);
      return {
        stop: async () => {
          await tunnel.stop();
          dbHandle.close();
        },
      };
    };

    let companion = await startCompanion();
    cleanups.push(async () => {
      await companion.stop();
    });

    const connectMcpClient = async (name: string, token: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name, version: '0.2.0' });
      await client.connect(transport);
      cleanups.push(async () => {
        await client.close();
      });
      return client;
    };

    const claudeClient = await connectMcpClient('claude-web-sim', claudeToken);
    const chatgptClient = await connectMcpClient('chatgpt-web-sim', chatgptToken);

    // 1. Claude.ai saves a writing preference, a technical preference, and a pending feedback memory
    const savedWriting = parseToolJson<{ memory: { id: string; approvalStatus: string } }>(
      (await claudeClient.callTool({
        name: 'save_preference',
        arguments: {
          category: 'writing_preference',
          content: 'Avoid marketing hype and keep prose crisp.',
        },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    expect(savedWriting.memory.approvalStatus).toBe('approved');
    const writingId = savedWriting.memory.id;

    const savedTech = parseToolJson<{ memory: { id: string } }>(
      (await claudeClient.callTool({
        name: 'save_preference',
        arguments: {
          category: 'technical_preference',
          content: 'Always use strict TypeScript without any.',
        },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    const techId = savedTech.memory.id;

    const feedbackRes = parseToolJson<{ pendingMemory?: { id: string; approvalStatus: string } }>(
      (await claudeClient.callTool({
        name: 'save_user_feedback',
        arguments: {
          taskCategory: 'writing',
          originalContent: 'We are thrilled to announce our revolutionary solution.',
          revisedContent: 'We released the new version today.',
          extractedPreference: {
            category: 'tone_formatting',
            content: 'Use plain factual announcements without superlatives.',
          },
        },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    expect(feedbackRes.pendingMemory?.approvalStatus).toBe('pending');
    const pendingId = feedbackRes.pendingMemory!.id;

    // 2. ChatGPT Web queries coding context -> sees technical_preference, NOT writing_preference or pending
    const codingMem = parseToolJson<{ memories: Array<{ id: string; content: string }> }>(
      (await chatgptClient.callTool({
        name: 'get_relevant_context',
        arguments: { taskCategory: 'coding' },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    expect(codingMem.memories.map((m) => m.id)).toContain(techId);
    expect(codingMem.memories.map((m) => m.id)).not.toContain(writingId);
    expect(codingMem.memories.map((m) => m.id)).not.toContain(pendingId);

    // 3. ChatGPT Web queries writing context -> sees writing_preference, NOT technical_preference
    const writingMem = parseToolJson<{ memories: Array<{ id: string }> }>(
      (await chatgptClient.callTool({
        name: 'get_relevant_context',
        arguments: { taskCategory: 'writing' },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    expect(writingMem.memories.map((m) => m.id)).toContain(writingId);
    expect(writingMem.memories.map((m) => m.id)).not.toContain(techId);

    // 4. ChatGPT Web updates technical_preference, approves pending memory, and deletes writing_preference
    await chatgptClient.callTool({
      name: 'update_memory',
      arguments: {
        id: techId,
        content: 'Use strict TypeScript with explicit return types and zero any.',
      },
    });
    await chatgptClient.callTool({
      name: 'update_memory',
      arguments: {
        id: pendingId,
        approvalStatus: 'approved',
      },
    });
    await chatgptClient.callTool({
      name: 'delete_memory',
      arguments: { id: writingId },
    });

    // 5. Claude.ai immediately sees consistent state across sessions
    const claudeWritingAfter = parseToolJson<{ memories: Array<{ id: string }> }>(
      (await claudeClient.callTool({
        name: 'get_relevant_context',
        arguments: { taskCategory: 'writing' },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    expect(claudeWritingAfter.memories.map((m) => m.id)).toContain(pendingId);
    expect(claudeWritingAfter.memories.map((m) => m.id)).not.toContain(writingId);

    // 6. Restart Companion Daemon (close tunnel + SQLite, reopen same SQLite file + reconnect tunnel)
    await companion.stop();
    companion = await startCompanion();

    // Old MCP sessions are invalidated on Companion disconnect; clients establish fresh MCP sessions.
    const chatgptClient2 = await connectMcpClient('chatgpt-web-sim-reconnected', chatgptToken);
    const claudeClient2 = await connectMcpClient('claude-web-sim-reconnected', claudeToken);

    // Brand-new MCP sessions must still see the exact persisted SQLite state (no session-local memory)
    const chatgptCodingAfterRestart = parseToolJson<{
      memories: Array<{ id: string; content: string }>;
    }>(
      (await chatgptClient2.callTool({
        name: 'get_relevant_context',
        arguments: { taskCategory: 'coding' },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    const persistedTech = chatgptCodingAfterRestart.memories.find((m) => m.id === techId);
    expect(persistedTech?.content).toBe(
      'Use strict TypeScript with explicit return types and zero any.',
    );

    const claudeWritingAfterRestart = parseToolJson<{ memories: Array<{ id: string }> }>(
      (await claudeClient2.callTool({
        name: 'get_relevant_context',
        arguments: { taskCategory: 'writing' },
      })) as { content: Array<{ type: string; text?: string }> },
    );
    expect(claudeWritingAfterRestart.memories.map((m) => m.id)).toContain(pendingId);
    expect(claudeWritingAfterRestart.memories.map((m) => m.id)).not.toContain(writingId);
  });
});
