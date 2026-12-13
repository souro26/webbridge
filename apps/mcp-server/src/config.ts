import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WebBridgeError } from '@webbridge/shared';

export const DEFAULT_BRIDGE_PORT = 37412;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_IPC_MAX_FRAME_BYTES = 10 * 1024 * 1024;

export function getDefaultBaseDir(): string {
  return path.join(os.homedir(), '.webbridge');
}

export function getDefaultDbPath(): string {
  return path.join(getDefaultBaseDir(), 'webbridge.sqlite');
}

export function getDefaultTokenFilePath(): string {
  return path.join(getDefaultBaseDir(), 'bridge-token');
}

export function getDefaultDeviceCredentialFilePath(): string {
  return path.join(getDefaultBaseDir(), 'device-credentials.json');
}

export function toTunnelWsUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WebBridgeError('VALIDATION_ERROR', `Invalid gateway URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new WebBridgeError(
      'VALIDATION_ERROR',
      `Gateway URL must use http, https, ws, or wss scheme: ${rawUrl}`,
    );
  }
  if (parsed.pathname === '' || parsed.pathname === '/') {
    parsed.pathname = '/tunnel';
  }
  return parsed.toString();
}

export function toGatewayHttpBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WebBridgeError('VALIDATION_ERROR', `Invalid gateway URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'ws:') {
    parsed.protocol = 'http:';
  } else if (parsed.protocol === 'wss:') {
    parsed.protocol = 'https:';
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebBridgeError(
      'VALIDATION_ERROR',
      `Gateway URL must use http, https, ws, or wss scheme: ${rawUrl}`,
    );
  }
  parsed.pathname = parsed.pathname.replace(/\/tunnel\/?$/, '');
  return parsed.toString().replace(/\/+$/, '');
}

export function getDefaultIpcPath(port = DEFAULT_BRIDGE_PORT): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\webbridge-mcp-${port}`;
  }
  return path.join(getDefaultBaseDir(), 'run', `companion-${port}.sock`);
}

export interface ServerConfig {
  bridgeHost: string;
  bridgePort: number;
  bridgeAuthToken: string;
  tokenFilePath: string;
  dbPath: string;
  ipcPath: string;
  ipcMaxFrameBytes: number;
  requestTimeoutMs: number;
  gatewayUrl?: string;
  deviceCredentialPath: string;
  clientVersion: string;
}

function resolveOrCreateBridgeToken(tokenFilePath: string): string {
  const envToken = process.env.WEBBRIDGE_BRIDGE_TOKEN?.trim();
  if (envToken) {
    return envToken;
  }

  if (fs.existsSync(tokenFilePath)) {
    const existing = fs.readFileSync(tokenFilePath, 'utf8').trim();
    if (existing.length >= 16) {
      return existing;
    }
  }

  fs.mkdirSync(path.dirname(tokenFilePath), { recursive: true });
  const generated = randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFilePath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

export function loadConfig(): ServerConfig {
  const tokenFilePath = process.env.WEBBRIDGE_TOKEN_PATH ?? getDefaultTokenFilePath();
  const port = Number(process.env.WEBBRIDGE_BRIDGE_PORT ?? String(DEFAULT_BRIDGE_PORT));
  const timeout = Number(
    process.env.WEBBRIDGE_REQUEST_TIMEOUT_MS ?? String(DEFAULT_REQUEST_TIMEOUT_MS),
  );

  const resolvedPort = Number.isFinite(port) && port > 0 ? port : DEFAULT_BRIDGE_PORT;
  const maxFrameBytes = Number(
    process.env.WEBBRIDGE_IPC_MAX_FRAME_BYTES ?? String(DEFAULT_IPC_MAX_FRAME_BYTES),
  );

  return {
    // Always bind to loopback interface only.
    bridgeHost: '127.0.0.1',
    bridgePort: resolvedPort,
    bridgeAuthToken: resolveOrCreateBridgeToken(tokenFilePath),
    tokenFilePath,
    dbPath: process.env.WEBBRIDGE_DB_PATH ?? getDefaultDbPath(),
    ipcPath: process.env.WEBBRIDGE_IPC_PATH ?? getDefaultIpcPath(resolvedPort),
    ipcMaxFrameBytes:
      Number.isFinite(maxFrameBytes) && maxFrameBytes > 0
        ? Math.floor(maxFrameBytes)
        : DEFAULT_IPC_MAX_FRAME_BYTES,
    requestTimeoutMs:
      Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_REQUEST_TIMEOUT_MS,
    ...(process.env.WEBBRIDGE_GATEWAY_URL?.trim()
      ? { gatewayUrl: process.env.WEBBRIDGE_GATEWAY_URL.trim() }
      : {}),
    deviceCredentialPath:
      process.env.WEBBRIDGE_DEVICE_CREDENTIALS_PATH?.trim() || getDefaultDeviceCredentialFilePath(),
    clientVersion: '0.2.0',
  };
}
