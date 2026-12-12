import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { startWebBridgeServer } from './services/index.js';

const logger = createLogger('mcp-server');
const config = loadConfig();

const runtime = await startWebBridgeServer(config, logger);

const shutdown = async (signal: string) => {
  logger.info('Received shutdown signal', { signal });
  await runtime.stop();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
