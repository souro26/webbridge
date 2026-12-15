import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createGatewayServer,
  loadGatewayConfig,
  SqliteControlPlaneStore,
} from '@webbridge/gateway';
import { initializeDatabase, SqliteMemoryRepository } from '@webbridge/memory-core';
import {
  BridgeWireMessageSchema,
  type BridgeRequestMessage,
  type TabInfo,
} from '@webbridge/shared';
import WebSocket from 'ws';
import { SitePermissionManager } from '../../apps/extension/src/background/sitePermissions.js';
import { loadConfig } from '../../apps/mcp-server/src/config.js';
import type { Logger } from '../../apps/mcp-server/src/logger.js';
import { pairDeviceWithGateway } from '../../apps/mcp-server/src/services/pairingCli.js';
import {
  createWebBridgeMcpServer,
  startWebBridgeServer,
} from '../../apps/mcp-server/src/services/server.js';
import { DevFileDeviceCredentialStore } from '../../apps/mcp-server/src/transport/deviceAuth.js';
import { TransportBrowserController } from '@webbridge/browser-core';
import { LocalhostWebSocketTransport } from '../../apps/mcp-server/src/transport/websocketTransport.js';

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to get free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Simulates the Chrome Extension background WebSocket client backed by
 * a real SitePermissionManager and an authoritative in-memory Chrome tabs table.
 * Note: Uses mocked Chrome tabs state rather than a live Chromium browser.
 */
class MockChromeExtensionClient {
  private ws: WebSocket | null = null;
  private nextTabId = 1257643760;
  public readonly tabs = new Map<number, TabInfo>();
  public readonly permissions = new SitePermissionManager({
    defaultPolicy: 'allow_explicit_only',
    rules: [
      { pattern: 'example.com', decision: 'allow', updatedAt: new Date().toISOString() },
      { pattern: 'example.org', decision: 'allow', updatedAt: new Date().toISOString() },
    ],
  });

  seedTab(tab: TabInfo): void {
    this.tabs.set(tab.id, tab);
  }

  async connect(bridgePort: number, token: string): Promise<void> {
    this.ws = new WebSocket(`ws://127.0.0.1:${bridgePort}`);
    await new Promise<void>((resolve, reject) => {
      const sock = this.ws!;
      sock.once('open', () => {
        sock.send(
          JSON.stringify({
            type: 'auth_hello',
            requestId: randomUUID(),
            token,
            clientVersion: '0.1.0',
            timestamp: new Date().toISOString(),
          }),
        );
      });
      sock.on('message', (raw) => {
        const parsed = BridgeWireMessageSchema.parse(JSON.parse(String(raw)));
        if (parsed.type === 'auth_ack') {
          if (parsed.authenticated) resolve();
          else reject(new Error('Extension auth failed'));
          return;
        }
        if (parsed.type === 'request') {
          this.handleRequest(sock, parsed);
        }
      });
      sock.once('error', reject);
    });
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }

  private handleRequest(sock: WebSocket, req: BridgeRequestMessage): void {
    const replyOk = (payload: unknown) => {
      sock.send(
        JSON.stringify({
          type: 'response',
          requestId: req.requestId,
          correlationId: req.correlationId,
          ok: true,
          payload,
          timestamp: new Date().toISOString(),
        }),
      );
    };
    const replyErr = (code: string, message: string) => {
      sock.send(
        JSON.stringify({
          type: 'response',
          requestId: req.requestId,
          correlationId: req.correlationId,
          ok: false,
          error: { code, message, correlationId: req.correlationId },
          timestamp: new Date().toISOString(),
        }),
      );
    };

    if (req.action === 'browser_new_tab') {
      const url = typeof req.payload.url === 'string' ? req.payload.url : 'about:blank';
      const check = this.permissions.checkUrl(url);
      if (!check.allowed) {
        replyErr('PERMISSION_DENIED', check.reason);
        return;
      }
      const active = req.payload.active !== false;
      if (active) {
        for (const existing of this.tabs.values()) {
          if (existing.windowId === 1) existing.active = false;
        }
      }
      const tab: TabInfo = {
        id: this.nextTabId++,
        windowId: 1,
        title: url.includes('example.org') ? 'Example Org' : 'Example Domain',
        url,
        active,
        index: this.tabs.size,
      };
      this.tabs.set(tab.id, tab);
      replyOk({ tab });
      return;
    }

    if (req.action === 'browser_get_tabs') {
      const scope = (req.payload.scope as string) ?? 'active';
      const includeUrl = Boolean(req.payload.includeUrl);
      const limit = typeof req.payload.limit === 'number' ? req.payload.limit : 10;
      const candidates = Array.from(this.tabs.values()).filter((t) =>
        scope === 'active' ? t.active : true,
      );
      const visible: TabInfo[] = [];
      for (const tab of candidates) {
        if (visible.length >= (scope === 'active' ? 1 : limit)) break;
        if (!this.permissions.checkUrl(tab.url).allowed) continue;
        visible.push({
          id: tab.id,
          windowId: tab.windowId,
          title: tab.title,
          ...(includeUrl && tab.url ? { url: tab.url } : {}),
          active: tab.active,
          index: tab.index,
        });
      }
      replyOk({ tabs: visible });
      return;
    }

    if (req.action === 'browser_get_page') {
      const tabId = req.payload.tabId as number | undefined;
      const target =
        tabId !== undefined
          ? this.tabs.get(tabId)
          : Array.from(this.tabs.values()).find((t) => t.active);
      if (!target) {
        replyErr('TAB_NOT_FOUND', 'Target browser tab not found');
        return;
      }
      const check = this.permissions.checkUrl(target.url);
      if (!check.allowed) {
        replyErr('PERMISSION_DENIED', check.reason);
        return;
      }
      replyOk({
        tabId: target.id,
        url: target.url ?? '',
        title: target.title,
        text: `Page text for ${target.url}`,
        elements: [],
        extractedAt: new Date().toISOString(),
      });
      return;
    }

    replyErr('EXTENSION_ERROR', `Unsupported test action: ${req.action}`);
  }
}

async function authorizeClient(gatewayUrl: string, userId: string, deviceId: string): Promise<string> {
  const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Browser Path Test',
      redirect_uris: ['http://127.0.0.1:49996/cb'],
    }),
  });
  const { client_id } = (await regRes.json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const state = randomBytes(8).toString('hex');

  const authGetUrl = new URL(`${gatewayUrl}/oauth/authorize`);
  authGetUrl.searchParams.set('response_type', 'code');
  authGetUrl.searchParams.set('client_id', client_id);
  authGetUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:49996/cb');
  authGetUrl.searchParams.set('code_challenge', challenge);
  authGetUrl.searchParams.set('code_challenge_method', 'S256');
  authGetUrl.searchParams.set('state', state);
  authGetUrl.searchParams.set('scope', 'mcp:tools');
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
      redirect_uri: 'http://127.0.0.1:49996/cb',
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
      redirect_uri: 'http://127.0.0.1:49996/cb',
      code_verifier: verifier,
      resource: `${gatewayUrl}/mcp`,
    }).toString(),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return access_token;
}

describe('Remote & local browser control regression suite (create -> list -> read)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('covers create->list->read, denied tabs, TAB_NOT_FOUND, denied navigation, concurrency, reconnection, and local vs remote parity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bc-path-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    const gwPort = await getFreePort();
    const gatewayUrl = `http://127.0.0.1:${gwPort}`;
    const gwDbPath = path.join(dir, 'gateway.sqlite');
    const gateway = createGatewayServer({
      config: loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: String(gwPort),
        WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
        WEBBRIDGE_GATEWAY_DB_PATH: gwDbPath,
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'browser-path-test-secret-32-bytes!',
      }),
      store: new SqliteControlPlaneStore(gwDbPath),
    });
    cleanups.push(() => gateway.stop());
    await gateway.start();

    const credPath = path.join(dir, 'device-credentials.json');
    const credStore = new DevFileDeviceCredentialStore(credPath);
    await pairDeviceWithGateway({
      gatewayUrl,
      credentialStore: credStore,
      deviceId: 'dev-bc-1',
      pollIntervalMs: 50,
      timeoutMs: 5000,
      onPrompt: (info) => {
        void (async () => {
          const getRes = await fetch(info.verificationUri, {
            headers: { 'x-webbridge-dev-user': 'user-bc' },
          });
          const html = await getRes.text();
          const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!;
          const cookie = (getRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
          await fetch(`${gatewayUrl}/api/pairing/approve`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-webbridge-dev-user': 'user-bc',
              Origin: gatewayUrl,
              Cookie: cookie,
            },
            body: JSON.stringify({ pairingCode: info.pairingCode, csrf_token: csrf }),
          });
        })();
      },
    });

    const bridgePort = await getFreePort();
    const bridgeToken = 'browser-path-bridge-token-1234';
    const ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\wb-bc-${Date.now()}`
        : path.join(dir, 'ipc', 'c.sock');

    const runtime = await startWebBridgeServer(
      {
        ...loadConfig(),
        bridgePort,
        bridgeAuthToken: bridgeToken,
        dbPath: path.join(dir, 'companion.sqlite'),
        tokenFilePath: path.join(dir, 'token'),
        ipcPath,
        gatewayUrl,
        deviceCredentialPath: credPath,
      },
      noopLogger,
      { daemonOnly: true },
    );
    cleanups.push(() => runtime.stop());
    await waitFor(() => Boolean(runtime.tunnelClient?.isConnected()));

    const ext = new MockChromeExtensionClient();
    cleanups.push(async () => ext.close());
    // Seed an existing permitted tab (3) and an existing denied tab (4)
    ext.seedTab({
      id: 100,
      windowId: 1,
      title: 'Existing Example Org',
      url: 'https://example.org/',
      active: true,
      index: 0,
    });
    ext.seedTab({
      id: 101,
      windowId: 1,
      title: 'Denied Secret Site',
      url: 'https://evil.example.net/',
      active: false,
      index: 1,
    });
    await ext.connect(bridgePort, bridgeToken);

    const token = await authorizeClient(gatewayUrl, 'user-bc', 'dev-bc-1');
    const remoteClient = new Client({ name: 'remote-bc', version: '1.0.0' });
    cleanups.push(() => remoteClient.close());
    await remoteClient.connect(
      new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );

    // 3 & 4: Existing permitted tab appears; denied tab is excluded
    const initialTabsRes = await remoteClient.callTool({
      name: 'browser_get_tabs',
      arguments: { scope: 'all', includeUrl: true, limit: 10 },
    });
    const initialTabs = (
      JSON.parse((initialTabsRes.content[0] as { text: string }).text) as { tabs: TabInfo[] }
    ).tabs;
    expect(initialTabs.map((t) => t.id)).toEqual([100]);

    // 1 & 2 & 7: Create permitted tab -> list it -> extract its page with exact same tabId
    const newTabRes = await remoteClient.callTool({
      name: 'browser_new_tab',
      arguments: { url: 'https://example.com/', active: true },
    });
    const createdTab = (
      JSON.parse((newTabRes.content[0] as { text: string }).text) as { tab: TabInfo }
    ).tab;
    expect(typeof createdTab.id).toBe('number');

    const activeTabsRes = await remoteClient.callTool({
      name: 'browser_get_tabs',
      arguments: { scope: 'active', includeUrl: true, limit: 10 },
    });
    const activeTabs = (
      JSON.parse((activeTabsRes.content[0] as { text: string }).text) as { tabs: TabInfo[] }
    ).tabs;
    expect(activeTabs).toHaveLength(1);
    expect(activeTabs[0]?.id).toBe(createdTab.id);
    expect(activeTabs[0]?.url).toBe('https://example.com/');

    const pageRes = await remoteClient.callTool({
      name: 'browser_get_page',
      arguments: { tabId: createdTab.id, includeElements: true, maxLength: 50000 },
    });
    expect(pageRes.isError).not.toBe(true);
    const pageJson = JSON.parse((pageRes.content[0] as { text: string }).text) as {
      tabId: number;
      url: string;
      text: string;
    };
    expect(pageJson.tabId).toBe(createdTab.id);
    expect(pageJson.text).toContain('https://example.com/');

    // 5: Nonexistent tab ID returns TAB_NOT_FOUND
    const missingTabRes = await remoteClient.callTool({
      name: 'browser_get_page',
      arguments: { tabId: 99999999 },
    });
    expect(missingTabRes.isError).toBe(true);
    expect(JSON.parse((missingTabRes.content[0] as { text: string }).text).code).toBe(
      'TAB_NOT_FOUND',
    );

    // 6: Tab navigated to a denied origin cannot be read
    ext.tabs.set(createdTab.id, {
      ...createdTab,
      url: 'https://denied.example.net/secret',
      title: 'Denied',
    });
    const deniedPageRes = await remoteClient.callTool({
      name: 'browser_get_page',
      arguments: { tabId: createdTab.id },
    });
    expect(deniedPageRes.isError).toBe(true);
    expect(JSON.parse((deniedPageRes.content[0] as { text: string }).text).code).toBe(
      'PERMISSION_DENIED',
    );

    // Restore permitted URL on createdTab for concurrency test
    ext.tabs.set(createdTab.id, createdTab);

    // 8: Concurrent requests do not cross-contaminate responses
    const [r1, r2] = await Promise.all([
      remoteClient.callTool({ name: 'browser_get_page', arguments: { tabId: 100 } }),
      remoteClient.callTool({ name: 'browser_get_page', arguments: { tabId: createdTab.id } }),
    ]);
    expect(JSON.parse((r1.content[0] as { text: string }).text).tabId).toBe(100);
    expect(JSON.parse((r2.content[0] as { text: string }).text).tabId).toBe(createdTab.id);

    // 9: Extension reconnection does not leave stale tab state
    ext.close();
    ext.tabs.delete(createdTab.id);
    const remainingTab = ext.tabs.get(100);
    if (remainingTab) remainingTab.active = true;
    await ext.connect(bridgePort, bridgeToken);
    const afterReconnectRes = await remoteClient.callTool({
      name: 'browser_get_page',
      arguments: { tabId: createdTab.id },
    });
    expect(afterReconnectRes.isError).toBe(true);
    expect(JSON.parse((afterReconnectRes.content[0] as { text: string }).text).code).toBe(
      'TAB_NOT_FOUND',
    );

    // 10: Local and remote MCP paths behave consistently on identical underlying transport
    const localPort = await getFreePort();
    const localWs = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port: localPort,
      authToken: 'local-parity-token-1234',
      logger: noopLogger,
    });
    await localWs.start();
    cleanups.push(() => localWs.stop());
    const localExt = new MockChromeExtensionClient();
    localExt.seedTab({
      id: 100,
      windowId: 1,
      title: 'Existing Example Org',
      url: 'https://example.org/',
      active: true,
      index: 0,
    });
    await localExt.connect(localPort, 'local-parity-token-1234');
    cleanups.push(async () => localExt.close());

    const localDb = initializeDatabase(':memory:');
    cleanups.push(async () => localDb.close());
    const localMcpServer = createWebBridgeMcpServer({
      browserController: new TransportBrowserController(localWs),
      memoryRepository: new SqliteMemoryRepository(localDb.db),
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    await localMcpServer.connect(sTrans);
    const localClient = new Client({ name: 'local-parity', version: '1.0.0' });
    await localClient.connect(cTrans);
    cleanups.push(() => localClient.close());

    const [remoteTabs, localTabs] = await Promise.all([
      remoteClient.callTool({ name: 'browser_get_tabs', arguments: { scope: 'active', includeUrl: true } }),
      localClient.callTool({ name: 'browser_get_tabs', arguments: { scope: 'active', includeUrl: true } }),
    ]);
    expect(JSON.parse((remoteTabs.content[0] as { text: string }).text)).toEqual(
      JSON.parse((localTabs.content[0] as { text: string }).text),
    );
  }, 25_000);
});
