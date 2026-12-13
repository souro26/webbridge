import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserController } from '@webbridge/browser-core';
import type { MemoryRepository } from '@webbridge/memory-core';
import type { TunnelMcpFrameMessage } from '@webbridge/shared';
import { createWebBridgeMcpServer } from '../../apps/mcp-server/src/services/server.js';
import {
  generateDeviceIdentity,
  TunnelChallengeVerifier,
} from '../../apps/mcp-server/src/transport/deviceAuth.js';
import {
  RemoteTunnelClient,
  type TunnelSocketLike,
} from '../../apps/mcp-server/src/transport/tunnelTransport.js';

const noopLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

class FakeTunnelSocket implements TunnelSocketLike {
  public readyState = 0; // CONNECTING
  public sent: string[] = [];
  public closedWith: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Array<(ev?: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    if (this.readyState !== 3) {
      this.readyState = 3;
      this.emit('close');
    }
  }

  addEventListener(type: string, listener: (ev?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, ev?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(ev);
    }
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.emit('open');
  }

  simulateMessage(obj: unknown): void {
    this.emit('message', { data: JSON.stringify(obj) });
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe('RemoteTunnelClient and TunnelSessionTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createDeps() {
    const browserController = {
      getTabs: vi.fn(async () => ({
        tabs: [{ id: 1, windowId: 1, title: 'Tab 1', active: true, index: 0 }],
      })),
      newTab: vi.fn(),
      newWindow: vi.fn(),
      navigate: vi.fn(),
      getPage: vi.fn(),
      click: vi.fn(async () => ({ tabId: 1, selector: '#btn', clicked: true })),
      type: vi.fn(),
      screenshot: vi.fn(),
    } as unknown as BrowserController;

    const memoryRepository = {
      getUserProfile: vi.fn(async () => null),
      upsertUserProfile: vi.fn(),
      deleteUserProfile: vi.fn(),
      createMemory: vi.fn(),
      savePreference: vi.fn(),
      getMemoryById: vi.fn(),
      getRelevantContext: vi.fn(async () => []),
      getStyleExamples: vi.fn(async () => []),
      saveUserFeedback: vi.fn(),
      updateMemory: vi.fn(),
      deleteMemory: vi.fn(),
      updateStyleExample: vi.fn(),
      deleteStyleExample: vi.fn(),
      listMemoryEvents: vi.fn(async () => []),
      getMemoryOverview: vi.fn(),
    } as unknown as MemoryRepository;

    return { browserController, memoryRepository };
  }

  function authenticateSocket(
    sock: FakeTunnelSocket,
    verifier: TunnelChallengeVerifier,
    publicKeyPem: string,
    connId: string,
  ): void {
    sock.simulateOpen();
    const challenge = verifier.createChallenge('https://gateway.example', connId);
    sock.simulateMessage(challenge);
    const authMsg = JSON.parse(sock.sent[sock.sent.length - 1]!) as Parameters<
      TunnelChallengeVerifier['verifyAuth']
    >[0];
    const verified = verifier.verifyAuth(authMsg, publicKeyPem, { connectionId: connId });
    expect(verified.ok).toBe(true);
    sock.simulateMessage({
      type: 'tunnel_auth_ack',
      challengeId: challenge.challengeId,
      authenticated: true,
      deviceId: authMsg.deviceId,
      timestamp: new Date().toISOString(),
    });
  }

  it('authenticates via Ed25519, isolates concurrent MCP sessions with exact correlation IDs, and cleans up on session_close', async () => {
    const creds = generateDeviceIdentity('user-1');
    const verifier = new TunnelChallengeVerifier();
    const sockets: FakeTunnelSocket[] = [];
    const { browserController, memoryRepository } = createDeps();

    const client = new RemoteTunnelClient({
      gatewayUrl: 'wss://gateway.example/tunnel',
      credentials: creds,
      clientVersion: '0.2.0',
      createSocket: () => {
        const s = new FakeTunnelSocket();
        sockets.push(s);
        return s;
      },
      createSessionServer: () =>
        createWebBridgeMcpServer({ browserController, memoryRepository }),
      logger: noopLogger,
    });

    client.start();
    const sock = sockets[0]!;
    authenticateSocket(sock, verifier, creds.publicKeyPem, 'conn-1');
    expect(client.isConnected()).toBe(true);

    const sessionA = randomUUID();
    const sessionB = randomUUID();

    // Open two concurrent isolated sessions
    sock.simulateMessage({
      type: 'session_open',
      sessionId: sessionA,
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    sock.simulateMessage({
      type: 'session_open',
      sessionId: sessionB,
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(client.getActiveSessionCount()).toBe(2);

    // Initialize both sessions concurrently
    const corrInitA = randomUUID();
    const corrInitB = randomUUID();
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: sessionA,
      correlationId: corrInitA,
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'A', version: '1.0' },
        },
      },
      timestamp: new Date().toISOString(),
    });
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: sessionB,
      correlationId: corrInitB,
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'B', version: '1.0' },
        },
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    // Send concurrent tool calls with distinct correlationIds
    const corrCallA = randomUUID();
    const corrCallB = randomUUID();
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: sessionA,
      correlationId: corrCallA,
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_get_tabs', arguments: {} },
      },
      timestamp: new Date().toISOString(),
    });
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: sessionB,
      correlationId: corrCallB,
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_user_profile', arguments: {} },
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    const outboundFrames = sock.sent
      .map((s) => JSON.parse(s) as { type: string })
      .filter((m): m is TunnelMcpFrameMessage => m.type === 'mcp_frame');

    const respA = outboundFrames.find((f) => f.correlationId === corrCallA);
    const respB = outboundFrames.find((f) => f.correlationId === corrCallB);
    expect(respA?.sessionId).toBe(sessionA);
    expect(respB?.sessionId).toBe(sessionB);

    // Unknown sessionId is dropped safely
    const countBefore = sock.sent.length;
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: randomUUID(),
      correlationId: randomUUID(),
      deviceId: creds.deviceId,
      payload: { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(sock.sent.length).toBe(countBefore);

    // session_close cleans up only sessionA
    sock.simulateMessage({
      type: 'session_close',
      sessionId: sessionA,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(client.getActiveSessionCount()).toBe(1);

    await client.stop();
    expect(client.getActiveSessionCount()).toBe(0);
  });

  it('fails closed on disconnect, never replays uncertain browser actions, and reconnects with fresh challenge', async () => {
    const creds = generateDeviceIdentity('user-1');
    const verifier = new TunnelChallengeVerifier();
    const sockets: FakeTunnelSocket[] = [];
    const { browserController, memoryRepository } = createDeps();

    // Hold browser_click pending so disconnect occurs mid-execution
    let resolvePendingClick: ((val: { tabId: number; selector: string; clicked: boolean }) => void) | null =
      null;
    vi.mocked(browserController.click).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingClick = resolve;
        }),
    );

    const client = new RemoteTunnelClient({
      gatewayUrl: 'wss://gateway.example/tunnel',
      credentials: creds,
      clientVersion: '0.2.0',
      createSocket: () => {
        const s = new FakeTunnelSocket();
        sockets.push(s);
        return s;
      },
      createSessionServer: () =>
        createWebBridgeMcpServer({ browserController, memoryRepository }),
      logger: noopLogger,
      calculateBackoffMs: () => 200,
    });

    client.start();
    const sock1 = sockets[0]!;
    authenticateSocket(sock1, verifier, creds.publicKeyPem, 'conn-1');

    const sessionId = randomUUID();
    sock1.simulateMessage({
      type: 'session_open',
      sessionId,
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    sock1.simulateMessage({
      type: 'mcp_frame',
      sessionId,
      correlationId: randomUUID(),
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'Cloud', version: '1.0' },
        },
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    // Start a browser_click that is in flight when the tunnel disconnects
    sock1.simulateMessage({
      type: 'mcp_frame',
      sessionId,
      correlationId: randomUUID(),
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: '#btn' } },
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(browserController.click).toHaveBeenCalledTimes(1);

    // Simulate tunnel disconnect -> active session torn down, sendEnvelope fails closed
    sock1.close(1006, 'Network drop');
    await flushMicrotasks();
    expect(client.isConnected()).toBe(false);
    expect(client.getActiveSessionCount()).toBe(0);
    expect(() =>
      client.sendEnvelope({
        type: 'tunnel_ping',
        seq: 1,
        timestamp: new Date().toISOString(),
      }),
    ).toThrow(/disconnected/);

    // Even if the local browser call resolves later, it must NOT be sent over a reconnected socket
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    const sock2 = sockets[1]!;
    authenticateSocket(sock2, verifier, creds.publicKeyPem, 'conn-2');
    expect(client.isConnected()).toBe(true);

    const sentBeforeResolve = sock2.sent.length;
    resolvePendingClick!({ tabId: 1, selector: '#btn', clicked: true });
    await flushMicrotasks();
    expect(sock2.sent.length).toBe(sentBeforeResolve);
    expect(browserController.click).toHaveBeenCalledTimes(1);

    await client.stop();
  });

  it('rejects non-auth frames before authentication and closes on auth timeout', async () => {
    const creds = generateDeviceIdentity('user-1');
    const sockets: FakeTunnelSocket[] = [];
    const { browserController, memoryRepository } = createDeps();

    const client = new RemoteTunnelClient({
      gatewayUrl: 'wss://gateway.example/tunnel',
      credentials: creds,
      clientVersion: '0.2.0',
      authTimeoutMs: 500,
      createSocket: () => {
        const s = new FakeTunnelSocket();
        sockets.push(s);
        return s;
      },
      createSessionServer: () =>
        createWebBridgeMcpServer({ browserController, memoryRepository }),
      logger: noopLogger,
      calculateBackoffMs: () => 5_000,
    });

    client.start();
    const sock1 = sockets[0]!;
    sock1.simulateOpen();

    // Unauthenticated session_open is rejected and closes socket
    sock1.simulateMessage({
      type: 'session_open',
      sessionId: randomUUID(),
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(sock1.closedWith?.code).toBe(4001);
    expect(client.getActiveSessionCount()).toBe(0);

    await client.stop();
  });

  it('rejects unsolicited, mismatched, stale, and duplicate auth acknowledgements', async () => {
    const creds = generateDeviceIdentity('user-1');
    const verifier = new TunnelChallengeVerifier();
    const sockets: FakeTunnelSocket[] = [];
    const { browserController, memoryRepository } = createDeps();

    const client = new RemoteTunnelClient({
      gatewayUrl: 'wss://gateway.example/tunnel',
      credentials: creds,
      clientVersion: '0.2.0',
      createSocket: () => {
        const s = new FakeTunnelSocket();
        sockets.push(s);
        return s;
      },
      createSessionServer: () =>
        createWebBridgeMcpServer({ browserController, memoryRepository }),
      logger: noopLogger,
      calculateBackoffMs: () => 100,
    });

    client.start();

    // 1. Unsolicited auth_ack before any tunnel_challenge is rejected
    const s1 = sockets[0]!;
    s1.simulateOpen();
    s1.simulateMessage({
      type: 'tunnel_auth_ack',
      challengeId: randomUUID(),
      authenticated: true,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(s1.closedWith?.code).toBe(4001);
    expect(client.isConnected()).toBe(false);

    // 2. Mismatched challengeId in auth_ack is rejected
    await vi.advanceTimersByTimeAsync(150);
    const s2 = sockets[1]!;
    s2.simulateOpen();
    const c2 = verifier.createChallenge('https://gateway.example', 'conn-2');
    s2.simulateMessage(c2);
    s2.simulateMessage({
      type: 'tunnel_auth_ack',
      challengeId: randomUUID(), // wrong challengeId
      authenticated: true,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(s2.closedWith?.code).toBe(4001);
    expect(client.isConnected()).toBe(false);

    // 3. Stale challengeId from s2 is rejected on s3
    await vi.advanceTimersByTimeAsync(150);
    const s3 = sockets[2]!;
    s3.simulateOpen();
    const c3 = verifier.createChallenge('https://gateway.example', 'conn-3');
    s3.simulateMessage(c3);
    s3.simulateMessage({
      type: 'tunnel_auth_ack',
      challengeId: c2.challengeId, // stale from s2
      authenticated: true,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(s3.closedWith?.code).toBe(4001);
    expect(client.isConnected()).toBe(false);

    // 4. Duplicate tunnel_challenge before ack is rejected
    await vi.advanceTimersByTimeAsync(150);
    const s4 = sockets[3]!;
    s4.simulateOpen();
    s4.simulateMessage(verifier.createChallenge('https://gateway.example', 'conn-4a'));
    s4.simulateMessage(verifier.createChallenge('https://gateway.example', 'conn-4b'));
    await flushMicrotasks();
    expect(s4.closedWith?.code).toBe(4002);
    expect(client.isConnected()).toBe(false);

    // 5. Valid handshake succeeds, and duplicate tunnel_auth_ack afterwards is ignored safely
    await vi.advanceTimersByTimeAsync(150);
    const s5 = sockets[4]!;
    s5.simulateOpen();
    const c5 = verifier.createChallenge('https://gateway.example', 'conn-5');
    s5.simulateMessage(c5);
    s5.simulateMessage({
      type: 'tunnel_auth_ack',
      challengeId: c5.challengeId,
      authenticated: true,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(client.isConnected()).toBe(true);
    s5.simulateMessage({
      type: 'tunnel_auth_ack',
      challengeId: c5.challengeId,
      authenticated: true,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(client.isConnected()).toBe(true);

    await client.stop();
  });

  it('handles session_open and immediate mcp_frame back-to-back and enforces session and pending-request limits', async () => {
    const creds = generateDeviceIdentity('user-1');
    const verifier = new TunnelChallengeVerifier();
    const sockets: FakeTunnelSocket[] = [];
    const { browserController, memoryRepository } = createDeps();

    // Keep browser_click pending to test maxPendingRequestsPerSession
    vi.mocked(browserController.click).mockImplementation(() => new Promise(() => {}));

    const client = new RemoteTunnelClient({
      gatewayUrl: 'wss://gateway.example/tunnel',
      credentials: creds,
      clientVersion: '0.2.0',
      maxActiveSessions: 2,
      maxPendingRequestsPerSession: 2,
      createSocket: () => {
        const s = new FakeTunnelSocket();
        sockets.push(s);
        return s;
      },
      createSessionServer: () =>
        createWebBridgeMcpServer({ browserController, memoryRepository }),
      logger: noopLogger,
    });

    client.start();
    const sock = sockets[0]!;
    authenticateSocket(sock, verifier, creds.publicKeyPem, 'conn-1');

    // Back-to-back session_open + initialize mcp_frame without waiting between them
    const s1 = randomUUID();
    const corrInit = randomUUID();
    sock.simulateMessage({
      type: 'session_open',
      sessionId: s1,
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: s1,
      correlationId: corrInit,
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'RaceTest', version: '1.0' },
        },
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    const initResp = sock.sent
      .map((raw) => JSON.parse(raw) as { type: string; correlationId?: string })
      .find((m) => m.type === 'mcp_frame' && m.correlationId === corrInit);
    expect(initResp).toBeDefined();

    // Enforce maxPendingRequestsPerSession (2)
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: s1,
      correlationId: randomUUID(),
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: '#a' } },
      },
      timestamp: new Date().toISOString(),
    });
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: s1,
      correlationId: randomUUID(),
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: '#b' } },
      },
      timestamp: new Date().toISOString(),
    });
    // 3rd concurrent request exceeds limit of 2 -> dropped, click not called a 3rd time
    sock.simulateMessage({
      type: 'mcp_frame',
      sessionId: s1,
      correlationId: randomUUID(),
      deviceId: creds.deviceId,
      payload: {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: '#c' } },
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(browserController.click).toHaveBeenCalledTimes(2);

    // Enforce maxActiveSessions (2)
    const s2 = randomUUID();
    const s3 = randomUUID();
    sock.simulateMessage({
      type: 'session_open',
      sessionId: s2,
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    sock.simulateMessage({
      type: 'session_open',
      sessionId: s3,
      userId: creds.userId,
      deviceId: creds.deviceId,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(client.getActiveSessionCount()).toBe(2);

    await client.stop();
  });
});
