import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../apps/mcp-server/src/config.js';
import type { Logger } from '../../apps/mcp-server/src/logger.js';
import { startWebBridgeServer, type WebBridgeRuntime } from '../../apps/mcp-server/src/services/server.js';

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

function getTestIpcPath(tag: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\webbridge-test-${tag}-${randomUUID()}`;
  }
  return path.join(os.tmpdir(), `webbridge-test-${tag}-${randomUUID()}.sock`);
}

class IpcClientTransport implements Transport {
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  private socket: net.Socket | null = null;
  private buffer = '';

  constructor(private readonly ipcPath: string) {}

  async start(): Promise<void> {
    this.socket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.connect(this.ipcPath);
      sock.once('connect', () => resolve(sock));
      sock.once('error', (err) => reject(err));
    });
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length > 0) {
          try {
            const msg = JSONRPCMessageSchema.parse(JSON.parse(line));
            this.onmessage?.(msg);
          } catch (err) {
            this.onerror?.(err instanceof Error ? err : new Error('Invalid JSON-RPC frame'));
          }
        }
        idx = this.buffer.indexOf('\n');
      }
    });
    this.socket.on('close', () => this.onclose?.());
    this.socket.on('error', (err) => this.onerror?.(err));
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (!this.socket || this.socket.destroyed) throw new Error('Not connected');
    await new Promise<void>((resolve, reject) => {
      this.socket!.write(`${JSON.stringify(message)}\n`, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.socket?.end();
    this.socket = null;
  }
}

describe('Single-owner Local Companion Daemon & Local IPC', () => {
  const tempDirs: string[] = [];
  const runtimes: WebBridgeRuntime[] = [];
  const clients: Client[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.close().catch(() => {});
    }
    while (runtimes.length > 0) {
      await runtimes.pop()?.stop().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves multiple independent MCP sessions over Windows named pipe / Unix socket sharing one SQLite & bridge', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-ipc-test-'));
    tempDirs.push(dir);
    const port = await getFreePort();
    const ipcPath = getTestIpcPath('multi');

    const baseConfig = loadConfig();
    const runtime = await startWebBridgeServer(
      {
        ...baseConfig,
        bridgePort: port,
        bridgeAuthToken: 'companion-ipc-test-token-1234',
        dbPath: path.join(dir, 'companion.sqlite'),
        tokenFilePath: path.join(dir, 'token'),
        ipcPath,
      },
      noopLogger,
      { daemonOnly: true, enableIpc: true },
    );
    expect(runtime.mode).toBe('daemon');
    runtimes.push(runtime);

    // Connect two independent MCP clients over local IPC
    const client1 = new Client({ name: 'ipc-client-1', version: '0.1.0' });
    const client2 = new Client({ name: 'ipc-client-2', version: '0.1.0' });
    clients.push(client1, client2);

    await client1.connect(new IpcClientTransport(ipcPath));
    await client2.connect(new IpcClientTransport(ipcPath));

    const [tools1, tools2] = await Promise.all([client1.listTools(), client2.listTools()]);
    expect(tools1.tools).toHaveLength(13);
    expect(tools2.tools).toHaveLength(13);

    // Client 1 writes and approves a memory; Client 2 reads it from the shared SQLite repo
    const saveRes = await client1.callTool({
      name: 'save_user_feedback',
      arguments: {
        taskCategory: 'email',
        originalContent: 'I am thrilled to share this amazing update.',
        revisedContent: 'Here is the status update.',
      },
    });
    const saved = JSON.parse((saveRes.content[0] as { text: string }).text) as {
      pendingMemory: { id: string };
    };
    await client1.callTool({
      name: 'update_memory',
      arguments: { id: saved.pendingMemory.id, approvalStatus: 'approved' },
    });

    // Disconnect Client 1 -> Client 2 continues working normally
    await client1.close();

    const ctxRes = await client2.callTool({
      name: 'get_relevant_context',
      arguments: { taskCategory: 'email' },
    });
    const ctx = JSON.parse((ctxRes.content[0] as { text: string }).text) as {
      memories: Array<{ id: string }>;
    };
    expect(ctx.memories.some((m) => m.id === saved.pendingMemory.id)).toBe(true);
  }, 15_000);

  it('allows two spawned stdio MCP server processes to share one Companion without EADDRINUSE', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-stdio-ipc-'));
    tempDirs.push(dir);
    const port = await getFreePort();
    const ipcPath = getTestIpcPath('stdio-proxy');
    const serverEntry = path.resolve(process.cwd(), 'apps/mcp-server/dist/index.js');

    const env = {
      ...process.env,
      WEBBRIDGE_DB_PATH: path.join(dir, 'shared.sqlite'),
      WEBBRIDGE_TOKEN_PATH: path.join(dir, 'token'),
      WEBBRIDGE_BRIDGE_PORT: String(port),
      WEBBRIDGE_BRIDGE_TOKEN: 'stdio-proxy-test-token-1234',
      WEBBRIDGE_IPC_PATH: ipcPath,
    };

    // Process 1 becomes the single-owner standalone + IPC host
    const client1 = new Client({ name: 'stdio-client-1', version: '0.1.0' });
    clients.push(client1);
    await client1.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
        env,
        stderr: 'pipe',
      }),
    );

    // Process 2 detects ipcPath and attaches as a stdio-to-IPC proxy (no EADDRINUSE!)
    const client2 = new Client({ name: 'stdio-client-2', version: '0.1.0' });
    clients.push(client2);
    await client2.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
        env,
        stderr: 'pipe',
      }),
    );

    const [t1, t2] = await Promise.all([client1.listTools(), client2.listTools()]);
    expect(t1.tools).toHaveLength(13);
    expect(t2.tools).toHaveLength(13);

    // Both clients return structured TRANSPORT_DISCONNECTED for browser tools
    const b2 = await client2.callTool({ name: 'browser_get_tabs', arguments: {} });
    expect(b2.isError).toBe(true);
    expect(JSON.parse((b2.content[0] as { text: string }).text).code).toBe(
      'TRANSPORT_DISCONNECTED',
    );
  }, 20_000);
});
