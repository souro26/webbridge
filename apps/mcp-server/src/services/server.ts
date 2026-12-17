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
  SaveContextSnapshotInputSchema,
  SaveUserFeedbackInputSchema,
  SearchContextInputSchema,
  UpdateMemoryInputSchema,
  UpdateStyleExampleInputSchema,
  UpsertUserProfileInputSchema,
  WebBridgeError,
} from '@webbridge/shared';
import WebSocket from 'ws';
import {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_REQUEST_TIMEOUT_MS,
  getDefaultDbPath,
  getDefaultTokenFilePath,
  type ServerConfig,
  toTunnelWsUrl,
} from '../config.js';
import type { Logger } from '../logger.js';
import { registerBrowserTools, registerMemoryTools } from '../tools/index.js';
import {
  DevFileDeviceCredentialStore,
  type DeviceCredentialStore,
  type DeviceCredentials,
  LocalhostWebSocketTransport,
  LocalIpcServer,
  probeLocalIpc,
  RemoteTunnelClient,
  type TunnelSocketLike,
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
  tunnelClient?: RemoteTunnelClient;
  stop(): Promise<void>;
}

export interface StartWebBridgeServerOptions {
  daemonOnly?: boolean;
  enableIpc?: boolean;
  gatewayUrl?: string;
  deviceCredentialStore?: DeviceCredentialStore;
  createTunnelSocket?: (url: string) => TunnelSocketLike;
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

const REINIT_REQUEST_ID = '__webbridge_proxy_reinit__';

export interface StdioProxyStreams {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  onExit?: (code: number) => void;
}

export async function startStdioProxy(
  ipcPath: string,
  logger: Logger,
  streams: StdioProxyStreams = {},
): Promise<WebBridgeRuntime> {
  const stdin = streams.stdin ?? process.stdin;
  const stdout = streams.stdout ?? process.stdout;
  const onExit = streams.onExit ?? ((code: number) => process.exit(code));

  const connectOnce = (): Promise<net.Socket> =>
    new Promise<net.Socket>((resolve, reject) => {
      const sock = net.connect(ipcPath);
      sock.once('connect', () => resolve(sock));
      sock.once('error', (err) => reject(err));
    });

  let activeSocket: net.Socket | null = await connectOnce();
  logger.info('Connected as stdio proxy to running WebBridge Companion Daemon', { ipcPath });

  let stopped = false;
  let stdinEnded = false;
  let readyForClientTraffic = true;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;

  let stdinBuffer = '';
  let socketBuffer = '';
  let cachedInitializeParams: unknown = null;
  let hasCachedInitialize = false;
  let clientInitialized = false;
  let awaitingReinit = false;

  const inFlightIds = new Set<string | number>();

  const failInFlightRequests = () => {
    if (inFlightIds.size === 0) return;
    for (const id of inFlightIds) {
      const errResp = JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: 'WebBridge Companion Daemon disconnected; reconnecting',
        },
      });
      stdout.write(`${errResp}\n`);
    }
    inFlightIds.clear();
  };

  const scheduleReconnect = () => {
    if (stopped || stdinEnded || reconnectTimer) return;
    const delayMs = Math.min(1000, 100 * 2 ** Math.min(reconnectAttempt, 4));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void attemptReconnect();
    }, delayMs);
  };

  const attachSocket = (sock: net.Socket, isReconnect: boolean) => {
    activeSocket = sock;
    socketBuffer = '';
    reconnectAttempt = 0;

    if (isReconnect && hasCachedInitialize) {
      readyForClientTraffic = false;
      awaitingReinit = true;
    } else {
      readyForClientTraffic = true;
      awaitingReinit = false;
    }

    const onSocketData = (chunk: Buffer) => {
      socketBuffer += chunk.toString('utf8');
      let newlineIdx = socketBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = socketBuffer.slice(0, newlineIdx).replace(/\r$/, '');
        socketBuffer = socketBuffer.slice(newlineIdx + 1);

        if (rawLine.length > 0) {
          let parsed: { id?: string | number; method?: string } | null = null;
          try {
            parsed = JSON.parse(rawLine) as { id?: string | number; method?: string };
          } catch {
            parsed = null;
          }

          if (awaitingReinit && parsed && parsed.id === REINIT_REQUEST_ID) {
            awaitingReinit = false;
            if (clientInitialized && !sock.destroyed) {
              sock.write(
                `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
              );
            }
            readyForClientTraffic = true;
          } else {
            if (parsed && parsed.id !== undefined && parsed.method === undefined) {
              inFlightIds.delete(parsed.id);
            }
            stdout.write(`${rawLine}\n`);
          }
        }
        newlineIdx = socketBuffer.indexOf('\n');
      }
    };

    const onSocketError = (err: Error) => {
      logger.warn('Stdio proxy IPC socket error', { message: err.message });
    };

    const onSocketClose = () => {
      sock.off('data', onSocketData);
      sock.off('error', onSocketError);
      sock.off('close', onSocketClose);
      if (activeSocket === sock) {
        activeSocket = null;
      }
      readyForClientTraffic = false;
      awaitingReinit = false;
      failInFlightRequests();

      if (stopped || stdinEnded) {
        return;
      }
      logger.warn('Companion Daemon IPC disconnected; keeping stdio proxy alive and reconnecting');
      scheduleReconnect();
    };

    sock.on('data', onSocketData);
    sock.on('error', onSocketError);
    sock.on('close', onSocketClose);

    if (awaitingReinit && !sock.destroyed) {
      sock.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: REINIT_REQUEST_ID,
          method: 'initialize',
          params: cachedInitializeParams ?? {},
        })}\n`,
      );
    }
  };

  const attemptReconnect = async () => {
    if (stopped || stdinEnded) return;
    try {
      const sock = await connectOnce();
      if (stopped || stdinEnded) {
        sock.destroy();
        return;
      }
      logger.info('Stdio proxy reconnected to Companion Daemon', { ipcPath });
      attachSocket(sock, true);
    } catch {
      scheduleReconnect();
    }
  };

  const handleStdinLine = (line: string) => {
    let parsed: { id?: string | number; method?: string; params?: unknown } | null = null;
    try {
      parsed = JSON.parse(line) as { id?: string | number; method?: string; params?: unknown };
    } catch {
      parsed = null;
    }

    if (parsed?.method === 'initialize') {
      hasCachedInitialize = true;
      cachedInitializeParams = parsed.params ?? {};
    } else if (parsed?.method === 'notifications/initialized') {
      clientInitialized = true;
    }

    const isRequest = parsed !== null && parsed.id !== undefined && parsed.method !== undefined;

    // Strict fail-fast: never queue client requests while disconnected or reinitializing.
    if (!activeSocket || activeSocket.destroyed || !readyForClientTraffic) {
      if (isRequest && parsed?.id !== undefined) {
        const errResp = JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: {
            code: -32000,
            message: awaitingReinit
              ? 'WebBridge Companion Daemon reinitializing; please retry'
              : 'WebBridge Companion Daemon disconnected; reconnecting',
          },
        });
        stdout.write(`${errResp}\n`);
      }
      // Notifications arriving while disconnected/reinitializing are dropped without emitting a response.
      return;
    }

    if (isRequest && parsed?.id !== undefined) {
      inFlightIds.add(parsed.id);
    }
    activeSocket.write(`${line}\n`);
  };

  const onStdinData = (chunk: Buffer | string) => {
    stdinBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIdx = stdinBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = stdinBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      stdinBuffer = stdinBuffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        handleStdinLine(line);
      }
      newlineIdx = stdinBuffer.indexOf('\n');
    }
  };

  const cleanupStdin = () => {
    stdin.off('data', onStdinData);
    stdin.off('end', onStdinEnd);
  };

  const onStdinEnd = () => {
    stdinEnded = true;
    stopped = true;
    cleanupStdin();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    inFlightIds.clear();
    if (activeSocket && !activeSocket.destroyed) {
      activeSocket.end();
    }
    stdout.write('', () => {
      onExit(0);
    });
  };

  attachSocket(activeSocket, false);
  stdin.on('data', onStdinData);
  stdin.on('end', onStdinEnd);

  return {
    mode: 'proxy',
    async stop() {
      if (stopped) return;
      stopped = true;
      cleanupStdin();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      inFlightIds.clear();
      if (activeSocket && !activeSocket.destroyed) {
        activeSocket.end();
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
  const rawGatewayUrl = options.gatewayUrl ?? config.gatewayUrl;
  const tunnelWsUrl = rawGatewayUrl ? toTunnelWsUrl(rawGatewayUrl) : null;

  let deviceCredentials: DeviceCredentials | null = null;
  if (tunnelWsUrl) {
    const credStore =
      options.deviceCredentialStore ?? new DevFileDeviceCredentialStore(config.deviceCredentialPath);
    deviceCredentials = await credStore.load();
    if (!deviceCredentials) {
      throw new WebBridgeError(
        'AUTH_FAILED',
        `No paired device credentials found at ${config.deviceCredentialPath}. Run with --pair --gateway <url> first.`,
      );
    }
  }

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
      case 'context_list': {
        const parsed = SearchContextInputSchema.safeParse(payload);
        const snapshots = await memoryRepository.searchContextSnapshots(
          parsed.success ? parsed.data : {},
        );
        return { snapshots };
      }
      case 'context_save': {
        const parsed = SaveContextSnapshotInputSchema.safeParse(payload);
        if (!parsed.success) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Invalid context snapshot payload');
        }
        const snapshot = await memoryRepository.saveContextSnapshot(parsed.data);
        return { snapshot };
      }
      case 'context_import': {
        const items = Array.isArray(payload.items) ? payload.items : [];
        const valid = items
          .map((raw) => SaveContextSnapshotInputSchema.safeParse(raw))
          .filter((r): r is { success: true; data: ReturnType<typeof SaveContextSnapshotInputSchema.parse> } => r.success)
          .map((r) => r.data);
        return memoryRepository.importContextSnapshots(valid);
      }
      case 'context_delete': {
        const id = typeof payload.id === 'string' ? payload.id : '';
        if (!id) {
          throw new WebBridgeError('VALIDATION_ERROR', 'Context snapshot id is required');
        }
        await memoryRepository.deleteContextSnapshot(id);
        return { deleted: true, id };
      }
    }
  });

  let ipcServer: LocalIpcServer | null = null;
  let stdioMcpServer: McpServer | null = null;
  let tunnelClient: RemoteTunnelClient | null = null;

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

    if (tunnelWsUrl && deviceCredentials) {
      tunnelClient = new RemoteTunnelClient({
        gatewayUrl: tunnelWsUrl,
        credentials: deviceCredentials,
        clientVersion: config.clientVersion,
        createSocket:
          options.createTunnelSocket ??
          ((url) => new WebSocket(url) as unknown as TunnelSocketLike),
        createSessionServer: () =>
          createWebBridgeMcpServer({
            browserController,
            memoryRepository,
          }),
        logger,
      });
      tunnelClient.start();
      logger.info('WebBridge remote tunnel client started', {
        gatewayUrl: tunnelWsUrl,
        deviceId: deviceCredentials.deviceId,
        userId: deviceCredentials.userId,
      });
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
    if (tunnelClient) {
      await tunnelClient.stop().catch(() => {});
    }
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
    ...(tunnelClient ? { tunnelClient } : {}),
    async stop() {
      if (tunnelClient) {
        await tunnelClient.stop();
      }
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
