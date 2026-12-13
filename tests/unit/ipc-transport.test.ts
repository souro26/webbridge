import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ensurePrivateIpcDirectory,
  IpcServerTransport,
  LocalIpcServer,
} from '../../apps/mcp-server/src/transport/ipcTransport.js';

class FakeNetSocket extends EventEmitter {
  public destroyed = false;
  public written: string[] = [];
  public ended = false;

  setEncoding(_enc: BufferEncoding): this {
    return this;
  }

  write(data: string, _enc: BufferEncoding, cb?: (err?: Error | null) => void): boolean {
    this.written.push(data);
    cb?.(null);
    return true;
  }

  end(): this {
    this.ended = true;
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

describe('IpcServerTransport', () => {
  it('parses split NDJSON chunks and CRLF lines into JSON-RPC messages', async () => {
    const socket = new FakeNetSocket();
    const transport = new IpcServerTransport(socket as unknown as net.Socket);
    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    await transport.start();

    const msg1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const msg2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    // Split across chunks with CRLF
    socket.emit('data', `${msg1.slice(0, 10)}`);
    socket.emit('data', `${msg1.slice(10)}\r\n${msg2}\n`);

    expect(received).toHaveLength(2);
    expect((received[0] as { id: number }).id).toBe(1);
    expect((received[1] as { id: number }).id).toBe(2);
  });

  it('reports malformed JSON-RPC frames via onerror and serializes outgoing messages', async () => {
    const socket = new FakeNetSocket();
    const transport = new IpcServerTransport(socket as unknown as net.Socket);
    const onerror = vi.fn();
    transport.onerror = onerror;

    await transport.start();
    socket.emit('data', '{not-json}\n');
    expect(onerror).toHaveBeenCalledTimes(1);

    await transport.send({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    expect(socket.written[0]).toBe('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');

    await transport.close();
    expect(socket.ended).toBe(true);
    await expect(transport.send({ jsonrpc: '2.0', id: 2, result: {} })).rejects.toThrow(
      'IPC socket is closed',
    );
  });

  it('rejects and destroys socket on oversized complete frame', async () => {
    const socket = new FakeNetSocket();
    const transport = new IpcServerTransport(socket as unknown as net.Socket, { maxFrameBytes: 64 });
    const onerror = vi.fn();
    const onclose = vi.fn();
    const onmessage = vi.fn();
    transport.onerror = onerror;
    transport.onclose = onclose;
    transport.onmessage = onmessage;

    await transport.start();
    const oversized = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'x'.repeat(100) });
    socket.emit('data', `${oversized}\n`);

    expect(onerror).toHaveBeenCalledTimes(1);
    expect(onerror.mock.calls[0]?.[0]?.message).toContain('exceeds maximum allowed size');
    expect(socket.destroyed).toBe(true);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(onmessage).not.toHaveBeenCalled();
  });

  it('rejects fragmented oversized input without newline before buffer grows indefinitely', async () => {
    const socket = new FakeNetSocket();
    const transport = new IpcServerTransport(socket as unknown as net.Socket, { maxFrameBytes: 64 });
    const onerror = vi.fn();
    const onclose = vi.fn();
    transport.onerror = onerror;
    transport.onclose = onclose;

    await transport.start();
    socket.emit('data', 'a'.repeat(40));
    expect(socket.destroyed).toBe(false);

    // Second chunk pushes incomplete buffer past 64 bytes without any '\n'
    socket.emit('data', 'b'.repeat(40));
    expect(onerror).toHaveBeenCalledTimes(1);
    expect(socket.destroyed).toBe(true);
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});

describe.runIf(process.platform !== 'win32')('POSIX IPC directory and socket security', () => {
  const noopLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

  it('rejects permissive directories owned by current user without modifying permissions', () => {
    const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shared-'));
    const worldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-world-'));
    try {
      fs.chmodSync(sharedDir, 0o755);
      expect(() => ensurePrivateIpcDirectory(path.join(sharedDir, 'companion.sock'))).toThrow(
        /too permissive/,
      );
      expect(fs.statSync(sharedDir).mode & 0o777).toBe(0o755);

      fs.chmodSync(worldDir, 0o777);
      expect(() => ensurePrivateIpcDirectory(path.join(worldDir, 'companion.sock'))).toThrow(
        /too permissive/,
      );
      expect(fs.statSync(worldDir).mode & 0o777).toBe(0o777);

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const tmpModeBefore = fs.statSync('/tmp').mode & 0o777;
        expect(() => ensurePrivateIpcDirectory('/tmp/webbridge-unsafe.sock')).toThrow(
          /must be owned by the current user/,
        );
        expect(fs.statSync('/tmp').mode & 0o777).toBe(tmpModeBefore);
      }
    } finally {
      fs.rmSync(sharedDir, { recursive: true, force: true });
      fs.rmSync(worldDir, { recursive: true, force: true });
    }
  });

  it('allows private 0700 directory, sets 0600 on socket, recovers stale socket, and preserves foreign socket on stop()', async () => {
    const tmpModeBefore = fs.statSync('/tmp').mode & 0o777;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-priv-'));
    const privateDir = path.join(base, 'run');
    const sockPath = path.join(privateDir, 'companion.sock');

    try {
      ensurePrivateIpcDirectory(sockPath);
      expect(fs.statSync(privateDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync('/tmp').mode & 0o777).toBe(tmpModeBefore);

      // Stale socket file is recovered cleanly
      fs.writeFileSync(sockPath, '');
      const srv1 = new LocalIpcServer({
        ipcPath: sockPath,
        createSessionServer: () => new McpServer({ name: 't', version: '0.1.0' }),
        logger: noopLogger,
      });
      await srv1.start();
      expect(fs.statSync(sockPath).mode & 0o777).toBe(0o600);

      // Non-owning server failing to start does NOT remove srv1's socket on stop()
      const srv2 = new LocalIpcServer({
        ipcPath: sockPath,
        createSessionServer: () => new McpServer({ name: 't', version: '0.1.0' }),
        logger: noopLogger,
      });
      await expect(srv2.start()).rejects.toThrow();
      await srv2.stop();
      expect(fs.existsSync(sockPath)).toBe(true);

      await srv1.stop();
      expect(fs.existsSync(sockPath)).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === 'win32')('Windows named-pipe IPC security and lifecycle', () => {
  const noopLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

  it('starts on a named pipe, prevents duplicate owners, and handles client connections', async () => {
    const pipePath = `\\\\.\\pipe\\webbridge-unit-${process.pid}-${Date.now()}`;
    const srv1 = new LocalIpcServer({
      ipcPath: pipePath,
      createSessionServer: () => new McpServer({ name: 't', version: '0.1.0' }),
      logger: noopLogger,
    });
    await srv1.start();

    const srv2 = new LocalIpcServer({
      ipcPath: pipePath,
      createSessionServer: () => new McpServer({ name: 't', version: '0.1.0' }),
      logger: noopLogger,
    });
    await expect(srv2.start()).rejects.toThrow();

    const client = net.createConnection(pipePath);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    client.destroy();

    await srv2.stop();
    await srv1.stop();
  });
});
