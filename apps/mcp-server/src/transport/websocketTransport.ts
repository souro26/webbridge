import { randomUUID } from 'node:crypto';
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
  type ClientMemoryAction,
} from '@webbridge/shared';
import type { Logger } from '../logger.js';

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
}

/**
 * Localhost-only WebSocket transport for v0.1.
 * Binds strictly to 127.0.0.1 and requires an explicit auth_hello handshake
 * before accepting bridge responses or dispatching requests.
 */
export type ClientRequestHandler = (
  action: ClientMemoryAction,
  payload: Record<string, unknown>,
) => Promise<unknown>;

export class LocalhostWebSocketTransport implements BrowserTransport {
  private wss: WebSocketServer | null = null;
  private activeSocket: WebSocket | null = null;
  private authenticated = false;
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

      wss.once('error', (err) => {
        reject(err);
      });

      wss.on('connection', (socket) => this.handleConnection(socket));
    });
  }

  async stop(): Promise<void> {
    for (const [requestId, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(
        new WebBridgeError('TRANSPORT_DISCONNECTED', 'Bridge transport stopping', {
          correlationId: entry.correlationId,
        }),
      );
      this.pending.delete(requestId);
    }

    if (this.activeSocket) {
      this.activeSocket.close();
      this.activeSocket = null;
    }
    this.authenticated = false;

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
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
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

  private handleConnection(socket: WebSocket): void {
    this.options.logger.info('Extension WebSocket connection opened; awaiting auth_hello');

    if (this.activeSocket && this.activeSocket !== socket) {
      this.activeSocket.close(1000, 'Replaced by newer extension connection');
    }

    this.activeSocket = socket;
    this.authenticated = false;

    socket.on('message', (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString('utf8'));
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
        const ok = msg.token === this.options.authToken;
        this.authenticated = ok;

        socket.send(
          JSON.stringify({
            type: 'auth_ack',
            requestId: msg.requestId,
            authenticated: ok,
            ...(ok
              ? {}
              : {
                  error: {
                    code: 'AUTH_FAILED',
                    message: 'Invalid bridge authentication token',
                  },
                }),
            timestamp: new Date().toISOString(),
          }),
        );

        if (!ok) {
          this.options.logger.warn('Extension WebSocket authentication failed');
          socket.close(4001, 'Authentication failed');
        } else {
          this.options.logger.info('Extension WebSocket authenticated', {
            clientVersion: msg.clientVersion,
          });
        }
        return;
      }

      if (!this.authenticated) {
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
        for (const handler of this.eventHandlers) {
          handler(msg);
        }
        return;
      }

      if (msg.type === 'client_request') {
        void this.handleClientRequest(socket, msg.requestId, msg.action, msg.payload);
      }
    });

    socket.on('close', () => {
      if (this.activeSocket === socket) {
        this.activeSocket = null;
        this.authenticated = false;
        for (const handler of this.disconnectHandlers) {
          handler();
        }
      }
      this.options.logger.info('Extension WebSocket connection closed');
    });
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
