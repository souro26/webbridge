import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  BrowserTransport,
  BridgeEventHandler,
  ConnectionStateHandler,
} from '@webbridge/browser-core';
import {
  BridgeWireMessageSchema,
  WebBridgeError,
  type BridgeAction,
  type BridgeRequestMessage,
  type BridgeResponseMessage,
  type BridgeServerInfo,
  type ClientMemoryAction,
} from '@webbridge/shared';
import type { Logger } from '../logger.js';

const DEFAULT_AUTH_TIMEOUT_MS = 5_000;

interface PendingRequest {
  resolve: (response: BridgeResponseMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  correlationId: string;
}

export interface LocalhostWebSocketTransportOptions {
  host: string;
  port: number;
  authToken: string;
  logger: Logger;
  authTimeoutMs?: number;
  serverInfo?: BridgeServerInfo;
}

export type ClientRequestHandler = (
  action: ClientMemoryAction,
  payload: Record<string, unknown>,
) => Promise<unknown>;

function timingSafeTokenMatch(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Localhost-only WebSocket transport for v0.1.1.
 * Binds strictly to 127.0.0.1, enforces a 5-second auth_hello handshake timeout
 * with constant-time token comparison, and never disconnects an active
 * authenticated extension when unauthenticated sockets connect.
 */
export class LocalhostWebSocketTransport implements BrowserTransport {
  private wss: WebSocketServer | null = null;
  private activeSocket: WebSocket | null = null;
  private authenticated = false;
  private connectionGeneration = 0;
  private readonly authTimeoutMs: number;
  private readonly pendingAuth = new Map<WebSocket, NodeJS.Timeout>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventHandlers = new Set<BridgeEventHandler>();
  private readonly disconnectHandlers = new Set<ConnectionStateHandler>();
  private clientRequestHandler: ClientRequestHandler | null = null;

  constructor(private readonly options: LocalhostWebSocketTransportOptions) {
    if (options.host !== '127.0.0.1' && options.host !== 'localhost') {
      throw new WebBridgeError(
        'VALIDATION_ERROR',
        `Bridge WebSocket server must bind to loopback only, got: ${options.host}`,
      );
    }
    if (!options.authToken || options.authToken.trim().length < 16) {
      throw new WebBridgeError(
        'VALIDATION_ERROR',
        'Bridge authentication token must be at least 16 characters',
      );
    }
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  }

  setClientRequestHandler(handler: ClientRequestHandler): void {
    this.clientRequestHandler = handler;
  }

  isConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === 1 && this.authenticated;
  }

  async start(): Promise<void> {
    if (this.wss) return;

    await new Promise<void>((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: this.options.port,
      });

      wss.once('listening', () => {
        this.wss = wss;
        this.options.logger.info('Bridge WebSocket server listening', {
          host: '127.0.0.1',
          port: this.options.port,
        });
        resolve();
      });

      wss.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          reject(
            new WebBridgeError(
              'TRANSPORT_ERROR',
              `Bridge port 127.0.0.1:${this.options.port} is already in use by another WebBridge MCP server instance. Stop the other instance or set WEBBRIDGE_BRIDGE_PORT.`,
              { details: { code: 'EADDRINUSE', host: '127.0.0.1', port: this.options.port }, cause: err },
            ),
          );
          return;
        }
        reject(err);
      });

      wss.on('connection', (socket) => this.handleConnection(socket));
    });
  }

  async stop(): Promise<void> {
    this.rejectAllPending('Bridge transport stopping');

    for (const [socket, timer] of this.pendingAuth.entries()) {
      clearTimeout(timer);
      this.pendingAuth.delete(socket);
      socket.removeAllListeners();
      if (socket.readyState === 0 || socket.readyState === 1) {
        socket.close(1001, 'Server shutting down');
      }
    }

    if (this.activeSocket) {
      const active = this.activeSocket;
      this.activeSocket = null;
      this.authenticated = false;
      active.removeAllListeners();
      if (active.readyState === 0 || active.readyState === 1) {
        active.close(1000, 'Server shutting down');
      }
    }

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss?.close(() => resolve()));
      this.wss = null;
    }
  }

  async sendRequest(
    action: BridgeAction,
    payload: Record<string, unknown>,
    options?: { correlationId?: string; timeoutMs?: number },
  ): Promise<BridgeResponseMessage> {
    if (!this.isConnected() || !this.activeSocket) {
      throw new WebBridgeError(
        'TRANSPORT_DISCONNECTED',
        'No authenticated Chrome extension connection',
        { correlationId: options?.correlationId },
      );
    }

    const requestId = randomUUID();
    const correlationId = options?.correlationId ?? randomUUID();
    const timeoutMs = options?.timeoutMs ?? 15_000;

    const message: BridgeRequestMessage = {
      type: 'request',
      requestId,
      correlationId,
      action,
      payload,
      timestamp: new Date().toISOString(),
    };

    return new Promise<BridgeResponseMessage>((resolve, reject) => {
      const generation = this.connectionGeneration;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.options.logger.warn('Bridge request timed out', {
          action,
          browserCommandId: requestId,
          correlationId,
          connectionGeneration: generation,
          timeoutMs,
        });
        reject(
          new WebBridgeError('TIMEOUT', `Bridge request ${action} timed out after ${timeoutMs}ms`, {
            correlationId,
          }),
        );
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer, correlationId });

      this.activeSocket?.send(JSON.stringify(message), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          this.options.logger.warn('Failed to send bridge request', {
            action,
            browserCommandId: requestId,
            correlationId,
            connectionGeneration: generation,
          });
          reject(
            new WebBridgeError('TRANSPORT_ERROR', 'Failed to send bridge request', {
              correlationId,
              cause: err,
            }),
          );
        }
      });
    });
  }

  onEvent(handler: BridgeEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onDisconnect(handler: ConnectionStateHandler): () => void {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  private rejectAllPending(reason: string): void {
    for (const [requestId, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      entry.reject(
        new WebBridgeError('TRANSPORT_DISCONNECTED', reason, {
          correlationId: entry.correlationId,
        }),
      );
    }
  }

  private clearPendingAuth(socket: WebSocket): void {
    const timer = this.pendingAuth.get(socket);
    if (timer) {
      clearTimeout(timer);
      this.pendingAuth.delete(socket);
    }
  }

  private handleConnection(socket: WebSocket): void {
    this.options.logger.info('Extension WebSocket connection opened; awaiting auth_hello');
    let socketAuthenticated = false;

    const authTimer = setTimeout(() => {
      if (socketAuthenticated) return;
      this.pendingAuth.delete(socket);
      this.options.logger.warn('Extension WebSocket authentication timed out');
      if (socket.readyState === 1) {
        socket.send(
          JSON.stringify({
            type: 'auth_ack',
            requestId: randomUUID(),
            authenticated: false,
            error: {
              code: 'TIMEOUT',
              message: 'Authentication handshake timed out',
            },
            timestamp: new Date().toISOString(),
          }),
        );
      }
      socket.close(4001, 'Authentication timeout');
    }, this.authTimeoutMs);

    this.pendingAuth.set(socket, authTimer);

    const onMessage = (raw: unknown) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(String(raw));
      } catch {
        this.options.logger.warn('Received invalid JSON over bridge WebSocket');
        return;
      }

      const parsed = BridgeWireMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.options.logger.warn('Received malformed bridge message', {
          issues: parsed.error.issues.length,
        });
        return;
      }

      const msg = parsed.data;

      if (msg.type === 'auth_hello') {
        this.clearPendingAuth(socket);
        const ok = timingSafeTokenMatch(msg.token, this.options.authToken);

        if (!ok) {
          socket.send(
            JSON.stringify({
              type: 'auth_ack',
              requestId: msg.requestId,
              authenticated: false,
              error: {
                code: 'AUTH_FAILED',
                message: 'Invalid bridge authentication token',
              },
              timestamp: new Date().toISOString(),
            }),
          );
          this.options.logger.warn('Extension WebSocket authentication failed');
          socket.close(4001, 'Authentication failed');
          return;
        }

        // Replace any prior authenticated socket only after the new socket succeeds.
        const previousSocket = this.activeSocket;
        socketAuthenticated = true;
        this.activeSocket = socket;
        this.authenticated = true;
        const generation = ++this.connectionGeneration;

        socket.send(
          JSON.stringify({
            type: 'auth_ack',
            requestId: msg.requestId,
            authenticated: true,
            ...(this.options.serverInfo ? { serverInfo: this.options.serverInfo } : {}),
            timestamp: new Date().toISOString(),
          }),
        );

        this.options.logger.info('Extension WebSocket authenticated', {
          clientVersion: msg.clientVersion,
          connectionGeneration: generation,
        });

        if (previousSocket && previousSocket !== socket) {
          previousSocket.close(1000, 'Replaced by newer extension connection');
        }
        return;
      }

      if (!socketAuthenticated || this.activeSocket !== socket) {
        this.clearPendingAuth(socket);
        this.options.logger.warn('Rejected unauthenticated bridge message', { type: msg.type });
        socket.close(4001, 'Authentication required');
        return;
      }

      if (msg.type === 'response') {
        const pending = this.pending.get(msg.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(msg.requestId);
        pending.resolve(msg);
        return;
      }

      if (msg.type === 'event') {
        if (msg.event === 'heartbeat') {
          if (socket.readyState === 1) {
            socket.send(
              JSON.stringify({
                type: 'event',
                event: 'heartbeat',
                payload: { ack: true, ...msg.payload },
                timestamp: new Date().toISOString(),
              }),
            );
          }
          return;
        }
        for (const handler of this.eventHandlers) {
          handler(msg);
        }
        return;
      }

      if (msg.type === 'client_request') {
        void this.handleClientRequest(socket, msg.requestId, msg.action, msg.payload);
      }
    };

    const onError = () => {
      this.options.logger.warn('Bridge WebSocket socket error');
    };

    const onClose = () => {
      this.clearPendingAuth(socket);
      socket.removeListener('message', onMessage);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);

      if (this.activeSocket === socket) {
        this.activeSocket = null;
        this.authenticated = false;
        this.rejectAllPending('Chrome extension disconnected');
        for (const handler of this.disconnectHandlers) {
          handler();
        }
      }
      this.options.logger.info('Extension WebSocket connection closed');
    };

    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.on('close', onClose);
  }

  private async handleClientRequest(
    socket: WebSocket,
    requestId: string,
    action: ClientMemoryAction,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.clientRequestHandler) {
      socket.send(
        JSON.stringify({
          type: 'client_response',
          requestId,
          ok: false,
          error: { code: 'NOT_IMPLEMENTED', message: 'No memory handler registered' },
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    try {
      const result = await this.clientRequestHandler(action, payload);
      socket.send(
        JSON.stringify({
          type: 'client_response',
          requestId,
          ok: true,
          payload: result,
          timestamp: new Date().toISOString(),
        }),
      );
    } catch (err) {
      const structured =
        err instanceof WebBridgeError
          ? err.toJSON()
          : {
              code: 'INTERNAL_ERROR' as const,
              message: err instanceof Error ? err.message : 'Unknown error',
            };
      socket.send(
        JSON.stringify({
          type: 'client_response',
          requestId,
          ok: false,
          error: structured,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }
}
