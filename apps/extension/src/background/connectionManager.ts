import {
  BridgeWireMessageSchema,
  type BridgeConnectionState,
  type BridgeRequestMessage,
  type BridgeServerInfo,
  type BridgeStatus,
  type ClientMemoryAction,
  type ClientResponseMessage,
} from '@webbridge/shared';
import { calculateBackoffMs } from './connectionState.js';

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}

export interface BridgeSettings {
  port: number;
  token: string | null;
}

export interface BridgeConnectionManagerDeps {
  getSettings(): Promise<BridgeSettings>;
  createSocket(url: string): SocketLike;
  getClientVersion(): string;
  onStatusChange(status: BridgeStatus): void;
  onBridgeRequest(ws: SocketLike, req: BridgeRequestMessage): Promise<void>;
  scheduleKeepaliveAlarm(): void;
  clearKeepaliveAlarm(): void;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  clientRequestTimeoutMs?: number;
  calculateBackoff?: (attempt: number) => number;
}

const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;

export class BridgeConnectionManager {
  private activeSocket: SocketLike | null = null;
  private connectionGeneration = 0;
  private settingsRevision = 0;
  private inFlightConnect: Promise<void> | null = null;

  private state: BridgeConnectionState = 'not_configured';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatSeq = 0;
  private outstandingHeartbeatSeq: number | null = null;

  private nextRetryInMs: number | undefined;
  private lastError: string | undefined;
  private serverInfo: BridgeServerInfo | undefined;
  private currentPort = 37412;
  private hasToken = false;

  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly clientRequestTimeoutMs: number;
  private readonly calcBackoff: (attempt: number) => number;

  private readonly pendingClientRequests = new Map<
    string,
    {
      resolve: (res: ClientResponseMessage) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(private readonly deps: BridgeConnectionManagerDeps) {
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 20_000;
    this.heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? 10_000;
    this.clientRequestTimeoutMs = deps.clientRequestTimeoutMs ?? 30_000;
    this.calcBackoff = deps.calculateBackoff ?? ((attempt) => calculateBackoffMs(attempt));
  }

  getStatus(): BridgeStatus {
    const connected =
      this.activeSocket !== null && this.activeSocket.readyState === SOCKET_OPEN;
    const authenticated = this.state === 'connected';
    return {
      state: this.state,
      connected,
      authenticated,
      missingToken: !this.hasToken,
      port: this.currentPort,
      reconnectAttempt: this.reconnectAttempt,
      ...(this.nextRetryInMs !== undefined ? { nextRetryInMs: this.nextRetryInMs } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.serverInfo ? { serverInfo: this.serverInfo } : {}),
    };
  }

  async refreshStatus(): Promise<BridgeStatus> {
    const settings = await this.deps.getSettings();
    this.currentPort = settings.port;
    this.hasToken = settings.token !== null;
    if (!this.hasToken && this.state !== 'not_configured') {
      this.setState('not_configured');
    }
    return this.getStatus();
  }

  async connect(): Promise<void> {
    if (this.inFlightConnect) {
      return this.inFlightConnect;
    }

    if (
      this.activeSocket &&
      (this.activeSocket.readyState === SOCKET_OPEN ||
        this.activeSocket.readyState === SOCKET_CONNECTING)
    ) {
      return;
    }

    const myRevision = this.settingsRevision;
    const attempt = (async () => {
      const settings = await this.deps.getSettings();

      // Abort if settings or explicit reconnect superseded this attempt while awaiting storage.
      if (myRevision !== this.settingsRevision) {
        return;
      }

      this.currentPort = settings.port;
      this.hasToken = settings.token !== null;

      if (!settings.token) {
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.deps.clearKeepaliveAlarm();
        this.reconnectAttempt = 0;
        this.setState('not_configured');
        return;
      }

      this.clearReconnectTimer();
      this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

      const myGen = ++this.connectionGeneration;
      const ws = this.deps.createSocket(`ws://127.0.0.1:${settings.port}`);
      this.activeSocket = ws;

      ws.addEventListener('open', () => {
        if (myGen !== this.connectionGeneration || ws !== this.activeSocket) return;
        this.setState('authenticating');
        ws.send(
          JSON.stringify({
            type: 'auth_hello',
            requestId: crypto.randomUUID(),
            token: settings.token,
            clientVersion: this.deps.getClientVersion(),
            timestamp: new Date().toISOString(),
          }),
        );
      });

      ws.addEventListener('message', (event) => {
        if (myGen !== this.connectionGeneration || ws !== this.activeSocket) return;

        let json: unknown;
        try {
          json = JSON.parse(String(event.data));
        } catch {
          return;
        }

        const parsed = BridgeWireMessageSchema.safeParse(json);
        if (!parsed.success) return;

        const msg = parsed.data;
        if (msg.type === 'auth_ack') {
          if (msg.authenticated) {
            this.reconnectAttempt = 0;
            this.serverInfo = msg.serverInfo;
            this.setState('connected');
            this.startHeartbeat(ws, myGen);
            this.deps.scheduleKeepaliveAlarm();
            ws.send(
              JSON.stringify({
                type: 'event',
                event: 'extension_ready',
                payload: {},
                timestamp: new Date().toISOString(),
              }),
            );
          } else {
            this.clearReconnectTimer();
            this.stopHeartbeat();
            this.deps.clearKeepaliveAlarm();
            this.setState('authentication_failed', {
              error: msg.error?.message ?? 'Bridge authentication failed',
            });
            ws.close(4001, 'Authentication failed');
          }
          return;
        }

        if (msg.type === 'event' && msg.event === 'heartbeat') {
          if (
            this.outstandingHeartbeatSeq !== null &&
            msg.payload?.ack === true &&
            typeof msg.payload?.seq === 'number' &&
            msg.payload.seq === this.outstandingHeartbeatSeq
          ) {
            this.clearHeartbeatTimeout();
          }
          return;
        }

        if (msg.type === 'client_response') {
          const pending = this.pendingClientRequests.get(msg.requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingClientRequests.delete(msg.requestId);
          pending.resolve(msg);
          return;
        }

        if (msg.type === 'request' && this.state === 'connected') {
          void this.deps.onBridgeRequest(ws, msg);
        }
      });

      ws.addEventListener('close', () => {
        if (myGen !== this.connectionGeneration || ws !== this.activeSocket) {
          return;
        }

        const wasConnected = this.state === 'connected';
        this.activeSocket = null;
        this.stopHeartbeat();
        this.rejectPendingClientRequests('Bridge disconnected');

        if (this.state === 'authentication_failed' || this.state === 'not_configured') {
          this.deps.clearKeepaliveAlarm();
          return;
        }

        if (wasConnected) {
          this.lastError = 'Local MCP server disconnected. Attempting to reconnect...';
          this.setState('reconnecting', { error: this.lastError });
        } else {
          this.lastError = `Unable to reach local MCP server on 127.0.0.1:${this.currentPort}`;
        }
        this.scheduleReconnect(wasConnected);
      });

      ws.addEventListener('error', () => {
        if (myGen !== this.connectionGeneration || ws !== this.activeSocket) {
          return;
        }
        ws.close();
      });
    })();

    this.inFlightConnect = attempt;
    try {
      await attempt;
    } finally {
      if (this.inFlightConnect === attempt) {
        this.inFlightConnect = null;
      }
    }
  }

  async reconnectNow(): Promise<void> {
    this.settingsRevision += 1;
    this.inFlightConnect = null;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.reconnectAttempt = 0;
    this.lastError = undefined;

    if (this.state === 'authentication_failed') {
      this.state = 'connecting';
    }

    const oldSocket = this.activeSocket;
    this.connectionGeneration += 1;
    this.activeSocket = null;
    this.rejectPendingClientRequests('Reconnecting bridge');
    oldSocket?.close(1000, 'Reconnecting');

    await this.connect();
  }

  onKeepaliveAlarm(): void {
    if (this.state === 'not_configured' || this.state === 'authentication_failed') {
      return;
    }
    if (this.state === 'connected' && this.activeSocket?.readyState === SOCKET_OPEN) {
      this.sendHeartbeat(this.activeSocket, this.connectionGeneration);
      return;
    }
    void this.connect();
  }

  async forwardClientRequest(
    action: ClientMemoryAction,
    payload: Record<string, unknown>,
  ): Promise<ClientResponseMessage> {
    if (!this.activeSocket || this.activeSocket.readyState !== SOCKET_OPEN || this.state !== 'connected') {
      throw new Error('Bridge is not connected and authenticated');
    }

    const requestId = crypto.randomUUID();
    return new Promise<ClientResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClientRequests.delete(requestId);
        reject(new Error(`Memory bridge request ${action} timed out`));
      }, this.clientRequestTimeoutMs);

      this.pendingClientRequests.set(requestId, { resolve, reject, timer });

      this.activeSocket!.send(
        JSON.stringify({
          type: 'client_request',
          requestId,
          action,
          payload,
          timestamp: new Date().toISOString(),
        }),
      );
    });
  }

  dispose(): void {
    this.settingsRevision += 1;
    this.inFlightConnect = null;
    this.connectionGeneration += 1;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.deps.clearKeepaliveAlarm();
    this.rejectPendingClientRequests('Extension shutting down');
    const oldSocket = this.activeSocket;
    this.activeSocket = null;
    oldSocket?.close(1000, 'Extension shutting down');
  }

  private setState(
    next: BridgeConnectionState,
    options?: { error?: string; retryInMs?: number },
  ): void {
    this.state = next;
    this.lastError = options?.error;
    this.nextRetryInMs = options?.retryInMs;
    this.deps.onStatusChange(this.getStatus());
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(wasConnected = false): void {
    if (
      this.reconnectTimer !== null ||
      this.state === 'not_configured' ||
      this.state === 'authentication_failed'
    ) {
      return;
    }

    const delay = this.calcBackoff(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.setState(wasConnected || this.state === 'reconnecting' ? 'reconnecting' : 'server_unavailable', {
      error: this.lastError,
      retryInMs: delay,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextRetryInMs = undefined;
      void this.connect();
    }, delay);
  }

  private startHeartbeat(ws: SocketLike, gen: number): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat(ws, gen);
    }, this.heartbeatIntervalMs);
  }

  private sendHeartbeat(ws: SocketLike, gen: number): void {
    if (gen !== this.connectionGeneration || ws !== this.activeSocket || ws.readyState !== SOCKET_OPEN) {
      return;
    }

    // Never overlap heartbeats or extend an outstanding heartbeat deadline.
    if (this.outstandingHeartbeatSeq !== null || this.heartbeatTimeoutTimer !== null) {
      return;
    }

    const seq = ++this.heartbeatSeq;
    this.outstandingHeartbeatSeq = seq;

    this.heartbeatTimeoutTimer = setTimeout(() => {
      if (gen !== this.connectionGeneration || ws !== this.activeSocket) return;
      this.outstandingHeartbeatSeq = null;
      this.heartbeatTimeoutTimer = null;
      this.lastError = 'Bridge heartbeat timed out';
      ws.close(4000, 'Heartbeat timeout');
    }, this.heartbeatTimeoutMs);

    ws.send(
      JSON.stringify({
        type: 'event',
        event: 'heartbeat',
        payload: { seq },
        timestamp: new Date().toISOString(),
      }),
    );
  }

  private clearHeartbeatTimeout(): void {
    this.outstandingHeartbeatSeq = null;
    if (this.heartbeatTimeoutTimer !== null) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatTimeout();
  }

  private rejectPendingClientRequests(reason: string): void {
    for (const [id, pending] of this.pendingClientRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingClientRequests.delete(id);
    }
  }
}
