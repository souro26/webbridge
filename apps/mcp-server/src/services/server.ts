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
import type { ServerConfig } from '../config.js';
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

export function formatMcpClientConfigSnippet(serverEntryPath: string, bridgePort: number): string {
  const normalizedPath = serverEntryPath.replace(/\\/g, '/');
  return JSON.stringify(
    {
      mcpServers: {
        webbridge: {
          command: 'node',
          args: [normalizedPath],
          ...(bridgePort !== 37412 ? { env: { WEBBRIDGE_BRIDGE_PORT: String(bridgePort) } } : {}),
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

  const bridgeTransport = new LocalhostWebSocketTransport({
    host: config.bridgeHost,
    port: config.bridgePort,
    authToken: config.bridgeAuthToken,
    logger,
    serverInfo: {
      serverEntryPath: resolveServerEntryPath(),
      tokenFilePath: config.tokenFilePath,
      dbPath: config.dbPath,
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
