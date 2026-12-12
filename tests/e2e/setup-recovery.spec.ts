import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, expect, test } from '@playwright/test';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to get free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startMcpServer(port: number, token: string, dbPath: string) {
  const serverEntry = path.resolve(process.cwd(), 'apps/mcp-server/dist/index.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...process.env,
      WEBBRIDGE_DB_PATH: dbPath,
      WEBBRIDGE_BRIDGE_PORT: String(port),
      WEBBRIDGE_BRIDGE_TOKEN: token,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'webbridge-recovery-e2e', version: '0.1.0' });
  await client.connect(transport);
  return client;
}

test('first-run setup, auth failure recovery, server restart reconnection, and extension reload', async () => {
  test.setTimeout(60_000);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-e2e-recovery-'));
  const userDataDir = path.join(tempDir, 'chrome-profile');
  const dbPath = path.join(tempDir, 'recovery.sqlite');
  const extensionPath = path.resolve(process.cwd(), 'apps/extension/dist');
  const bridgePort = await getFreePort();
  const bridgeToken = randomBytes(32).toString('hex');

  let context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      '--headless=new',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  let mcpClient: Client | null = null;

  try {
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker');
    }
    const extensionId = new URL(serviceWorker.url()).host;

    // 1. First-run state: both popup and sidepanel show "Not configured"
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(popupPage.getByText('Not configured')).toBeVisible();
    await expect(popupPage.getByTestId('mcp-config-snippet')).toContainText('"mcpServers"');

    const sidepanelPage = await context.newPage();
    await sidepanelPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await expect(sidepanelPage.getByText('Not configured')).toBeVisible();

    // 2. Server unavailable: save token when no server is listening
    await popupPage.locator('input[type="number"]').fill(String(bridgePort));
    await popupPage.locator('input[type="password"]').fill('wrong-token-1234567890');
    await popupPage.getByRole('button', { name: 'Save & Connect' }).click();
    await expect(popupPage.getByText('Server unavailable')).toBeVisible({ timeout: 5000 });
    await expect(sidepanelPage.getByText('Server unavailable')).toBeVisible({ timeout: 5000 });

    // 3. Start MCP server -> wrong token triggers "Authentication failed"
    mcpClient = await startMcpServer(bridgePort, bridgeToken, dbPath);
    await popupPage.getByRole('button', { name: 'Reconnect' }).click();
    await expect(popupPage.getByText('Authentication failed')).toBeVisible({ timeout: 5000 });
    await expect(sidepanelPage.getByText('Authentication failed')).toBeVisible({ timeout: 5000 });

    // 4. Recover with valid token -> both popup & sidepanel show "Connected" + actual server path & custom env
    await popupPage.locator('input[type="password"]').fill(bridgeToken);
    await popupPage.getByRole('button', { name: 'Save & Connect' }).click();
    await expect(popupPage.getByText('Connected', { exact: true })).toBeVisible({ timeout: 5000 });
    await expect(sidepanelPage.getByText('Connected', { exact: true })).toBeVisible({
      timeout: 5000,
    });
    await expect(popupPage.getByTestId('mcp-config-snippet')).toContainText('apps/mcp-server/dist/index.js');
    await expect(popupPage.getByTestId('mcp-config-snippet')).toContainText('WEBBRIDGE_DB_PATH');
    await expect(popupPage.getByTestId('mcp-config-snippet')).not.toContainText(bridgeToken);

    const tabs1 = await mcpClient.callTool({ name: 'browser_get_tabs', arguments: {} });
    expect(tabs1.isError).toBeFalsy();

    // 5. Server restart -> extension detects disconnect & reconnects to new server instance
    await mcpClient.close();
    mcpClient = null;
    await expect(popupPage.getByText(/Reconnecting|Server unavailable/)).toBeVisible({
      timeout: 5000,
    });

    mcpClient = await startMcpServer(bridgePort, bridgeToken, dbPath);
    let reconnected = false;
    for (let i = 0; i < 30; i += 1) {
      const res = await mcpClient.callTool({ name: 'browser_get_tabs', arguments: {} });
      if (!res.isError) {
        reconnected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(reconnected).toBe(true);

    // 6. Extension reload preserves chrome.storage.local token and reconnects automatically
    await popupPage.close();
    await sidepanelPage.close();
    await serviceWorker.evaluate(() => {
      setTimeout(() => chrome.runtime.reload(), 50);
    });

    let reloadedConnected = false;
    for (let i = 0; i < 30; i += 1) {
      const res = await mcpClient.callTool({ name: 'browser_get_tabs', arguments: {} });
      if (!res.isError) {
        reloadedConnected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(reloadedConnected).toBe(true);
  } finally {
    if (mcpClient) await mcpClient.close();
    await context.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
