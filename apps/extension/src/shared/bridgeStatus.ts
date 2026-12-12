import type { BridgeConnectionState, BridgeStatus } from '@webbridge/shared';

export const CONNECTION_STATE_LABELS: Record<BridgeConnectionState, string> = {
  not_configured: 'Not configured',
  server_unavailable: 'Server unavailable',
  connecting: 'Connecting',
  authenticating: 'Authenticating',
  connected: 'Connected',
  authentication_failed: 'Authentication failed',
  reconnecting: 'Reconnecting',
};

export const CONNECTION_STATE_COLORS: Record<BridgeConnectionState, string> = {
  not_configured: '#666',
  server_unavailable: '#b45309',
  connecting: '#2563eb',
  authenticating: '#2563eb',
  connected: '#047857',
  authentication_failed: '#b91c1c',
  reconnecting: '#b45309',
};

export const DEFAULT_BRIDGE_STATUS: BridgeStatus = {
  state: 'not_configured',
  connected: false,
  authenticated: false,
  missingToken: true,
  port: 37412,
  reconnectAttempt: 0,
};

export function getConnectionGuidance(status: BridgeStatus): string {
  switch (status.state) {
    case 'not_configured':
      return 'Start your local MCP server, then paste the token from ~/.webbridge/bridge-token below.';
    case 'server_unavailable':
      return `Local MCP server is not reachable on 127.0.0.1:${status.port}. Start the MCP server (or launch your MCP client) and WebBridge will reconnect automatically.`;
    case 'connecting':
      return `Connecting to local MCP server on 127.0.0.1:${status.port}...`;
    case 'authenticating':
      return 'Connected to socket; verifying local bridge token...';
    case 'connected':
      return `Authenticated with local MCP server on 127.0.0.1:${status.port}.`;
    case 'authentication_failed':
      return 'Token rejected by the local MCP server. Verify the token in ~/.webbridge/bridge-token and click Save & Connect.';
    case 'reconnecting': {
      const retrySec =
        status.nextRetryInMs !== undefined ? ` (retrying in ${Math.ceil(status.nextRetryInMs / 1000)}s)` : '';
      return `Lost connection to local MCP server on 127.0.0.1:${status.port}${retrySec}.`;
    }
  }
}

export function buildMcpClientConfigSnippet(
  serverEntryPath: string,
  port: number,
  serverEnv?: Record<string, string>,
): string {
  const normalized = serverEntryPath.trim().replace(/\\/g, '/');
  const env: Record<string, string> = { ...(serverEnv ?? {}) };
  if (port !== 37412 && !env.WEBBRIDGE_BRIDGE_PORT) {
    env.WEBBRIDGE_BRIDGE_PORT = String(port);
  }
  return JSON.stringify(
    {
      mcpServers: {
        webbridge: {
          command: 'node',
          args: [normalized || 'C:/path/to/webbridge/apps/mcp-server/dist/index.js'],
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
      },
    },
    null,
    2,
  );
}
