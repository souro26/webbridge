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
});
