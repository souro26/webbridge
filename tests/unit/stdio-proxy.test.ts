import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { startStdioProxy, type WebBridgeRuntime } from '../../apps/mcp-server/src/services/server.js';

const noopLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function createTestIpcPath(label: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\webbridge-proxy-unit-${label}-${process.pid}-${Date.now()}`;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-proxy-${label}-`));
  return path.join(dir, 'companion.sock');
}

function parseJsonLines(chunks: string[]): Array<Record<string, unknown>> {
  return chunks
    .join('')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('startStdioProxy strict fail-fast and reconnect lifecycle', () => {
  const servers: net.Server[] = [];
  const runtimes: WebBridgeRuntime[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.stop();
    }
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  it('fails fast without queuing or replaying browser actions during disconnect, reinit, and second disconnect, with exactly one response per request', async () => {
    const ipcPath = createTestIpcPath('failfast');
    const sockets = new Set<net.Socket>();
    const executedOnServer: Array<{ id: unknown; method: unknown }> = [];
    let holdReinitResponse = false;
    let heldReinitSocket: net.Socket | null = null;
    let heldReinitId: unknown = null;

    const startServer = async () => {
      const srv = net.createServer((sock) => {
        sockets.add(sock);
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let idx = buf.indexOf('\n');
          while (idx !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (line) {
              const msg = JSON.parse(line) as { id?: unknown; method?: string };
              if (msg.id !== undefined && msg.method !== undefined) {
                executedOnServer.push({ id: msg.id, method: msg.method });
                if (holdReinitResponse && msg.id === '__webbridge_proxy_reinit__') {
                  heldReinitSocket = sock;
                  heldReinitId = msg.id;
                } else {
                  sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\n`);
                }
              }
            }
            idx = buf.indexOf('\n');
          }
        });
        sock.on('close', () => sockets.delete(sock));
      });
      servers.push(srv);
      await new Promise<void>((resolve) => srv.listen(ipcPath, resolve));
      return srv;
    };

    let srv1 = await startServer();

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stdoutChunks: string[] = [];
    stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString('utf8')));

    let exitedWith: number | null = null;
    const runtime = await startStdioProxy(ipcPath, noopLogger, {
      stdin,
      stdout,
      onExit: (code) => {
        exitedWith = code;
      },
    });
    runtimes.push(runtime);

    // 1. Initial handshake + normal request (id: 1)
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await waitFor(() => parseJsonLines(stdoutChunks).some((m) => m.id === 1));

    // 2. Drop IPC server (daemon crash) while proxy is disconnected
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => srv1.close(() => resolve()));

    // Browser action arriving while disconnected -> immediate -32000 error; notification produces no response
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: '#pay' } },
      })}\n`,
    );
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' })}\n`);
    await waitFor(() => parseJsonLines(stdoutChunks).some((m) => m.id === 2));

    // 3. Restart server with reinit held -> test request arriving DURING reinitialization (id: 3)
    holdReinitResponse = true;
    const srv2 = await startServer();
    await waitFor(() => heldReinitSocket !== null);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: '#delete' } },
      })}\n`,
    );
    await waitFor(() => parseJsonLines(stdoutChunks).some((m) => m.id === 3));

    // 4. Second disconnect BEFORE reinit finishes -> must not duplicate errors or replay id: 2 / id: 3
    heldReinitSocket!.destroy();
    await new Promise<void>((resolve) => srv2.close(() => resolve()));

    // 5. Restart server normally -> proxy completes reinit and handles id: 4, while id: 2 & id: 3 were NEVER executed on server
    holdReinitResponse = false;
    heldReinitSocket = null;
    await startServer();
    await waitFor(() =>
      executedOnServer.filter((e) => e.id === '__webbridge_proxy_reinit__').length >= 2,
    );
    // Allow brief settle for notifications/initialized
    await new Promise((r) => setTimeout(r, 50));

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browser_get_tabs', arguments: {} },
      })}\n`,
    );
    await waitFor(() => parseJsonLines(stdoutChunks).some((m) => m.id === 4));

    const responses = parseJsonLines(stdoutChunks);
    // Exactly one response/error per client request id (1, 2, 3, 4), and no synthetic reinit or notification leak
    expect(responses.filter((r) => r.id === 1)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 2)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 3)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 4)).toHaveLength(1);
    expect(responses.some((r) => r.id === '__webbridge_proxy_reinit__')).toBe(false);
    expect(responses).toHaveLength(4);

    // Rejected requests 2 and 3 were NEVER executed on the daemon after reconnect
    expect(executedOnServer.some((e) => e.id === 2)).toBe(false);
    expect(executedOnServer.some((e) => e.id === 3)).toBe(false);
    expect(executedOnServer.some((e) => e.id === 4)).toBe(true);

    // Closing stdin exits proxy cleanly
    stdin.end();
    await waitFor(() => exitedWith === 0);
  });
});
