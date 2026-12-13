import { EventEmitter } from 'node:events';
import type net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { IpcServerTransport } from '../../apps/mcp-server/src/transport/ipcTransport.js';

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
