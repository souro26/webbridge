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

  it('rejects invalid authentication tokens (including different length) and unauthenticated messages', async () => {
    const port = await getFreePort();
    const transport = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'correct-token-123456',
      logger: noopLogger,
    });
    transports.push(transport);
    await transport.start();

    // Wrong token of different length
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

    // Missing authentication (sending event without auth_hello)
    const wsUnauth = await connectClient(port);
    sockets.push(wsUnauth);
    const unauthClose = new Promise<number>((resolve) => {
      wsUnauth.once('close', (code) => resolve(code));
    });
    wsUnauth.send(
      JSON.stringify({
        type: 'event',
        event: 'heartbeat',
        payload: {},
        timestamp: new Date().toISOString(),
      }),
    );
    expect(await unauthClose).toBe(4001);
  });

  it('enforces handshake timeout and prevents unauthenticated sockets from disconnecting active extension', async () => {
    const port = await getFreePort();
    const transport = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'secret-token-123456',
      logger: noopLogger,
      authTimeoutMs: 120,
    });
    transports.push(transport);
    await transport.start();

    // 1. Authenticate legitimate extension
    const activeWs = await connectClient(port);
    sockets.push(activeWs);
    const ackPromise = nextJsonMessage(activeWs);
    activeWs.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'secret-token-123456',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect((await ackPromise).authenticated).toBe(true);
    expect(transport.isConnected()).toBe(true);

    // 2. Rogue socket connects and never sends auth_hello -> times out cleanly
    const silentWs = await connectClient(port);
    sockets.push(silentWs);
    const silentAck = nextJsonMessage(silentWs);
    const silentClose = new Promise<number>((resolve) => {
      silentWs.once('close', (code) => resolve(code));
    });
    expect((await silentAck).authenticated).toBe(false);
    expect(await silentClose).toBe(4001);

    // 3. Rogue socket connects with invalid token -> rejected without dropping activeWs
    const badWs = await connectClient(port);
    sockets.push(badWs);
    const badClose = new Promise<number>((resolve) => {
      badWs.once('close', (code) => resolve(code));
    });
    badWs.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'invalid-token-000000',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect(await badClose).toBe(4001);

    // Active extension is still connected and working!
    expect(transport.isConnected()).toBe(true);
    const controller = new TransportBrowserController(transport, 1000);
    activeWs.once('message', (raw) => {
      const req = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      activeWs.send(
        JSON.stringify({
          type: 'response',
          requestId: req.requestId,
          correlationId: req.correlationId,
          ok: true,
          payload: { tabs: [] },
          timestamp: new Date().toISOString(),
        }),
      );
    });
    expect((await controller.getTabs({})).tabs).toEqual([]);
  });

  it('handles simultaneous connections, fails pending requests on disconnect, and cleans up on stop()', async () => {
    const port = await getFreePort();
    const transport = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'secret-token-123456',
      logger: noopLogger,
    });
    transports.push(transport);
    await transport.start();

    const [s1, s2] = await Promise.all([connectClient(port), connectClient(port)]);
    sockets.push(s1, s2);

    const s1Closed = new Promise<number>((resolve) => {
      s1.once('close', (code) => resolve(code));
    });

    const ack1 = nextJsonMessage(s1);
    s1.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'secret-token-123456',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect((await ack1).authenticated).toBe(true);

    // s2 authenticates and replaces s1 cleanly
    const ack2 = nextJsonMessage(s2);
    s2.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'secret-token-123456',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect((await ack2).authenticated).toBe(true);
    expect(await s1Closed).toBe(1000);
    expect(transport.isConnected()).toBe(true);

    // Pending browser request fails immediately with TRANSPORT_DISCONNECTED when s2 drops
    const controller = new TransportBrowserController(transport, 5000);
    const pendingCall = controller.getTabs({});
    const pendingCallExpectation = expect(pendingCall).rejects.toMatchObject({
      code: 'TRANSPORT_DISCONNECTED',
    });
    await new Promise((r) => setTimeout(r, 20));
    s2.close();
    await pendingCallExpectation;
    expect(transport.isConnected()).toBe(false);

    // Server shutdown cleanup rejects pending requests and closes sockets
    const s3 = await connectClient(port);
    sockets.push(s3);
    const ack3 = nextJsonMessage(s3);
    s3.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: randomUUID(),
        token: 'secret-token-123456',
        clientVersion: '0.1.0',
        timestamp: new Date().toISOString(),
      }),
    );
    expect((await ack3).authenticated).toBe(true);

    const pendingOnStop = controller.getTabs({});
    const pendingOnStopExpectation = expect(pendingOnStop).rejects.toMatchObject({
      code: 'TRANSPORT_DISCONNECTED',
    });
    await new Promise((r) => setTimeout(r, 20));
    await transport.stop();
    await pendingOnStopExpectation;
    expect(transport.isConnected()).toBe(false);
  });

  it('fails with structured EADDRINUSE error when port is already occupied by another server', async () => {
    const port = await getFreePort();
    const first = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'secret-token-123456',
      logger: noopLogger,
    });
    transports.push(first);
    await first.start();

    const second = new LocalhostWebSocketTransport({
      host: '127.0.0.1',
      port,
      authToken: 'secret-token-123456',
      logger: noopLogger,
    });
    transports.push(second);

    await expect(second.start()).rejects.toMatchObject({
      code: 'TRANSPORT_ERROR',
      details: { code: 'EADDRINUSE', port },
    });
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

    // 6. Heartbeat event is acknowledged by server
    const hbPromise = nextJsonMessage(ws2);
    ws2.send(
      JSON.stringify({
        type: 'event',
        event: 'heartbeat',
        payload: { seq: 1 },
        timestamp: new Date().toISOString(),
      }),
    );
    const hbAck = await hbPromise;
    expect(hbAck.type).toBe('event');
    expect(hbAck.event).toBe('heartbeat');
    expect((hbAck.payload as Record<string, unknown>).ack).toBe(true);
  });
});
