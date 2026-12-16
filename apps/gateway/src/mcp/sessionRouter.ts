import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { TunnelMcpFrameMessage } from '@webbridge/shared';
import type { VerifiedAccessToken } from '../auth/oauthService.js';
import type { GatewayLogger } from '../logger.js';
import type { TunnelManager } from '../tunnel/tunnelManager.js';

export interface McpSessionRouterOptions {
  maxSessionsPerUser: number;
  maxSessionsPerDevice: number;
  maxPendingRequestsPerSession: number;
  sessionTtlMs: number;
  idleEvictGraceMs?: number;
  requestTimeoutMs: number;
  tunnelManager: TunnelManager;
  logger: GatewayLogger;
  now?: () => number;
}

interface InFlightRequest {
  correlationId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface GatewayMcpSession {
  sessionId: string;
  userId: string;
  deviceId: string;
  transport: StreamableHTTPServerTransport;
  createdAtMs: number;
  lastActivityMs: number;
  inFlightRequests: Map<string | number, InFlightRequest>;
  inFlightCorrelationIds: Set<string>;
}

function writeJsonError(
  res: ServerResponse,
  statusCode: number,
  code: number,
  message: string,
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    }),
  );
}

export class McpSessionRouter {
  private readonly sessions = new Map<string, GatewayMcpSession>();
  private readonly now: () => number;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor(private readonly options: McpSessionRouterOptions) {
    this.now = options.now ?? (() => Date.now());
    this.cleanupTimer = setInterval(() => {
      void this.sweepExpiredSessions();
    }, Math.min(60_000, Math.max(5_000, Math.floor(options.sessionTtlMs / 2))));
    this.cleanupTimer.unref();
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
    auth: VerifiedAccessToken,
  ): Promise<void> {
    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

    if (!sessionId) {
      if (req.method !== 'POST' || !isInitializeRequest(parsedBody)) {
        writeJsonError(
          res,
          400,
          -32600,
          'Bad Request: Mcp-Session-Id header is required for non-initialize requests',
        );
        return;
      }

      if (!this.options.tunnelManager.isDeviceConnected(auth.deviceId)) {
        writeJsonError(
          res,
          503,
          -32001,
          'Companion device is offline or not connected to the Gateway',
        );
        return;
      }

      await this.sweepExpiredSessions();

      let userSessions = this.countSessionsByUser(auth.userId);
      if (userSessions >= this.options.maxSessionsPerUser) {
        const evicted = await this.evictOldestIdleSession((s) => s.userId === auth.userId);
        if (evicted) {
          userSessions = this.countSessionsByUser(auth.userId);
        }
      }
      if (userSessions >= this.options.maxSessionsPerUser) {
        writeJsonError(res, 429, -32002, 'Per-user concurrent MCP session limit exceeded');
        return;
      }

      let deviceSessions = this.countSessionsByDevice(auth.deviceId);
      if (deviceSessions >= this.options.maxSessionsPerDevice) {
        const evicted = await this.evictOldestIdleSession((s) => s.deviceId === auth.deviceId);
        if (evicted) {
          deviceSessions = this.countSessionsByDevice(auth.deviceId);
        }
      }
      if (deviceSessions >= this.options.maxSessionsPerDevice) {
        writeJsonError(res, 429, -32002, 'Per-device concurrent MCP session limit exceeded');
        return;
      }

      const newSessionId = randomUUID();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        onsessionclosed: (closedId) => {
          void this.closeSession(closedId, 'Client closed MCP session', true);
        },
      });

      const session: GatewayMcpSession = {
        sessionId: newSessionId,
        userId: auth.userId,
        deviceId: auth.deviceId,
        transport,
        createdAtMs: this.now(),
        lastActivityMs: this.now(),
        inFlightRequests: new Map(),
        inFlightCorrelationIds: new Set(),
      };

      transport.onmessage = (message) => {
        void this.forwardToCompanion(session, message);
      };
      transport.onerror = (err) => {
        this.options.logger.warn('StreamableHTTPServerTransport error', {
          sessionId: newSessionId,
          message: err.message,
        });
      };

      this.sessions.set(newSessionId, session);

      try {
        this.options.tunnelManager.sendToDevice(auth.deviceId, {
          type: 'session_open',
          sessionId: newSessionId,
          userId: auth.userId,
          deviceId: auth.deviceId,
          timestamp: new Date(this.now()).toISOString(),
        });
      } catch (err) {
        this.sessions.delete(newSessionId);
        await transport.close();
        writeJsonError(
          res,
          503,
          -32001,
          err instanceof Error ? err.message : 'Failed to open Companion session',
        );
        return;
      }

      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      writeJsonError(res, 404, -32001, 'MCP session not found or expired');
      return;
    }

    if (session.userId !== auth.userId || session.deviceId !== auth.deviceId) {
      this.options.logger.warn('Blocked cross-user or cross-device MCP session access', {
        sessionId,
        requestUserId: auth.userId,
        requestDeviceId: auth.deviceId,
      });
      writeJsonError(res, 403, -32003, 'Forbidden: session belongs to another user or device');
      return;
    }

    if (req.method === 'POST' && !this.options.tunnelManager.isDeviceConnected(session.deviceId)) {
      writeJsonError(
        res,
        503,
        -32001,
        'Companion device is disconnected; cannot dispatch or replay MCP request',
      );
      return;
    }

    session.lastActivityMs = this.now();
    await session.transport.handleRequest(req, res, parsedBody);
  }

  handleInboundMcpFrame(
    userId: string,
    deviceId: string,
    frame: TunnelMcpFrameMessage,
  ): void {
    const session = this.sessions.get(frame.sessionId);
    if (!session) {
      this.options.logger.warn('Dropped inbound mcp_frame for unknown session', {
        sessionId: frame.sessionId,
      });
      return;
    }

    if (session.userId !== userId || session.deviceId !== deviceId || frame.deviceId !== deviceId) {
      this.options.logger.warn('Rejected inbound mcp_frame with ownership mismatch', {
        sessionId: frame.sessionId,
        deviceId,
      });
      return;
    }

    session.lastActivityMs = this.now();
    const payload = frame.payload;

    if ('id' in payload && payload.id !== undefined && !('method' in payload)) {
      const inFlight = session.inFlightRequests.get(payload.id);
      if (!inFlight || inFlight.correlationId !== frame.correlationId) {
        this.options.logger.warn('Rejected mcp_frame with unknown or mismatched correlationId', {
          sessionId: frame.sessionId,
          correlationId: frame.correlationId,
        });
        return;
      }
      clearTimeout(inFlight.timer);
      session.inFlightRequests.delete(payload.id);
      session.inFlightCorrelationIds.delete(frame.correlationId);
    }

    void session.transport.send(payload).catch((err) => {
      this.options.logger.warn('Failed to deliver MCP response to HTTP transport', {
        sessionId: frame.sessionId,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async handleTunnelDisconnected(deviceId: string, reason: string): Promise<void> {
    const affected = Array.from(this.sessions.values()).filter((s) => s.deviceId === deviceId);
    for (const session of affected) {
      await this.closeSession(session.sessionId, reason, false);
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.cleanupTimer);
    const all = Array.from(this.sessions.values());
    for (const session of all) {
      await this.closeSession(session.sessionId, 'Gateway shutting down', true);
    }
  }

  private async forwardToCompanion(
    session: GatewayMcpSession,
    message: JSONRPCMessage,
  ): Promise<void> {
    session.lastActivityMs = this.now();
    const isRequest = 'id' in message && message.id !== undefined && 'method' in message;

    if (isRequest) {
      if (session.inFlightRequests.has(message.id)) {
        await this.sendJsonRpcError(
          session,
          message.id,
          -32600,
          `Duplicate in-flight JSON-RPC request id ${String(message.id)}`,
        );
        return;
      }
      if (session.inFlightRequests.size >= this.options.maxPendingRequestsPerSession) {
        await this.sendJsonRpcError(
          session,
          message.id,
          -32002,
          'Per-session in-flight request limit exceeded',
        );
        return;
      }
    }

    const correlationId = randomUUID();
    if (isRequest) {
      if (session.inFlightCorrelationIds.has(correlationId)) {
        await this.sendJsonRpcError(session, message.id, -32603, 'Duplicate correlationId');
        return;
      }
      const timer = setTimeout(() => {
        const entry = session.inFlightRequests.get(message.id);
        if (!entry || entry.correlationId !== correlationId) return;
        session.inFlightRequests.delete(message.id);
        session.inFlightCorrelationIds.delete(correlationId);
        this.options.logger.warn('MCP request timed out awaiting Companion response', {
          sessionId: session.sessionId,
          deviceId: session.deviceId,
          mcpRequestId: message.id,
          correlationId,
          timeoutMs: this.options.requestTimeoutMs,
        });
        void this.sendJsonRpcError(
          session,
          message.id,
          -32001,
          `Request timed out after ${this.options.requestTimeoutMs}ms; uncertain action not replayed`,
        );
      }, this.options.requestTimeoutMs);
      timer.unref();
      session.inFlightCorrelationIds.add(correlationId);
      session.inFlightRequests.set(message.id, { correlationId, timer });
    }

    try {
      this.options.tunnelManager.sendToDevice(session.deviceId, {
        type: 'mcp_frame',
        sessionId: session.sessionId,
        correlationId,
        deviceId: session.deviceId,
        payload: message,
        timestamp: new Date(this.now()).toISOString(),
      });
    } catch (err) {
      if (isRequest) {
        const entry = session.inFlightRequests.get(message.id);
        if (entry) {
          clearTimeout(entry.timer);
          session.inFlightRequests.delete(message.id);
          session.inFlightCorrelationIds.delete(entry.correlationId);
        }
        await this.sendJsonRpcError(
          session,
          message.id,
          -32001,
          err instanceof Error ? err.message : 'Companion tunnel disconnected; action not replayed',
        );
      }
    }
  }

  private async sendJsonRpcError(
    session: GatewayMcpSession,
    id: string | number,
    code: number,
    message: string,
  ): Promise<void> {
    try {
      await session.transport.send({
        jsonrpc: '2.0',
        id,
        error: { code, message },
      });
    } catch {
      // Ignore if HTTP transport already closed.
    }
  }

  private async closeSession(
    sessionId: string,
    reason: string,
    notifyCompanion: boolean,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);

    for (const [reqId, inFlight] of session.inFlightRequests.entries()) {
      clearTimeout(inFlight.timer);
      session.inFlightCorrelationIds.delete(inFlight.correlationId);
      await this.sendJsonRpcError(
        session,
        reqId,
        -32001,
        `Session closed (${reason}); uncertain action not replayed`,
      );
    }
    session.inFlightRequests.clear();

    if (notifyCompanion && this.options.tunnelManager.isDeviceConnected(session.deviceId)) {
      try {
        this.options.tunnelManager.sendToDevice(session.deviceId, {
          type: 'session_close',
          sessionId,
          reason,
          timestamp: new Date(this.now()).toISOString(),
        });
      } catch {
        // Ignore send error during teardown.
      }
    }

    try {
      await session.transport.close();
    } catch {
      // Ignore close error.
    }
  }

  private async sweepExpiredSessions(): Promise<void> {
    const cutoff = this.now() - this.options.sessionTtlMs;
    const expired = Array.from(this.sessions.values()).filter((s) => s.lastActivityMs < cutoff);
    for (const session of expired) {
      await this.closeSession(session.sessionId, 'Session expired', true);
    }
  }

  private async evictOldestIdleSession(
    predicate: (session: GatewayMcpSession) => boolean,
  ): Promise<boolean> {
    const graceMs = this.options.idleEvictGraceMs ?? 5_000;
    const cutoff = this.now() - graceMs;
    let candidate: GatewayMcpSession | undefined;
    for (const session of this.sessions.values()) {
      if (!predicate(session)) continue;
      if (session.inFlightRequests.size > 0) continue;
      if (session.lastActivityMs > cutoff) continue;
      if (!candidate || session.lastActivityMs < candidate.lastActivityMs) {
        candidate = session;
      }
    }
    if (!candidate) {
      return false;
    }
    this.options.logger.info('Evicting least-recently-used idle MCP session', {
      sessionId: candidate.sessionId,
      deviceId: candidate.deviceId,
      userId: candidate.userId,
      idleMs: this.now() - candidate.lastActivityMs,
    });
    await this.closeSession(
      candidate.sessionId,
      'Evicted idle MCP session to admit new client session',
      true,
    );
    return true;
  }

  private countSessionsByUser(userId: string): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.userId === userId) count += 1;
    }
    return count;
  }

  private countSessionsByDevice(deviceId: string): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.deviceId === deviceId) count += 1;
    }
    return count;
  }
}
