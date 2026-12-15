import { loadGatewayConfig } from './config.js';
import { createGatewayLogger } from './logger.js';
import { createGatewayServer } from './server.js';

export * from './config.js';
export * from './logger.js';
export * from './server.js';
export * from './auth/csrf.js';
export * from './auth/identityProvider.js';
export * from './auth/oidcIdentityProvider.js';
export * from './auth/oauthService.js';
export * from './middleware/rateLimiter.js';
export * from './mcp/sessionRouter.js';
export * from './pairing/pairingService.js';
export * from './store/controlPlaneStore.js';
export * from './tunnel/connectionRegistry.js';
export * from './tunnel/tunnelManager.js';

async function main(): Promise<void> {
  const logger = createGatewayLogger('gateway-main');
  const config = loadGatewayConfig();
  const gateway = createGatewayServer({ config, logger });

  const shutdown = async (exitCode = 0) => {
    logger.info('Shutting down WebBridge Remote MCP Gateway');
    await gateway.stop().catch(() => {});
    process.exitCode = exitCode;
  };

  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));

  try {
    const info = await gateway.start();
    logger.info('WebBridge Remote MCP Gateway listening', {
      url: info.url,
      publicBaseUrl: config.publicBaseUrl,
      instanceId: config.instanceId,
      allowLocalDevAuth: config.allowLocalDevAuth,
    });
  } catch (err) {
    await gateway.stop().catch(() => {});
    throw err;
  }
}

const isEntryPoint =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '');

if (isEntryPoint && !process.env.VITEST) {
  void main().catch((err) => {
    process.stderr.write(
      `Gateway startup failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
