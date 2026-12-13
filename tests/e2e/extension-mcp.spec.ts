import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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

test('full Milestone 2 E2E: browser automation, DOM guards, screenshot, sidepanel approval, and MCP retrieval', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-e2e-'));
  const userDataDir = path.join(tempDir, 'chrome-profile');
  const dbPath = path.join(tempDir, 'e2e.sqlite');
  const extensionPath = path.resolve(process.cwd(), 'apps/extension/dist');
  const serverEntry = path.resolve(process.cwd(), 'apps/mcp-server/dist/index.js');
  const bridgePort = await getFreePort();
  const bridgeToken = randomBytes(32).toString('hex');

  // 1. Start a local HTTP target page with interactive elements
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
        <head><title>WebBridge E2E Target</title></head>
        <body>
          <h1>Interactive Test Page</h1>
          <label for="name-input">Full Name</label>
          <input id="name-input" type="text" />
          <label for="secret-input">Password</label>
          <input id="secret-input" type="password" />
          <button id="greet-btn" type="button" onclick="document.getElementById('status').textContent = 'Greeted: ' + document.getElementById('name-input').value">Greet</button>
          <button id="submit-btn" type="submit">Submit Order</button>
          <div id="status">Idle</div>
        </body>
      </html>`);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local HTTP server');
  }
  const targetUrl = `http://127.0.0.1:${address.port}/`;

  // 2. Start real MCP server over stdio with per-run token
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...process.env,
      WEBBRIDGE_DB_PATH: dbPath,
      WEBBRIDGE_BRIDGE_PORT: String(bridgePort),
      WEBBRIDGE_BRIDGE_TOKEN: bridgeToken,
    },
    stderr: 'pipe',
  });

  const mcpClient = new Client({ name: 'webbridge-e2e-client', version: '0.1.0' });
  await mcpClient.connect(transport);

  // 3. Launch Chromium with the built WebBridge extension loaded
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      '--headless=new',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  try {
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker');
    }
    const extensionId = new URL(serviceWorker.url()).host;

    // 4. Configure token via the real Extension Popup UI (fails closed before token is set)
    const beforeTokenRes = await mcpClient.callTool({ name: 'browser_get_tabs', arguments: {} });
    expect(beforeTokenRes.isError).toBe(true);

    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
    await popupPage.locator('input[type="number"]').fill(String(bridgePort));
    await popupPage.locator('input[type="password"]').fill(bridgeToken);
    await popupPage.getByRole('button', { name: 'Save & Connect' }).click();

    // Wait for extension to authenticate
    let connected = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await mcpClient.callTool({ name: 'browser_get_tabs', arguments: {} });
      if (!res.isError) {
        connected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(connected).toBe(true);

    // 5. Open a new tab and navigate to our local test page
    const newTabRes = await mcpClient.callTool({
      name: 'browser_new_tab',
      arguments: { url: targetUrl, active: true },
    });
    expect(newTabRes.isError).toBeFalsy();
    const newTabPayload = JSON.parse((newTabRes.content[0] as { text: string }).text) as {
      tab: { id: number; url: string };
    };
    const targetTabId = newTabPayload.tab.id;

    // 6. Read page content and semantic elements
    const pageRes = await mcpClient.callTool({
      name: 'browser_get_page',
      arguments: { tabId: targetTabId },
    });
    expect(pageRes.isError).toBeFalsy();
    const pagePayload = JSON.parse((pageRes.content[0] as { text: string }).text) as {
      title: string;
      text: string;
      elements: Array<{ elementId: string; tag: string; label?: string; text?: string }>;
    };
    expect(pagePayload.title).toBe('WebBridge E2E Target');
    expect(pagePayload.elements.length).toBeGreaterThanOrEqual(4);

    // 7. Type into Full Name input by semantic label
    const typeRes = await mcpClient.callTool({
      name: 'browser_type',
      arguments: { tabId: targetTabId, label: 'Full Name', text: 'Ada Lovelace' },
    });
    expect(typeRes.isError).toBeFalsy();

    // 8. Verify password field is blocked
    const pwRes = await mcpClient.callTool({
      name: 'browser_type',
      arguments: { tabId: targetTabId, label: 'Password', text: 'secret123' },
    });
    expect(pwRes.isError).toBe(true);
    expect(JSON.parse((pwRes.content[0] as { text: string }).text).code).toBe(
      'SENSITIVE_FIELD_BLOCKED',
    );

    // 9. Verify sensitive submit button requires confirmed: true
    const submitBlocked = await mcpClient.callTool({
      name: 'browser_click',
      arguments: { tabId: targetTabId, text: 'Submit Order' },
    });
    expect(submitBlocked.isError).toBe(true);
    expect(JSON.parse((submitBlocked.content[0] as { text: string }).text).code).toBe(
      'CONFIRMATION_REQUIRED',
    );

    // 10. Click non-sensitive Greet button by text and verify page text updated
    const clickRes = await mcpClient.callTool({
      name: 'browser_click',
      arguments: { tabId: targetTabId, text: 'Greet' },
    });
    expect(clickRes.isError).toBeFalsy();

    const updatedPageRes = await mcpClient.callTool({
      name: 'browser_get_page',
      arguments: { tabId: targetTabId },
    });
    const updatedPage = JSON.parse((updatedPageRes.content[0] as { text: string }).text) as {
      text: string;
    };
    expect(updatedPage.text).toContain('Greeted: Ada Lovelace');

    // 11. Take a screenshot (native MCP ImageContent)
    const shotRes = await mcpClient.callTool({
      name: 'browser_screenshot',
      arguments: { tabId: targetTabId, format: 'jpeg' },
    });
    expect(shotRes.isError, JSON.stringify(shotRes)).toBeFalsy();
    const imageBlock = shotRes.content.find((block) => block.type === 'image') as
      | { type: 'image'; data: string; mimeType: string }
      | undefined;
    expect(imageBlock).toBeDefined();
    expect(imageBlock!.mimeType).toBe('image/jpeg');
    expect(imageBlock!.data.length).toBeGreaterThan(100);
    expect(Buffer.from(imageBlock!.data, 'base64').byteLength).toBeGreaterThan(0);

    // 12. Save feedback via MCP -> deterministic extraction -> approve in Sidepanel UI -> retrieve via MCP
    const fbRes = await mcpClient.callTool({
      name: 'save_user_feedback',
      arguments: {
        taskCategory: 'cover_letter',
        originalContent: 'I am thrilled and passionate to apply for this amazing opportunity.',
        revisedContent: 'I built distributed TypeScript systems for five years.',
      },
    });
    expect(fbRes.isError).toBeFalsy();

    const sidepanelPage = await context.newPage();
    await sidepanelPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await expect(
      sidepanelPage.getByText(`Authenticated with local MCP server on 127.0.0.1:${bridgePort}.`),
    ).toBeVisible();
    await expect(
      sidepanelPage.getByText('Avoid generic motivational or filler language; lead with concrete specifics.'),
    ).toBeVisible();

    await sidepanelPage.getByRole('button', { name: 'Approve' }).first().click();
    await expect(sidepanelPage.getByText('No pending preferences.')).toBeVisible();

    const ctxRes = await mcpClient.callTool({
      name: 'get_relevant_context',
      arguments: { taskCategory: 'cover_letter' },
    });
    const ctxPayload = JSON.parse((ctxRes.content[0] as { text: string }).text) as {
      memories: Array<{ content: string; approvalStatus: string }>;
    };
    expect(ctxPayload.memories).toHaveLength(1);
    expect(ctxPayload.memories[0]?.approvalStatus).toBe('approved');
    expect(ctxPayload.memories[0]?.content).toContain('generic motivational');
  } finally {
    await context.close();
    await mcpClient.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
