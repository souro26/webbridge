import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BridgeConnectionManager,
  type BridgeSettings,
  type SocketLike,
} from '../../apps/extension/src/background/connectionManager.js';

class FakeSocket implements SocketLike {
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
      this.readyState = 3; // CLOSED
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
    this.readyState = 1; // OPEN
    this.emit('open');
  }

  simulateMessage(payload: unknown): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
}

describe('BridgeConnectionManager reliability', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prevents concurrent connect() calls from creating multiple sockets and releases lock on failure', async () => {
    const sockets: FakeSocket[] = [];
    let resolveSettings!: (s: BridgeSettings) => void;
    let shouldFailSettings = false;

    const manager = new BridgeConnectionManager({
      getSettings: () => {
        if (shouldFailSettings) {
          return Promise.reject(new Error('storage error'));
        }
        return new Promise((resolve) => {
          resolveSettings = resolve;
        });
      },
      createSocket: () => {
        const ws = new FakeSocket();
        sockets.push(ws);
        return ws;
      },
      getClientVersion: () => '0.1.2',
      onStatusChange: () => {},
      onBridgeRequest: async () => {},
      scheduleKeepaliveAlarm: () => {},
      clearKeepaliveAlarm: () => {},
    });

    // 5 concurrent calls while getSettings is pending -> only 1 socket created
    const calls = Promise.all([
      manager.connect(),
      manager.connect(),
      manager.connect(),
      manager.connect(),
      manager.connect(),
    ]);
    resolveSettings({ port: 37412, token: 'valid-token-123456' });
    await calls;
    expect(sockets).toHaveLength(1);

    // Lock is released even if getSettings rejects
    manager.dispose();
    shouldFailSettings = true;
    await expect(manager.connect()).rejects.toThrow('storage error');

    shouldFailSettings = false;
    const retryPromise = manager.connect();
    resolveSettings({ port: 37412, token: 'valid-token-123456' });
    await retryPromise;
    expect(sockets.length).toBeGreaterThanOrEqual(2);
  });

  it('ignores close/error/message events from a stale socket after newer socket connects', async () => {
    const sockets: FakeSocket[] = [];
    const manager = new BridgeConnectionManager({
      getSettings: async () => ({ port: 37412, token: 'valid-token-123456' }),
      createSocket: () => {
        const ws = new FakeSocket();
        sockets.push(ws);
        return ws;
      },
      getClientVersion: () => '0.1.2',
      onStatusChange: () => {},
      onBridgeRequest: async () => {},
      scheduleKeepaliveAlarm: () => {},
      clearKeepaliveAlarm: () => {},
    });

    await manager.connect();
    const s1 = sockets[0]!;
    s1.simulateOpen();
    s1.simulateMessage({
      type: 'auth_ack',
      requestId: '11111111-1111-4111-8111-111111111111',
      authenticated: true,
      timestamp: new Date().toISOString(),
    });
    expect(manager.getStatus().state).toBe('connected');

    // Reconnect creates s2 and authenticates it
    await manager.reconnectNow();
    const s2 = sockets[1]!;
    s2.simulateOpen();
    s2.simulateMessage({
      type: 'auth_ack',
      requestId: '22222222-2222-4222-8222-222222222222',
      authenticated: true,
      timestamp: new Date().toISOString(),
    });
    expect(manager.getStatus().state).toBe('connected');

    // Stale s1 fires error, message, and close -> must NOT disturb s2's connected state
    s1.emit('error');
    s1.simulateMessage({
      type: 'auth_ack',
      requestId: '33333333-3333-4333-8333-333333333333',
      authenticated: false,
      error: { code: 'AUTH_FAILED', message: 'Stale failure' },
      timestamp: new Date().toISOString(),
    });
    s1.emit('close');

    expect(manager.getStatus().state).toBe('connected');
    expect(manager.getStatus().authenticated).toBe(true);
    expect(manager.getStatus().lastError).toBeUndefined();
  });

  it('prevents duplicate reconnect timers and sends heartbeats + reconnects on missed heartbeat', async () => {
    const sockets: FakeSocket[] = [];
    const calcBackoff = vi.fn(() => 2000);
    const clearAlarm = vi.fn();
    const scheduleAlarm = vi.fn();

    const manager = new BridgeConnectionManager({
      getSettings: async () => ({ port: 37412, token: 'valid-token-123456' }),
      createSocket: () => {
        const ws = new FakeSocket();
        sockets.push(ws);
        return ws;
      },
      getClientVersion: () => '0.1.2',
      onStatusChange: () => {},
      onBridgeRequest: async () => {},
      scheduleKeepaliveAlarm: scheduleAlarm,
      clearKeepaliveAlarm: clearAlarm,
      heartbeatIntervalMs: 20_000,
      heartbeatTimeoutMs: 5_000,
      calculateBackoff: calcBackoff,
    });

    await manager.connect();
    const s1 = sockets[0]!;
    s1.simulateOpen();
    s1.simulateMessage({
      type: 'auth_ack',
      requestId: '11111111-1111-4111-8111-111111111111',
      authenticated: true,
      timestamp: new Date().toISOString(),
    });
    expect(scheduleAlarm).toHaveBeenCalledTimes(1);

    // Advance 20s -> heartbeat sent
    vi.advanceTimersByTime(20_000);
    const heartbeatFrames = s1.sent
      .map((s) => JSON.parse(s) as { type: string; event?: string })
      .filter((m) => m.type === 'event' && m.event === 'heartbeat');
    expect(heartbeatFrames).toHaveLength(1);

    // Server acks first heartbeat -> stays connected
    s1.simulateMessage({
      type: 'event',
      event: 'heartbeat',
      payload: { ack: true, seq: 1 },
      timestamp: new Date().toISOString(),
    });
    vi.advanceTimersByTime(6_000);
    expect(manager.getStatus().state).toBe('connected');

    // Advance to second heartbeat (14s more = 20s since last) -> no ack -> timeout closes socket & schedules 1 reconnect
    vi.advanceTimersByTime(14_000);
    expect(s1.sent.filter((s) => s.includes('"heartbeat"'))).toHaveLength(2);

    vi.advanceTimersByTime(5_000);
    expect(s1.closedWith?.code).toBe(4000);
    expect(manager.getStatus().state).toBe('reconnecting');
    expect(calcBackoff).toHaveBeenCalledTimes(1);

    // Extra close event does not schedule duplicate reconnect timer
    s1.emit('close');
    expect(calcBackoff).toHaveBeenCalledTimes(1);

    // After 2000ms backoff, reconnect creates s2
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);

    manager.dispose();
    expect(clearAlarm).toHaveBeenCalled();
  });

  it('requires exact matching heartbeat ack seq and prevents alarm from extending deadline', async () => {
    const sockets: FakeSocket[] = [];
    const calcBackoff = vi.fn(() => 2000);

    const manager = new BridgeConnectionManager({
      getSettings: async () => ({ port: 37412, token: 'valid-token-123456' }),
      createSocket: () => {
        const ws = new FakeSocket();
        sockets.push(ws);
        return ws;
      },
      getClientVersion: () => '0.1.2',
      onStatusChange: () => {},
      onBridgeRequest: async () => {},
      scheduleKeepaliveAlarm: () => {},
      clearKeepaliveAlarm: () => {},
      heartbeatIntervalMs: 20_000,
      heartbeatTimeoutMs: 5_000,
      calculateBackoff: calcBackoff,
    });

    await manager.connect();
    const s1 = sockets[0]!;
    s1.simulateOpen();
    s1.simulateMessage({
      type: 'auth_ack',
      requestId: '11111111-1111-4111-8111-111111111111',
      authenticated: true,
      timestamp: new Date().toISOString(),
    });

    // Heartbeat #1 sent at 20s (deadline at 25s)
    vi.advanceTimersByTime(20_000);
    expect(s1.sent.filter((s) => s.includes('"heartbeat"'))).toHaveLength(1);

    // Unrelated valid messages (request + tab_updated event) must NOT clear heartbeat timeout
    s1.simulateMessage({
      type: 'request',
      requestId: '33333333-3333-4333-8333-333333333333',
      correlationId: '44444444-4444-4444-8444-444444444444',
      action: 'browser_get_tabs',
      payload: {},
      timestamp: new Date().toISOString(),
    });
    s1.simulateMessage({
      type: 'event',
      event: 'tab_updated',
      payload: {},
      timestamp: new Date().toISOString(),
    });

    // Wrong seq and malformed heartbeat ack must NOT clear heartbeat timeout
    s1.simulateMessage({
      type: 'event',
      event: 'heartbeat',
      payload: { ack: true, seq: 999 },
      timestamp: new Date().toISOString(),
    });
    s1.simulateMessage({
      type: 'event',
      event: 'heartbeat',
      payload: { seq: 1 }, // missing ack: true
      timestamp: new Date().toISOString(),
    });

    // Matching ack for seq 1 clears timeout + duplicate ack is harmless
    s1.simulateMessage({
      type: 'event',
      event: 'heartbeat',
      payload: { ack: true, seq: 1 },
      timestamp: new Date().toISOString(),
    });
    s1.simulateMessage({
      type: 'event',
      event: 'heartbeat',
      payload: { ack: true, seq: 1 },
      timestamp: new Date().toISOString(),
    });

    vi.advanceTimersByTime(6_000);
    expect(manager.getStatus().state).toBe('connected');

    // Trigger heartbeat #2 at 40s (14s more -> total 20s since heartbeat #1)
    vi.advanceTimersByTime(14_000);
    expect(s1.sent.filter((s) => s.includes('"heartbeat"'))).toHaveLength(2);

    // Advance 3s, then fire keepalive alarm while heartbeat #2 is outstanding:
    // must NOT send overlapping heartbeat or extend the remaining 2s deadline!
    vi.advanceTimersByTime(3_000);
    manager.onKeepaliveAlarm();
    expect(s1.sent.filter((s) => s.includes('"heartbeat"'))).toHaveLength(2);

    // Remaining 2s expires -> socket closes with 4000 and schedules reconnect exactly once
    vi.advanceTimersByTime(2_000);
    expect(s1.closedWith?.code).toBe(4000);
    expect(manager.getStatus().state).toBe('reconnecting');
    expect(calcBackoff).toHaveBeenCalledTimes(1);

    manager.dispose();
  });
});
