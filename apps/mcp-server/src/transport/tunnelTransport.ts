import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_TUNNEL_MAX_FRAME_BYTES,
  parseTunnelMessage,
  WebBridgeError,
  type TunnelMcpFrameMessage,
  type TunnelWireMessage,
} from '@webbridge/shared';
import type { Logger } from '../logger.js';
import { signTunnelChallenge, type DeviceCredentials } from './deviceAuth.js';

export interface TunnelSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: 'error', listener: (err?: unknown) => void): void;
}

const SOCKET_OPEN = 1;

export type TunnelState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'stopped';

export const DEFAULT_MAX_ACTIVE_SESSIONS = 16;
export const DEFAULT_MAX_PENDING_REQUESTS_PER_SESSION = 32;
export const DEFAULT_MAX_PRE_START_FRAMES = 16;

export interface TunnelSessionTransportOptions {
  sessionId: string;
  userId: string;
  deviceId: string;
  maxPendingRequests?: number;
  maxPreStartFrames?: number;
  isTunnelConnected: () => boolean;
  sendEnvelope: (message: TunnelMcpFrameMessage) => void;
  onSessionClosed?: (sessionId: string) => void;
}

/**
 * Per-session MCP SDK Transport routed over an authenticated Companion tunnel.
 * Each remote session has isolated correlation tracking and never shares state
 * or receives frames belonging to another sessionId.
 */
export class TunnelSessionTransport implements Transport {
  public readonly sessionId: string;
  public readonly userId: string;
  public readonly deviceId: string;

  public onmessage?: (message: JSONRPCMessage) => void;
  public onerror?: (error: Error) => void;
  public onclose?: () => void;

  private started = false;
  private closed = false;
  private readonly maxPendingRequests: number;
  private readonly maxPreStartFrames: number;
  private readonly pendingCorrelations = new Map<string | number, string>();
  private readonly preStartBuffer: TunnelMcpFrameMessage[] = [];

  constructor(private readonly options: TunnelSessionTransportOptions) {
    this.sessionId = options.sessionId;
    this.userId = options.userId;
    this.deviceId = options.deviceId;
    this.maxPendingRequests = options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS_PER_SESSION;
    this.maxPreStartFrames = options.maxPreStartFrames ?? DEFAULT_MAX_PRE_START_FRAMES;
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new WebBridgeError('TRANSPORT_DISCONNECTED', `Session ${this.sessionId} is closed`);
    }
    if (this.started) return;
    this.started = true;

    while (this.preStartBuffer.length > 0 && !this.closed) {
      const buffered = this.preStartBuffer.shift();
      if (buffered) {
        this.deliverInboundFrame(buffered);
      }
    }
  }

  deliverInboundFrame(frame: TunnelMcpFrameMessage): void {
    if (this.closed) {
      return;
    }
    if (frame.sessionId !== this.sessionId || frame.deviceId !== this.deviceId) {
      this.onerror?.(
        new WebBridgeError('VALIDATION_ERROR', 'Session/device mismatch on inbound MCP frame'),
      );
      return;
    }

    if (!this.started) {
      if (this.preStartBuffer.length >= this.maxPreStartFrames) {
        this.failAndClose('Session pre-start buffer limit exceeded');
        return;
      }
      this.preStartBuffer.push(frame);
      return;
    }

    const msg = frame.payload;
    if ('id' in msg && msg.id !== undefined && 'method' in msg) {
      if (this.pendingCorrelations.has(msg.id)) {
        this.onerror?.(
          new WebBridgeError(
            'VALIDATION_ERROR',
            `Duplicate in-flight JSON-RPC request id ${String(msg.id)} in session ${this.sessionId}`,
          ),
        );
        return;
      }
      if (this.pendingCorrelations.size >= this.maxPendingRequests) {
        this.onerror?.(
          new WebBridgeError(
            'VALIDATION_ERROR',
            `Pending request limit (${this.maxPendingRequests}) exceeded in session ${this.sessionId}`,
          ),
        );
        return;
      }
      this.pendingCorrelations.set(msg.id, frame.correlationId);
    }

    this.onmessage?.(msg);
  }

  getPendingRequestCount(): number {
    return this.pendingCorrelations.size;
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closed || !this.options.isTunnelConnected()) {
      throw new WebBridgeError(
        'TRANSPORT_DISCONNECTED',
        'Remote tunnel is disconnected; cannot send MCP response or replay uncertain action',
      );
    }

    let correlationId: string = randomUUID();
    if ('id' in message && message.id !== undefined && !('method' in message)) {
      const tracked = this.pendingCorrelations.get(message.id);
      if (tracked) {
        correlationId = tracked;
        this.pendingCorrelations.delete(message.id);
      }
    }

    this.options.sendEnvelope({
      type: 'mcp_frame',
      sessionId: this.sessionId,
      correlationId,
      deviceId: this.deviceId,
      payload: message,
      timestamp: new Date().toISOString(),
    });
  }

  failAndClose(reason: string): void {
    if (this.closed) return;
    this.preStartBuffer.length = 0;
    if (this.pendingCorrelations.size > 0) {
      this.onerror?.(
        new WebBridgeError(
          'TRANSPORT_DISCONNECTED',
          `Tunnel disconnected with ${this.pendingCorrelations.size} uncertain in-flight request(s): ${reason}`,
        ),
      );
      this.pendingCorrelations.clear();
    }
    void this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.preStartBuffer.length = 0;
    this.pendingCorrelations.clear();
    this.options.onSessionClosed?.(this.sessionId);
    this.onclose?.();
  }
}

export interface RemoteTunnelClientOptions {
  gatewayUrl: string;
  credentials: DeviceCredentials;
  clientVersion: string;
  createSocket: (url: string) => TunnelSocketLike;
  createSessionServer: (transport: TunnelSessionTransport) => McpServer;
  logger: Logger;
  maxFrameBytes?: number;
  maxActiveSessions?: number;
  maxPendingRequestsPerSession?: number;
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  calculateBackoffMs?: (attempt: number) => number;
  onStateChange?: (state: TunnelState) => void;
}

interface ActiveRemoteSession {
  transport: TunnelSessionTransport;
  server: McpServer;
}

export function defaultTunnelBackoffMs(attempt: number): number {
  const base = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
  const jitter = Math.floor(Math.random() * 250);
  return base + jitter;
}

/**
 * Outbound authenticated WebSocket tunnel client run by the Local Companion.
 * Maintains a single active tunnel, validates all incoming envelopes, isolates
 * per-session McpServer instances, and fails closed on disconnect without
 * queuing or replaying uncertain browser actions.
 */
export class RemoteTunnelClient {
  private state: TunnelState = 'disconnected';
  private activeSocket: TunnelSocketLike | null = null;
  private generation = 0;
  private authenticated = false;
  private pendingChallengeId: string | null = null;
  private stopped = false;

  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private heartbeatSeq = 0;
  private outstandingHeartbeatSeq: number | null = null;

  private readonly sessions = new Map<string, ActiveRemoteSession>();
  private readonly maxFrameBytes: number;
  private readonly maxActiveSessions: number;
  private readonly maxPendingRequestsPerSession: number;
  private readonly authTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly calcBackoffMs: (attempt: number) => number;

  constructor(private readonly options: RemoteTunnelClientOptions) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_TUNNEL_MAX_FRAME_BYTES;
    this.maxActiveSessions = options.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS;
    this.maxPendingRequestsPerSession =
      options.maxPendingRequestsPerSession ?? DEFAULT_MAX_PENDING_REQUESTS_PER_SESSION;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 10_000;
    this.calcBackoffMs = options.calculateBackoffMs ?? defaultTunnelBackoffMs;
  }

  getState(): TunnelState {
    return this.state;
  }

  isConnected(): boolean {
    return (
      !this.stopped &&
      this.authenticated &&
      this.activeSocket !== null &&
      this.activeSocket.readyState === SOCKET_OPEN
    );
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  private setState(next: TunnelState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next);
  }

  start(): void {
    if (this.stopped) {
      this.stopped = false;
    }
    if (this.activeSocket || this.state === 'connecting' || this.state === 'authenticating') {
      return;
    }
    this.connectOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    this.clearAllTimers();
    this.authenticated = false;
    this.pendingChallengeId = null;
    await this.closeAllSessions('Companion tunnel stopped');

    if (this.activeSocket) {
      const sock = this.activeSocket;
      this.activeSocket = null;
      sock.close(1000, 'Companion stopped');
    }
    this.setState('stopped');
  }

  sendEnvelope(message: TunnelWireMessage): void {
    if (!this.isConnected() || !this.activeSocket) {
      throw new WebBridgeError(
        'TRANSPORT_DISCONNECTED',
        'Cannot send tunnel frame while remote tunnel is disconnected',
      );
    }
    const serialized = JSON.stringify(message);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxFrameBytes) {
      throw new WebBridgeError(
        'VALIDATION_ERROR',
        `Outgoing tunnel frame exceeds maximum allowed size (${this.maxFrameBytes} bytes)`,
      );
    }
    this.activeSocket.send(serialized);
  }

  private connectOnce(): void {
    if (this.stopped) return;
    this.clearReconnectTimer();
    const currentGen = ++this.generation;
    this.authenticated = false;
    this.pendingChallengeId = null;
    this.setState('connecting');

    const sock = this.options.createSocket(this.options.gatewayUrl);
    this.activeSocket = sock;

    sock.addEventListener('open', () => {
      if (this.stopped || currentGen !== this.generation) {
        sock.close(1000, 'Stale tunnel socket');
        return;
      }
      this.setState('authenticating');
      this.authTimer = setTimeout(() => {
        if (currentGen !== this.generation || this.authenticated) return;
        this.options.logger.warn('Remote tunnel authentication timed out');
        sock.close(4001, 'Authentication timeout');
      }, this.authTimeoutMs);
    });

    sock.addEventListener('message', (event) => {
      if (this.stopped || currentGen !== this.generation) return;
      void this.handleRawMessage(sock, currentGen, event.data);
    });

    sock.addEventListener('error', () => {
      if (this.stopped || currentGen !== this.generation) return;
      this.options.logger.warn('Remote tunnel WebSocket error');
    });

    sock.addEventListener('close', () => {
      if (currentGen !== this.generation) return;
      this.clearConnectionTimers();
      this.activeSocket = null;
      this.authenticated = false;
      this.pendingChallengeId = null;
      void this.closeAllSessions('Tunnel connection closed');

      if (this.stopped) {
        this.setState('stopped');
        return;
      }
      this.scheduleReconnect();
    });
  }

  private async handleRawMessage(
    sock: TunnelSocketLike,
    gen: number,
    rawData: unknown,
  ): Promise<void> {
    let msg: TunnelWireMessage;
    try {
      const normalized =
        typeof rawData === 'string' || Buffer.isBuffer(rawData)
          ? rawData
          : rawData instanceof ArrayBuffer
            ? Buffer.from(rawData)
            : String(rawData);
      msg = parseTunnelMessage(normalized, this.maxFrameBytes);
    } catch (err) {
      this.options.logger.warn('Rejected invalid tunnel frame', {
        message: err instanceof Error ? err.message : String(err),
      });
      if (!this.authenticated) {
        sock.close(4002, 'Invalid handshake frame');
      }
      return;
    }

    if (!this.authenticated) {
      if (msg.type === 'tunnel_challenge') {
        if (this.pendingChallengeId !== null) {
          this.options.logger.warn('Rejected duplicate tunnel challenge before auth ack');
          sock.close(4002, 'Duplicate tunnel challenge');
          return;
        }
        this.pendingChallengeId = msg.challengeId;
        const authMsg = signTunnelChallenge(
          msg,
          this.options.credentials,
          this.options.clientVersion,
        );
        sock.send(JSON.stringify(authMsg));
        return;
      }

      if (msg.type === 'tunnel_auth_ack') {
        this.clearAuthTimer();
        if (this.pendingChallengeId === null || msg.challengeId !== this.pendingChallengeId) {
          this.pendingChallengeId = null;
          this.options.logger.warn('Rejected unsolicited or mismatched tunnel auth ack', {
            receivedChallengeId: msg.challengeId,
          });
          sock.close(4001, 'Mismatched or unsolicited auth ack');
          return;
        }
        this.pendingChallengeId = null;

        if (!msg.authenticated || msg.deviceId !== this.options.credentials.deviceId) {
          this.options.logger.warn('Remote tunnel authentication rejected', {
            code: msg.error?.code,
          });
          sock.close(4001, 'Authentication failed');
          return;
        }
        if (gen !== this.generation) return;
        this.authenticated = true;
        this.reconnectAttempt = 0;
        this.setState('connected');
        this.startHeartbeat(sock, gen);
        this.options.logger.info('Remote tunnel authenticated', {
          deviceId: this.options.credentials.deviceId,
        });
        return;
      }

      this.options.logger.warn('Rejected non-auth frame on unauthenticated tunnel', {
        type: msg.type,
      });
      sock.close(4001, 'Authentication required');
      return;
    }

    switch (msg.type) {
      case 'tunnel_pong':
        if (this.outstandingHeartbeatSeq !== null && msg.seq === this.outstandingHeartbeatSeq) {
          this.outstandingHeartbeatSeq = null;
          this.clearHeartbeatTimeout();
        }
        return;

      case 'tunnel_ping':
        this.sendEnvelope({
          type: 'tunnel_pong',
          seq: msg.seq,
          timestamp: new Date().toISOString(),
        });
        return;

      case 'session_open':
        await this.handleSessionOpen(msg.sessionId, msg.userId, msg.deviceId);
        return;

      case 'session_close':
        await this.handleSessionClose(msg.sessionId);
        return;

      case 'mcp_frame':
        this.handleMcpFrame(msg);
        return;

      default:
        this.options.logger.warn('Ignored unexpected tunnel message type after auth', {
          type: msg.type,
        });
    }
  }

  private async handleSessionOpen(
    sessionId: string,
    userId: string,
    deviceId: string,
  ): Promise<void> {
    if (
      deviceId !== this.options.credentials.deviceId ||
      userId !== this.options.credentials.userId
    ) {
      this.options.logger.warn('Rejected session_open for mismatched device/user identity', {
        sessionId,
      });
      return;
    }

    if (this.sessions.has(sessionId)) {
      this.options.logger.warn('Ignored duplicate session_open', { sessionId });
      return;
    }

    if (this.sessions.size >= this.maxActiveSessions) {
      this.options.logger.warn('Rejected session_open: active session limit reached', {
        sessionId,
        maxActiveSessions: this.maxActiveSessions,
      });
      return;
    }

    const transport = new TunnelSessionTransport({
      sessionId,
      userId,
      deviceId,
      maxPendingRequests: this.maxPendingRequestsPerSession,
      isTunnelConnected: () => this.isConnected(),
      sendEnvelope: (envelope) => this.sendEnvelope(envelope),
      onSessionClosed: (closedId) => {
        this.sessions.delete(closedId);
      },
    });

    const server = this.options.createSessionServer(transport);
    this.sessions.set(sessionId, { transport, server });
    await server.connect(transport);
  }

  private async handleSessionClose(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    await entry.server.close();
  }

  private handleMcpFrame(frame: TunnelMcpFrameMessage): void {
    if (frame.deviceId !== this.options.credentials.deviceId) {
      this.options.logger.warn('Dropped mcp_frame for mismatched deviceId', {
        sessionId: frame.sessionId,
      });
      return;
    }

    const entry = this.sessions.get(frame.sessionId);
    if (!entry) {
      this.options.logger.warn('Dropped mcp_frame for unknown sessionId', {
        sessionId: frame.sessionId,
      });
      return;
    }

    entry.transport.deliverInboundFrame(frame);
  }

  private async closeAllSessions(reason: string): Promise<void> {
    const entries = Array.from(this.sessions.values());
    this.sessions.clear();
    for (const entry of entries) {
      entry.transport.failAndClose(reason);
      try {
        await entry.server.close();
      } catch {
        // Ignore teardown errors during disconnect cleanup.
      }
    }
  }

  private startHeartbeat(sock: TunnelSocketLike, gen: number): void {
    this.clearHeartbeatTimers();
    this.outstandingHeartbeatSeq = null;

    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || gen !== this.generation || !this.isConnected()) return;
      if (this.outstandingHeartbeatSeq !== null) {
        return;
      }
      const seq = ++this.heartbeatSeq;
      this.outstandingHeartbeatSeq = seq;
      try {
        this.sendEnvelope({
          type: 'tunnel_ping',
          seq,
          timestamp: new Date().toISOString(),
        });
      } catch {
        sock.close(4000, 'Heartbeat send failed');
        return;
      }

      this.heartbeatTimeoutTimer = setTimeout(() => {
        if (gen !== this.generation || this.outstandingHeartbeatSeq !== seq) return;
        this.options.logger.warn('Remote tunnel heartbeat timed out');
        sock.close(4000, 'Heartbeat timeout');
      }, this.heartbeatTimeoutMs);
    }, this.heartbeatIntervalMs);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.setState('reconnecting');
    const delayMs = this.calcBackoffMs(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectOnce();
    }, delayMs);
  }

  private clearAuthTimer(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  private clearHeartbeatTimeout(): void {
    if (this.heartbeatTimeoutTimer) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatTimeout();
  }

  private clearConnectionTimers(): void {
    this.clearAuthTimer();
    this.clearHeartbeatTimers();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearConnectionTimers();
    this.clearReconnectTimer();
  }
}
