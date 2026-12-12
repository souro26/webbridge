import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { TransportBrowserController } from '@webbridge/browser-core';
import { WebBridgeError } from '@webbridge/shared';
import { LocalhostWebSocketTransport } from '../../apps/mcp-server/src/transport/websocketTransport.js';
import type { Logger } from '../../apps/mcp-server/src/logger.js';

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

function connectClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextJsonMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    ws.once('message', (data) => {
      resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
  });
}

describe('LocalhostWebSocketTransport & BrowserController integration', () => {
  const transports: LocalhostWebSocketTransport[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) {
      if (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING) {
        s.close();
      }
    }
    for (const t of transports.splice(0)) {
      await t.stop();
    }
  });

  it('rejects non-loopback host binding and weak/empty auth tokens', () => {
    expect(
      () =>
        new LocalhostWebSocketTransport({
          host: '0.0.0.0',
          port: 37412,
          authToken: 'secret-token-123456',
          logger: noopLogger,
        }),
    ).toThrowError(WebBridgeError);

    expect(
      () =>
        new LocalhostWebSocketTransport({
          host: '127.0.0.1',
          port: 37412,
          authToken: 'short',
          logger: noopLogger,
        }),
    ).toThrowError(WebBridgeError);
  });

  it('rejects invalid authentication tokens and unauthenticated messages', async () => {
    const port = await getFreePort();
    const transport = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'correct-token-123456',
      logger: noopLogger,
    });
    transports.push(transport);
    await transport.start();

    const ws = await connectClient(port);
    sockets.push(ws);

    const ackPromise = nextJsonMessage(ws);
    const closePromise = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
    });

    ws.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'wrong-token',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );

    const ack = await ackPromise;
    expect(ack.type).toBe('auth_ack');
    expect(ack.authenticated).toBe(false);
    expect((ack.error as Record<string, unknown>).code).toBe('AUTH_FAILED');
    expect(await closePromise).toBe(4001);
    expect(transport.isConnected()).toBe(false);
  });

  it('correlates requestId/correlationId, handles timeouts, and supports reconnection', async () => {
    const port = await getFreePort();
    const transport = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'secret-token-123456',
      logger: noopLogger,
    });
    transports.push(transport);
    transport.setClientRequestHandler(async (action, payload) => ({
      echoAction: action,
      payload,
    }));
    await transport.start();

    const controller = new TransportBrowserController(transport, 150);

    // 1. Connect and authenticate
    const ws1 = await connectClient(port);
    sockets.push(ws1);
    const ack1Promise = nextJsonMessage(ws1);
    ws1.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'secret-token-123456',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect((await ack1Promise).authenticated).toBe(true);
    expect(transport.isConnected()).toBe(true);

    // 2. Successful correlated request/response
    ws1.once('message', (raw) => {
      const req = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      ws1.send(
        JSON.stringify({
          type: 'response',
          requestId: req.requestId,
          correlationId: req.correlationId,
          ok: true,
          payload: {
            tabs: [
              { id: 1, windowId: 1, title: 'Example', url: 'https://example.com', active: true, index: 0 },
            ],
          },
          timestamp: new Date().toISOString(),
        }),
      );
    });

    const tabsRes = await controller.getTabs({});
    expect(tabsRes.tabs).toHaveLength(1);
    expect(tabsRes.tabs[0]?.url).toBe('https://example.com');

    // 3. Timeout handling when client does not reply
    await expect(controller.getTabs({})).rejects.toMatchObject({ code: 'TIMEOUT' });

    // 4. Disconnect & reconnect
    const disconnected = new Promise<void>((resolve) => {
      transport.onDisconnect(() => resolve());
    });
    ws1.close();
    await disconnected;
    expect(transport.isConnected()).toBe(false);

    const ws2 = await connectClient(port);
    sockets.push(ws2);
    const ack2Promise = nextJsonMessage(ws2);
    ws2.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'secret-token-123456',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect((await ack2Promise).authenticated).toBe(true);
    expect(transport.isConnected()).toBe(true);

    // 5. Client-initiated memory bridge request/response round-trip
    const clientResPromise = nextJsonMessage(ws2);
    ws2.send(
      JSON.stringify({
        type: 'client_request',
        requestId: randomUUID(),
        action: 'memory_overview',
        payload: {},
        timestamp: new Date().toISOString(),
      }),
    );
    const clientRes = await clientResPromise;
    expect(clientRes.type).toBe('client_response');
    expect(clientRes.ok).toBe(true);
    expect((clientRes.payload as Record<string, unknown>).echoAction).toBe('memory_overview');
  });
});
