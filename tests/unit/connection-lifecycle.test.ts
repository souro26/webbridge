import { describe, expect, it } from 'vitest';
import type { BridgeConnectionState, BridgeStatus } from '@webbridge/shared';
import {
  calculateBackoffMs,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
} from '../../apps/extension/src/background/connectionState.js';
import {
  buildMcpClientConfigSnippet,
  CONNECTION_STATE_LABELS,
  getConnectionGuidance,
} from '../../apps/extension/src/shared/bridgeStatus.js';
import { formatMcpClientConfigSnippet } from '../../apps/mcp-server/src/services/server.js';

describe('connection lifecycle helpers', () => {
  it('computes bounded exponential backoff with jitter', () => {
    // Attempt 0: base 2000ms, +/- 20% => [1600, 2400]
    expect(calculateBackoffMs(0, 0)).toBe(1600);
    expect(calculateBackoffMs(0, 0.5)).toBe(2000);
    expect(calculateBackoffMs(0, 1)).toBe(2400);

    // High attempt caps at RECONNECT_MAX_MS * 1.2
    const high = calculateBackoffMs(20, 1);
    expect(high).toBeLessThanOrEqual(RECONNECT_MAX_MS * 1.2);
    expect(calculateBackoffMs(20, 0)).toBeGreaterThanOrEqual(RECONNECT_MIN_MS);
  });

  it('provides labels and actionable guidance for all 7 connection states', () => {
    const states: BridgeConnectionState[] = [
      'not_configured',
      'server_unavailable',
      'connecting',
      'authenticating',
      'connected',
      'authentication_failed',
      'reconnecting',
    ];

    for (const state of states) {
      expect(CONNECTION_STATE_LABELS[state]).toBeTruthy();
      const status: BridgeStatus = {
        state,
        connected: state === 'connected' || state === 'authenticating',
        authenticated: state === 'connected',
        missingToken: state === 'not_configured',
        port: 37412,
        reconnectAttempt: state === 'reconnecting' ? 2 : 0,
        nextRetryInMs: state === 'reconnecting' ? 4000 : undefined,
      };
      expect(getConnectionGuidance(status).length).toBeGreaterThan(10);
    }
  });

  it('builds valid MCP client config snippets for default and custom ports', () => {
    const defaultSnippet = JSON.parse(
      buildMcpClientConfigSnippet('C:\\repo\\apps\\mcp-server\\dist\\index.js', 37412),
    ) as { mcpServers: { webbridge: { command: string; args: string[]; env?: Record<string, string> } } };

    expect(defaultSnippet.mcpServers.webbridge.command).toBe('node');
    expect(defaultSnippet.mcpServers.webbridge.args[0]).toBe(
      'C:/repo/apps/mcp-server/dist/index.js',
    );
    expect(defaultSnippet.mcpServers.webbridge.env).toBeUndefined();

    const customSnippet = JSON.parse(
      formatMcpClientConfigSnippet('/opt/webbridge/dist/index.js', {
        bridgePort: 40000,
        tokenFilePath: '/tmp/custom-token',
        dbPath: '/tmp/custom.sqlite',
        requestTimeoutMs: 25_000,
      }),
    ) as typeof defaultSnippet;
    expect(customSnippet.mcpServers.webbridge.env).toEqual({
      WEBBRIDGE_BRIDGE_PORT: '40000',
      WEBBRIDGE_TOKEN_PATH: '/tmp/custom-token',
      WEBBRIDGE_DB_PATH: '/tmp/custom.sqlite',
      WEBBRIDGE_REQUEST_TIMEOUT_MS: '25000',
    });
  });
});
