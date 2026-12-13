import { WebBridgeError } from '@webbridge/shared';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import {
  formatMcpClientConfigSnippet,
  resolveServerEntryPath,
  startWebBridgeServer,
} from './services/index.js';

const config = loadConfig();

if (process.argv.includes('--setup')) {
  const entryPath = resolveServerEntryPath();
  process.stdout.write(
    [
      'WebBridge Local MCP Setup',
      '=========================',
      `Server entry : ${entryPath}`,
      `Bridge port  : 127.0.0.1:${config.bridgePort}`,
      `Token file   : ${config.tokenFilePath}`,
      `SQLite DB    : ${config.dbPath}`,
      '',
      '1. Load the built extension (apps/extension/dist) in chrome://extensions.',
      '2. Copy the token from the token file above and paste it into the WebBridge popup.',
      '3. Add this snippet to your MCP client config (e.g. Claude Desktop / Cursor):',
      '',
      formatMcpClientConfigSnippet(entryPath, {
        bridgePort: config.bridgePort,
        tokenFilePath: config.tokenFilePath,
        dbPath: config.dbPath,
        requestTimeoutMs: config.requestTimeoutMs,
      }),
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const logger = createLogger('mcp-server');
const daemonOnly = process.argv.includes('--daemon') || process.argv.includes('--companion');

let runtime: Awaited<ReturnType<typeof startWebBridgeServer>>;
try {
  runtime = await startWebBridgeServer(config, logger, { daemonOnly });
} catch (err) {
  const structured =
    err instanceof WebBridgeError
      ? err.toJSON()
      : { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) };
  logger.error('Failed to start WebBridge MCP server', { error: structured });
  process.exit(1);
}

const shutdown = async (signal: string) => {
  logger.info('Received shutdown signal', { signal });
  await runtime.stop();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
