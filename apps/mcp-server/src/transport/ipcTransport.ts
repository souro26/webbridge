import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_IPC_MAX_FRAME_BYTES } from '../config.js';
import type { Logger } from '../logger.js';

export interface IpcServerTransportOptions {
  maxFrameBytes?: number;
}

/**
 * MCP SDK Transport backed by a node:net Socket using newline-delimited
 * JSON-RPC framing (matching StdioServerTransport) with bounded frame size.
 */
export class IpcServerTransport implements Transport {
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  private buffer = '';
  private started = false;
  private closed = false;
  private readonly maxFrameBytes: number;

  constructor(
    private readonly socket: net.Socket,
    options: IpcServerTransportOptions = {},
  ) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_IPC_MAX_FRAME_BYTES;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk: string) => {
      if (this.closed) return;

      this.buffer += chunk;

      let newlineIdx = this.buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) {
          this.rejectOversizedFrame();
          return;
        }
        if (line.length > 0) {
          this.handleLine(line);
        }
        if (this.closed) return;
        newlineIdx = this.buffer.indexOf('\n');
      }

      // Guard against fragmented/incomplete frames with no newline growing unboundedly.
      if (Buffer.byteLength(this.buffer, 'utf8') > this.maxFrameBytes) {
        this.rejectOversizedFrame();
      }
    });

    this.socket.on('error', (err) => {
      this.onerror?.(err);
    });

    this.socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.buffer = '';
        this.onclose?.();
      }
    });
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closed || this.socket.destroyed) {
      throw new Error('IPC socket is closed');
    }

    const line = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.socket.write(line, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    this.socket.end();
    this.onclose?.();
  }

  private rejectOversizedFrame(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    this.onerror?.(
      new Error(`IPC frame exceeds maximum allowed size (${this.maxFrameBytes} bytes)`),
    );
    this.socket.destroy();
    this.onclose?.();
  }

  private handleLine(line: string): void {
    try {
      const parsedJson = JSON.parse(line) as unknown;
      const parsedMsg = JSONRPCMessageSchema.parse(parsedJson);
      this.onmessage?.(parsedMsg);
    } catch (err) {
      this.onerror?.(err instanceof Error ? err : new Error('Invalid JSON-RPC frame over IPC'));
    }
  }
}

export function ensurePrivateIpcDirectory(ipcPath: string): void {
  const dir = path.dirname(ipcPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      fs.chmodSync(dir, 0o700);
    }
    return;
  }

  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`IPC socket parent path is not a directory: ${dir}`);
  }

  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error(`IPC socket directory must be owned by the current user: ${dir}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `IPC socket directory permissions are too permissive (${(stat.mode & 0o777).toString(8)}): ${dir}. Use a dedicated directory with 0700 permissions.`,
      );
    }
  }
}

export interface LocalIpcServerOptions {
  ipcPath: string;
  createSessionServer: () => McpServer;
  logger: Logger;
  maxFrameBytes?: number;
}

/**
 * Listens on a local Windows named pipe or POSIX Unix domain socket and
 * creates an independent McpServer session for each connected local client.
 */
export class LocalIpcServer {
  private server: net.Server | null = null;
  private ownsSocket = false;
  private readonly sessions = new Set<{ server: McpServer; transport: IpcServerTransport }>();

  constructor(private readonly options: LocalIpcServerOptions) {}

  async start(): Promise<void> {
    if (this.server) return;

    if (process.platform !== 'win32') {
      ensurePrivateIpcDirectory(this.options.ipcPath);

      // Remove stale socket file only if no active server is listening.
      if (fs.existsSync(this.options.ipcPath)) {
        const alive = await probeLocalIpc(this.options.ipcPath);
        if (!alive) {
          fs.rmSync(this.options.ipcPath, { force: true });
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        void this.handleClient(socket);
      });

      server.once('listening', () => {
        this.server = server;
        this.ownsSocket = true;
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.options.ipcPath, 0o600);
          } catch {
            // Best-effort; parent directory is already 0o700.
          }
        }
        this.options.logger.info('Local IPC server listening', {
          ipcPath: this.options.ipcPath,
        });
        resolve();
      });

      server.once('error', (err) => {
        reject(err);
      });

      server.listen({
        path: this.options.ipcPath,
        readableAll: false,
        writableAll: false,
      });
    });
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  async stop(): Promise<void> {
    const active = Array.from(this.sessions);
    this.sessions.clear();
    await Promise.all(
      active.map(async (entry) => {
        await entry.server.close().catch(() => {});
        await entry.transport.close().catch(() => {});
      }),
    );

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // Only remove the socket file if this instance actually bound and owned it.
    if (this.ownsSocket && process.platform !== 'win32' && fs.existsSync(this.options.ipcPath)) {
      fs.rmSync(this.options.ipcPath, { force: true });
    }
    this.ownsSocket = false;
  }

  private async handleClient(socket: net.Socket): Promise<void> {
    const transport = new IpcServerTransport(socket, {
      maxFrameBytes: this.options.maxFrameBytes,
    });
    const mcpServer = this.options.createSessionServer();
    const session = { server: mcpServer, transport };
    this.sessions.add(session);

    transport.onclose = () => {
      if (this.sessions.delete(session)) {
        void mcpServer.close().catch(() => {});
        this.options.logger.info('Local IPC client session closed', {
          activeSessions: this.sessions.size,
        });
      }
    };

    try {
      await mcpServer.connect(transport);
      this.options.logger.info('Local IPC client session connected', {
        activeSessions: this.sessions.size,
      });
    } catch (err) {
      this.sessions.delete(session);
      this.options.logger.warn('Failed to initialize local IPC client session', {
        message: err instanceof Error ? err.message : String(err),
      });
      await transport.close().catch(() => {});
    }
  }
}

export function probeLocalIpc(ipcPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(ipcPath);
    let settled = false;
    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
