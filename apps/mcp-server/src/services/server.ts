import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type BrowserController, TransportBrowserController } from '@webbridge/browser-core';
import {
  initializeDatabase,
  type MemoryRepository,
  SqliteMemoryRepository,
} from '@webbridge/memory-core';
import {
  SaveUserFeedbackInputSchema,
  UpdateMemoryInputSchema,
  UpdateStyleExampleInputSchema,
  UpsertUserProfileInputSchema,
  WebBridgeError,
} from '@webbridge/shared';
import {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_REQUEST_TIMEOUT_MS,
  getDefaultDbPath,
  getDefaultTokenFilePath,
  type ServerConfig,
} from '../config.js';
import type { Logger } from '../logger.js';
import { registerBrowserTools, registerMemoryTools } from '../tools/index.js';
import {
  LocalhostWebSocketTransport,
  LocalIpcServer,
  probeLocalIpc,
} from '../transport/index.js';

export interface WebBridgeMcpDeps {
  browserController: BrowserController;
  memoryRepository: MemoryRepository;
  serverInfo?: {
    name?: string;
    version?: string;
  };
}

export interface WebBridgeRuntime {
  mode: 'standalone' | 'daemon' | 'proxy';
  stop(): Promise<void>;
}

export interface StartWebBridgeServerOptions {
  daemonOnly?: boolean;
  enableIpc?: boolean;
}

/**
 * Creates a configured McpServer wired to the shared BrowserController and
 * MemoryRepository without binding it to a specific MCP transport.
 */
export function createWebBridgeMcpServer(deps: WebBridgeMcpDeps): McpServer {
  const mcpServer = new McpServer({
    name: deps.serverInfo?.name ?? 'webbridge',
    version: deps.serverInfo?.version ?? '0.1.1',
  });

  registerBrowserTools(mcpServer, deps.browserController);
  registerMemoryTools(mcpServer, deps.memoryRepository);

  return mcpServer;
}

export function resolveServerEntryPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // From src/services/server.ts or dist/services/server.js -> ../index.js
  return path.resolve(currentDir, '../index.js');
}

export interface McpClientConfigOptions {
  bridgePort?: number;
  tokenFilePath?: string;
  dbPath?: string;
  requestTimeoutMs?: number;
}

export function buildNonDefaultMcpEnv(
  options: McpClientConfigOptions = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.bridgePort !== undefined && options.bridgePort !== DEFAULT_BRIDGE_PORT) {
    env.WEBBRIDGE_BRIDGE_PORT = String(options.bridgePort);
  }
  if (
    options.tokenFilePath !== undefined &&
    path.resolve(options.tokenFilePath) !== path.resolve(getDefaultTokenFilePath())
  ) {
    env.WEBBRIDGE_TOKEN_PATH = options.tokenFilePath;
  }
  if (
    options.dbPath !== undefined &&
    path.resolve(options.dbPath) !== path.resolve(getDefaultDbPath())
  ) {
    env.WEBBRIDGE_DB_PATH = options.dbPath;
  }
  if (
    options.requestTimeoutMs !== undefined &&
    options.requestTimeoutMs !== DEFAULT_REQUEST_TIMEOUT_MS
  ) {
    env.WEBBRIDGE_REQUEST_TIMEOUT_MS = String(options.requestTimeoutMs);
  }
  return env;
}

export function formatMcpClientConfigSnippet(
  serverEntryPath: string,
  options: McpClientConfigOptions | number = {},
): string {
  const normalizedPath = serverEntryPath.replace(/\\/g, '/');
  const resolvedOptions: McpClientConfigOptions =
    typeof options === 'number' ? { bridgePort: options } : options;
  const env = buildNonDefaultMcpEnv(resolvedOptions);

  return JSON.stringify(
    {
      mcpServers: {
        webbridge: {
          command: 'node',
          args: [normalizedPath],
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
      },
    },
    null,
    2,
  );
}

async function startStdioProxy(ipcPath: string, logger: Logger): Promise<WebBridgeRuntime> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const sock = net.connect(ipcPath);
    sock.once('connect', () => resolve(sock));
    sock.once('error', (err) => reject(err));
  });

  logger.info('Connected as stdio proxy to running WebBridge Companion Daemon', { ipcPath });

  let stopped = false;

  const cleanupListeners = () => {
    process.stdin.off('data', onStdinData);
    process.stdin.off('end', onStdinEnd);
    socket.off('data', onSocketData);
    socket.off('close', onSocketClose);
    socket.off('error', onSocketError);
  };

  const onStdinData = (chunk: Buffer) => {
    if (!socket.destroyed) {
      socket.write(chunk);
    }
  };
  const onStdinEnd = () => {
    if (!socket.destroyed) {
      socket.end();
    }
  };
  const onSocketData = (chunk: Buffer) => {
    process.stdout.write(chunk);
  };
  const onSocketError = (err: Error) => {
    logger.warn('Stdio proxy IPC socket error', { message: err.message });
  };
  const onSocketClose = () => {
    if (stopped) return;
    stopped = true;
    cleanupListeners();
    // Flush any queued stdout chunks before exiting.
    process.stdout.write('', () => {
      process.exit(0);
    });
  };

  process.stdin.on('data', onStdinData);
  process.stdin.on('end', onStdinEnd);
  socket.on('data', onSocketData);
  socket.on('error', onSocketError);
  socket.on('close', onSocketClose);

  return {
    mode: 'proxy',
    async stop() {
      if (stopped) return;
      stopped = true;
      cleanupListeners();
      if (!socket.destroyed) {
        socket.end();
      }
      logger.info('WebBridge stdio proxy stopped');
    },
  };
}

export async function startWebBridgeServer(
  config: ServerConfig,
  logger: Logger,
  options: StartWebBridgeServerOptions = {},
): Promise<WebBridgeRuntime> {
  const enableIpc = options.enableIpc !== false;
  const daemonOnly = options.daemonOnly === true;

  // If running in stdio mode and a Companion Daemon is already listening on ipcPath,
  // attach as a thin stdio-to-IPC proxy so SQLite and 127.0.0.1:port remain single-owner.
  if (!daemonOnly && enableIpc && (await probeLocalIpc(config.ipcPath))) {
    return startStdioProxy(config.ipcPath, logger);
  }

  const dbHandle = initializeDatabase(config.dbPath);
  const memoryRepository = new SqliteMemoryRepository(dbHandle.db);

  const nonDefaultEnv = buildNonDefaultMcpEnv({
    bridgePort: config.bridgePort,
    tokenFilePath: config.tokenFilePath,
    dbPath: config.dbPath,
    requestTimeoutMs: config.requestTimeoutMs,
  });

  const bridgeTransport = new LocalhostWebSocketTransport({
    host: config.bridgeHost,
    port: config.bridgePort,
    authToken: config.bridgeAuthToken,
    logger,
    serverInfo: {
      serverEntryPath: resolveServerEntryPath(),
      tokenFilePath: config.tokenFilePath,
      dbPath: config.dbPath,
      requestTimeoutMs: config.requestTimeoutMs,
      ...(Object.keys(nonDefaultEnv).length > 0 ? { env: nonDefaultEnv } : {}),
    },
  });

  bridgeTransport.setClientRequestHandler(async (action, payload) => {
    switch (action) {
      case 'memory_overview':
        return memoryRepository.getMemoryOverview();
      case 'memory_save_feedback': {
        const parsed = SaveUserFeedbackInputSchema.safeParse(payload);
        if (!parsed.success) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Invalid feedback payload');
        }
        return memoryRepository.saveUserFeedback(parsed.data);
      }
      case 'memory_update': {
        const parsed = UpdateMemoryInputSchema.safeParse(payload);
        if (!parsed.success) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Invalid memory update payload');
        }
        return { memory: await memoryRepository.updateMemory(parsed.data) };
      }
      case 'memory_delete': {
        const id = typeof payload.id === 'string' ? payload.id : '';
        if (!id) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Memory id is required');
        }
        await memoryRepository.deleteMemory(id);
        return { deleted: true, id };
      }
      case 'example_update': {
        const parsed = UpdateStyleExampleInputSchema.safeParse(payload);
        if (!parsed.success) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Invalid style example update payload');
        }
        return { example: await memoryRepository.updateStyleExample(parsed.data) };
      }
      case 'example_delete': {
        const id = typeof payload.id === 'string' ? payload.id : '';
        if (!id) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Example id is required');
        }
        await memoryRepository.deleteStyleExample(id);
        return { deleted: true, id };
      }
      case 'profile_upsert': {
        const parsed = UpsertUserProfileInputSchema.safeParse(payload);
        if (!parsed.success) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Invalid profile payload');
        }
        return { profile: await memoryRepository.upsertUserProfile(parsed.data) };
      }
      case 'profile_delete': {
        await memoryRepository.deleteUserProfile();
        return { deleted: true };
      }
    }
  });

  let ipcServer: LocalIpcServer | null = null;
  let stdioMcpServer: McpServer | null = null;

  try {
    await bridgeTransport.start();

    const browserController = new TransportBrowserController(
      bridgeTransport,
      config.requestTimeoutMs,
    );

    if (enableIpc) {
      ipcServer = new LocalIpcServer({
        ipcPath: config.ipcPath,
        maxFrameBytes: config.ipcMaxFrameBytes,
        createSessionServer: () =>
          createWebBridgeMcpServer({
            browserController,
            memoryRepository,
          }),
        logger,
      });
      await ipcServer.start();
    }

    if (!daemonOnly) {
      stdioMcpServer = createWebBridgeMcpServer({
        browserController,
        memoryRepository,
      });

      const stdioTransport = new StdioServerTransport();
      await stdioMcpServer.connect(stdioTransport);
      logger.info('WebBridge MCP server connected via stdio');
    } else {
      logger.info('WebBridge Companion Daemon running', { ipcPath: config.ipcPath });
    }
  } catch (err) {
    if (stdioMcpServer) {
      await stdioMcpServer.close().catch(() => {});
    }
    if (ipcServer) {
      await ipcServer.stop().catch(() => {});
    }
    await bridgeTransport.stop().catch(() => {});
    dbHandle.close();
    throw err;
  }

  return {
    mode: daemonOnly ? 'daemon' : 'standalone',
    async stop() {
      if (stdioMcpServer) {
        await stdioMcpServer.close();
      }
      if (ipcServer) {
        await ipcServer.stop();
      }
      await bridgeTransport.stop();
      dbHandle.close();
      logger.info('WebBridge MCP server stopped');
    },
  };
}
