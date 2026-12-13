import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createGatewayServer,
  loadGatewayConfig,
  SqliteControlPlaneStore,
} from '@webbridge/gateway';
import {
  loadConfig,
  toGatewayHttpBaseUrl,
  toTunnelWsUrl,
} from '../../apps/mcp-server/src/config.js';
import type { Logger } from '../../apps/mcp-server/src/logger.js';
import { pairDeviceWithGateway } from '../../apps/mcp-server/src/services/pairingCli.js';
import {
  startWebBridgeServer,
  type WebBridgeRuntime,
} from '../../apps/mcp-server/src/services/server.js';
import { DevFileDeviceCredentialStore } from '../../apps/mcp-server/src/transport/deviceAuth.js';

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

async function authorizeClientForDevice(
  gatewayUrl: string,
  userId: string,
  deviceId: string,
): Promise<string> {
  const regRes = await fetch(`${gatewayUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Companion Wiring Test Client',
      redirect_uris: ['http://127.0.0.1:49997/cb'],
    }),
  });
  const { client_id } = (await regRes.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const state = randomBytes(8).toString('hex');

  const authGetUrl = new URL(`${gatewayUrl}/oauth/authorize`);
  authGetUrl.searchParams.set('response_type', 'code');
  authGetUrl.searchParams.set('client_id', client_id);
  authGetUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:49997/cb');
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
      redirect_uri: 'http://127.0.0.1:49997/cb',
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
      redirect_uri: 'http://127.0.0.1:49997/cb',
      code_verifier: verifier,
      resource: `${gatewayUrl}/mcp`,
    }).toString(),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return access_token;
}

describe('Companion Daemon <-> Remote Gateway wiring', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('normalizes gateway HTTP/WS URLs and rejects invalid schemes', () => {
    expect(toTunnelWsUrl('http://127.0.0.1:8787')).toBe('ws://127.0.0.1:8787/tunnel');
    expect(toTunnelWsUrl('https://gw.example.com/')).toBe('wss://gw.example.com/tunnel');
    expect(toTunnelWsUrl('wss://gw.example.com/custom')).toBe('wss://gw.example.com/custom');
    expect(() => toTunnelWsUrl('ftp://gw.example.com')).toThrow();

    expect(toGatewayHttpBaseUrl('ws://127.0.0.1:8787/tunnel')).toBe('http://127.0.0.1:8787');
    expect(toGatewayHttpBaseUrl('https://gw.example.com/')).toBe('https://gw.example.com');
  });

  it('fails explicitly when device credentials are missing or invalid without bypassing pairing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-missing-cred-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    const credPath = path.join(dir, 'device-credentials.json');
    const store = new DevFileDeviceCredentialStore(credPath);
    const bridgePort = await getFreePort();
    const ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\wb-missing-${Date.now()}`
        : path.join(dir, 'ipc', 'c.sock');

    await expect(
      startWebBridgeServer(
        {
          ...loadConfig(),
          bridgePort,
          bridgeAuthToken: 'missing-cred-test-token-1234',
          dbPath: path.join(dir, 'db.sqlite'),
          tokenFilePath: path.join(dir, 'token'),
          ipcPath,
          deviceCredentialPath: credPath,
        },
        noopLogger,
        { daemonOnly: true, gatewayUrl: 'http://127.0.0.1:8787', deviceCredentialStore: store },
      ),
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(fs.existsSync(credPath)).toBe(false);

    // Corrupted credentials are also rejected
    fs.writeFileSync(credPath, '{"deviceId":"bad"}');
    await expect(
      startWebBridgeServer(
        {
          ...loadConfig(),
          bridgePort,
          bridgeAuthToken: 'missing-cred-test-token-1234',
          dbPath: path.join(dir, 'db.sqlite'),
          tokenFilePath: path.join(dir, 'token'),
          ipcPath,
          deviceCredentialPath: credPath,
        },
        noopLogger,
        { daemonOnly: true, gatewayUrl: 'http://127.0.0.1:8787', deviceCredentialStore: store },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('pairs via gateway protocol, connects Companion Daemon outbound tunnel, serves multiple MCP sessions, reconnects on restart, and shuts down cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-comp-gw-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const gwDbPath = path.join(dir, 'gateway.sqlite');
    const credPath = path.join(dir, 'device-credentials.json');
    const credStore = new DevFileDeviceCredentialStore(credPath);

    const gwPort = await getFreePort();
    const gatewayUrl = `http://127.0.0.1:${gwPort}`;
    const makeGwConfig = () =>
      loadGatewayConfig({
        NODE_ENV: 'test',
        WEBBRIDGE_GATEWAY_HOST: '127.0.0.1',
        WEBBRIDGE_GATEWAY_PORT: String(gwPort),
        WEBBRIDGE_GATEWAY_PUBLIC_URL: gatewayUrl,
        WEBBRIDGE_GATEWAY_DB_PATH: gwDbPath,
        WEBBRIDGE_GATEWAY_TOKEN_SECRET: 'companion-wiring-secret-32-bytes!',
      });

    let gateway = createGatewayServer({
      config: makeGwConfig(),
      store: new SqliteControlPlaneStore(gwDbPath),
    });
    cleanups.push(() => gateway.stop());
    await gateway.start();

    // 1. Pair device using pairDeviceWithGateway() + browser CSRF approval
    const pairingPromise = pairDeviceWithGateway({
      gatewayUrl,
      credentialStore: credStore,
      deviceId: 'dev-wired-1',
      deviceName: 'Test Workstation',
      pollIntervalMs: 50,
      timeoutMs: 5000,
      onPrompt: (info) => {
        void (async () => {
          const pairGet = await fetch(info.verificationUri, {
            headers: { 'x-webbridge-dev-user': 'user-wired' },
          });
          const html = await pairGet.text();
          const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!;
          const cookie = (pairGet.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

          await fetch(`${gatewayUrl}/api/pairing/approve`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-webbridge-dev-user': 'user-wired',
              Origin: gatewayUrl,
              Cookie: cookie,
            },
            body: JSON.stringify({ pairingCode: info.pairingCode, csrf_token: csrf }),
          });
        })();
      },
    });

    const publicIdentity = await pairingPromise;
    expect(publicIdentity.deviceId).toBe('dev-wired-1');
    expect(publicIdentity.userId).toBe('user-wired');
    expect((publicIdentity as unknown as Record<string, unknown>).privateKeyPem).toBeUndefined();

    // Re-pairing without --force is rejected
    await expect(
      pairDeviceWithGateway({ gatewayUrl, credentialStore: credStore }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // 2. Start Companion Daemon with gatewayUrl -> connects outbound tunnel automatically
    const bridgePort = await getFreePort();
    const ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\wb-wired-${Date.now()}`
        : path.join(dir, 'ipc', 'c.sock');

    const runtime: WebBridgeRuntime = await startWebBridgeServer(
      {
        ...loadConfig(),
        bridgePort,
        bridgeAuthToken: 'wired-companion-token-1234',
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

    await waitFor(
      () =>
        Boolean(runtime.tunnelClient?.isConnected()) &&
        gateway.tunnelManager.isDeviceConnected('dev-wired-1'),
    );

    // 3. Connect two concurrent remote MCP sessions through the Gateway
    const token = await authorizeClientForDevice(gatewayUrl, 'user-wired', 'dev-wired-1');
    const c1 = new Client({ name: 'remote-1', version: '1.0.0' });
    const c2 = new Client({ name: 'remote-2', version: '1.0.0' });
    cleanups.push(() => c1.close());
    cleanups.push(() => c2.close());

    await Promise.all([
      c1.connect(
        new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      ),
      c2.connect(
        new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      ),
    ]);

    const [t1, t2] = await Promise.all([c1.listTools(), c2.listTools()]);
    expect(t1.tools.length).toBeGreaterThanOrEqual(13);
    expect(t2.tools.length).toBeGreaterThanOrEqual(13);

    // Memory tool works through the Companion's SQLite repo
    const prof = await c1.callTool({ name: 'get_user_profile', arguments: {} });
    expect(prof.isError).not.toBe(true);

    // 4. Restart Gateway -> Companion Daemon reconnects automatically
    await gateway.stop();
    await waitFor(() => !runtime.tunnelClient?.isConnected());

    gateway = createGatewayServer({
      config: makeGwConfig(),
      store: new SqliteControlPlaneStore(gwDbPath),
    });
    cleanups.push(() => gateway.stop());
    await gateway.start();

    await waitFor(
      () =>
        Boolean(runtime.tunnelClient?.isConnected()) &&
        gateway.tunnelManager.isDeviceConnected('dev-wired-1'),
      8000,
    );

    // 5. Daemon shutdown closes tunnel cleanly
    await runtime.stop();
    expect(runtime.tunnelClient?.getState()).toBe('stopped');
    await waitFor(() => !gateway.tunnelManager.isDeviceConnected('dev-wired-1'));
  }, 20_000);
});
