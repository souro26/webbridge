import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ServerConfig {
  bridgeHost: string;
  bridgePort: number;
  bridgeAuthToken: string;
  tokenFilePath: string;
  dbPath: string;
  requestTimeoutMs: number;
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
  const baseDir = path.join(os.homedir(), '.webbridge');
  const defaultDbPath = path.join(baseDir, 'webbridge.sqlite');
  const tokenFilePath = process.env.WEBBRIDGE_TOKEN_PATH ?? path.join(baseDir, 'bridge-token');
  const port = Number(process.env.WEBBRIDGE_BRIDGE_PORT ?? '37412');

  return {
    // Always bind to loopback interface only.
    bridgeHost: '127.0.0.1',
    bridgePort: Number.isFinite(port) && port > 0 ? port : 37412,
    bridgeAuthToken: resolveOrCreateBridgeToken(tokenFilePath),
    tokenFilePath,
    dbPath: process.env.WEBBRIDGE_DB_PATH ?? defaultDbPath,
    requestTimeoutMs: Number(process.env.WEBBRIDGE_REQUEST_TIMEOUT_MS ?? '15000'),
  };
}
