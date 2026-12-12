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
import { LocalhostWebSocketTransport } from '../transport/index.js';

export interface WebBridgeMcpDeps {
  browserController: BrowserController;
  memoryRepository: MemoryRepository;
  serverInfo?: {
    name?: string;
    version?: string;
  };
}

export interface WebBridgeRuntime {
  stop(): Promise<void>;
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

export async function startWebBridgeServer(
  config: ServerConfig,
  logger: Logger,
): Promise<WebBridgeRuntime> {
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
    }
  });

  await bridgeTransport.start();

  const browserController = new TransportBrowserController(
    bridgeTransport,
    config.requestTimeoutMs,
  );

  const mcpServer = createWebBridgeMcpServer({
    browserController,
    memoryRepository,
  });

  const stdioTransport = new StdioServerTransport();
  await mcpServer.connect(stdioTransport);
  logger.info('WebBridge MCP server connected via stdio');

  return {
    async stop() {
      await mcpServer.close();
      await bridgeTransport.stop();
      dbHandle.close();
      logger.info('WebBridge MCP server stopped');
    },
  };
}
