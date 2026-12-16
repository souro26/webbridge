#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { WebBridgeError } from '@webbridge/shared';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import {
  formatMcpClientConfigSnippet,
  pairDeviceWithGateway,
  resolveServerEntryPath,
  startWebBridgeServer,
} from './services/index.js';
import { DevFileDeviceCredentialStore } from './transport/index.js';

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const eqArg = process.argv.find((a) => a.startsWith(prefix));
  return eqArg ? eqArg.slice(prefix.length) : undefined;
}

const config = loadConfig();

if (process.argv.includes('--pair')) {
  const gatewayUrl = getArgValue('--gateway') ?? config.gatewayUrl ?? 'http://127.0.0.1:8787';
  const deviceName = getArgValue('--device-name');
  const deviceId = getArgValue('--device-id');
  const force = process.argv.includes('--force');
  const credentialStore = new DevFileDeviceCredentialStore(config.deviceCredentialPath);

  try {
    const identity = await pairDeviceWithGateway({
      gatewayUrl,
      credentialStore,
      ...(deviceName ? { deviceName } : {}),
      ...(deviceId ? { deviceId } : {}),
      force,
      onPrompt: (info) => {
        process.stdout.write(
          [
            '',
            'WebBridge Device Pairing',
            '========================',
            `Device ID       : ${info.deviceId}`,
            `Pairing Code    : ${info.pairingCode}`,
            `Approve in UI   : ${info.verificationUri}`,
            `Expires At      : ${info.expiresAt}`,
            '',
            'Waiting for browser approval...',
            '',
          ].join('\n'),
        );
      },
    });
    process.stdout.write(
      [
        'Device paired successfully!',
        `Device ID       : ${identity.deviceId}`,
        `User ID         : ${identity.userId}`,
        `Credentials     : ${config.deviceCredentialPath}`,
        '',
      ].join('\n'),
    );
    process.exit(0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Device pairing failed: ${message}\n`);
    process.exit(1);
  }
}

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

if (process.argv.includes('--doctor')) {
  const entryPath = resolveServerEntryPath();
  const extensionDist = path.resolve(path.dirname(entryPath), '../../extension/dist');
  const extensionBuilt = fs.existsSync(path.join(extensionDist, 'manifest.json'));
  const dbExists = fs.existsSync(config.dbPath);
  const credentialStore = new DevFileDeviceCredentialStore(config.deviceCredentialPath);
  let pairedLabel = 'No (run --pair)';
  try {
    const identity = await credentialStore.load();
    if (identity) {
      pairedLabel = `Yes (deviceId=${identity.deviceId}, userId=${identity.userId})`;
    }
  } catch (err) {
    pairedLabel = `Invalid (${err instanceof Error ? err.message : String(err)})`;
  }

  const gatewayUrl = getArgValue('--gateway') ?? config.gatewayUrl ?? 'http://127.0.0.1:8787';
  let gatewayLabel = `Unreachable (${gatewayUrl})`;
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, '')}/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        status?: string;
        connectedDevices?: number;
        activeSessions?: number;
        authAdapter?: string;
      };
      gatewayLabel = `OK (status=${data.status ?? 'ok'}, devices=${data.connectedDevices ?? 0}, sessions=${data.activeSessions ?? 0}, auth=${data.authAdapter ?? 'unknown'})`;
    } else {
      gatewayLabel = `HTTP ${res.status} (${gatewayUrl})`;
    }
  } catch {
    // Keep Unreachable label.
  }

  process.stdout.write(
    [
      'WebBridge Diagnostics (--doctor)',
      '================================',
      `Node.js        : ${process.version}`,
      `Extension Dist : ${extensionBuilt ? 'Built' : 'Missing'} (${extensionDist})`,
      `SQLite DB      : ${dbExists ? 'Present' : 'Will initialize on start'} (${config.dbPath})`,
      `Device Paired  : ${pairedLabel}`,
      `Gateway Health : ${gatewayLabel}`,
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const logger = createLogger('mcp-server');
const daemonOnly = process.argv.includes('--daemon') || process.argv.includes('--companion');
const cliGatewayUrl = getArgValue('--gateway');

let runtime: Awaited<ReturnType<typeof startWebBridgeServer>>;
try {
  runtime = await startWebBridgeServer(config, logger, {
    daemonOnly,
    ...(cliGatewayUrl ? { gatewayUrl: cliGatewayUrl } : {}),
  });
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
}

if (process.argv.includes('--doctor')) {
  const entryPath = resolveServerEntryPath();
  const extensionDist = path.resolve(path.dirname(entryPath), '../../extension/dist');
  const extensionBuilt = fs.existsSync(path.join(extensionDist, 'manifest.json'));
  const dbExists = fs.existsSync(config.dbPath);
  const credentialStore = new DevFileDeviceCredentialStore(config.deviceCredentialPath);
  let pairedLabel = 'No (run --pair)';
  try {
    const identity = await credentialStore.load();
    if (identity) {
      pairedLabel = `Yes (deviceId=${identity.deviceId}, userId=${identity.userId})`;
    }
  } catch (err) {
    pairedLabel = `Invalid (${err instanceof Error ? err.message : String(err)})`;
  }

  const gatewayUrl = getArgValue('--gateway') ?? config.gatewayUrl ?? 'http://127.0.0.1:8787';
  let gatewayLabel = `Unreachable (${gatewayUrl})`;
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, '')}/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        status?: string;
        connectedDevices?: number;
        activeSessions?: number;
        authAdapter?: string;
      };
      gatewayLabel = `OK (status=${data.status ?? 'ok'}, devices=${data.connectedDevices ?? 0}, sessions=${data.activeSessions ?? 0}, auth=${data.authAdapter ?? 'unknown'})`;
    } else {
      gatewayLabel = `HTTP ${res.status} (${gatewayUrl})`;
    }
  } catch {
    // Keep Unreachable label.
  }

  process.stdout.write(
    [
      'WebBridge Diagnostics (--doctor)',
      '================================',
      `Node.js        : ${process.version}`,
      `Extension Dist : ${extensionBuilt ? 'Built' : 'Missing'} (${extensionDist})`,
      `SQLite DB      : ${dbExists ? 'Present' : 'Will initialize on start'} (${config.dbPath})`,
      `Device Paired  : ${pairedLabel}`,
      `Gateway Health : ${gatewayLabel}`,
      '',
    ].join('\n'),
  );
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
