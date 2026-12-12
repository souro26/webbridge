import {
  BrowserClickInputSchema,
  BrowserGetPageInputSchema,
  BrowserGetTabsInputSchema,
  BrowserNavigateInputSchema,
  BrowserNewTabInputSchema,
  BrowserNewWindowInputSchema,
  BrowserScreenshotInputSchema,
  BrowserTypeInputSchema,
  ClientMemoryActionSchema,
  type BridgeRequestMessage,
  type BridgeResponseMessage,
  type ErrorCode,
  type TabInfo,
  type WindowInfo,
} from '@webbridge/shared';
import {
  BridgeConnectionManager,
  type BridgeSettings,
  type SocketLike,
} from './connectionManager';

const DEFAULT_PORT = 37412;
const NAVIGATION_WAIT_MS = 10_000;
const KEEPALIVE_ALARM_NAME = 'webbridge_bridge_keepalive';

async function getSettings(): Promise<BridgeSettings> {
  const stored = await chrome.storage.local.get(['bridgePort', 'bridgeToken']);
  const token =
    typeof stored.bridgeToken === 'string' && stored.bridgeToken.trim().length > 0
      ? stored.bridgeToken.trim()
      : null;

  return {
    port: typeof stored.bridgePort === 'number' ? stored.bridgePort : DEFAULT_PORT,
    token,
  };
}

function sendSuccess(ws: SocketLike, req: BridgeRequestMessage, payload: unknown): void {
  const response: BridgeResponseMessage = {
    type: 'response',
    requestId: req.requestId,
    correlationId: req.correlationId,
    ok: true,
    payload,
    timestamp: new Date().toISOString(),
  };
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(response));
  }
}

function sendError(
  ws: SocketLike,
  req: BridgeRequestMessage,
  code: ErrorCode,
  message: string,
): void {
  const response: BridgeResponseMessage = {
    type: 'response',
    requestId: req.requestId,
    correlationId: req.correlationId,
    ok: false,
    error: {
      code,
      message,
      correlationId: req.correlationId,
    },
    timestamp: new Date().toISOString(),
  };
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(response));
  }
}

function validateHttpUrl(rawUrl: string): { ok: true; url: string } | { ok: false; message: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, message: 'Invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      message: `Unsupported URL protocol: ${parsed.protocol}. Only http: and https: are allowed.`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

function mapChromeTab(tab: chrome.tabs.Tab): TabInfo | null {
  if (tab.id === undefined || tab.windowId === undefined) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title ?? '',
    url: tab.url ?? '',
    active: Boolean(tab.active),
    index: tab.index,
  };
}

function mapChromeWindow(win: chrome.windows.Window): WindowInfo | null {
  if (win.id === undefined) return null;
  const type =
    win.type === 'normal' ||
    win.type === 'popup' ||
    win.type === 'panel' ||
    win.type === 'app' ||
    win.type === 'devtools'
      ? win.type
      : 'normal';

  return {
    id: win.id,
    focused: Boolean(win.focused),
    type,
    tabCount: win.tabs?.length ?? 0,
  };
}

async function resolveTargetTab(tabId?: number): Promise<chrome.tabs.Tab | null> {
  if (tabId !== undefined) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
  }
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active[0]) return active[0];
  const anyActive = await chrome.tabs.query({ active: true });
  return anyActive[0] ?? null;
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<chrome.tabs.Tab> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab,
    ) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete' && !settled) {
        settled = true;
        cleanup();
        resolve(tab);
      }
    };

    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolve(await chrome.tabs.get(tabId));
      } catch (err) {
        reject(err);
      }
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function ensureTabLoaded(tab: chrome.tabs.Tab): Promise<chrome.tabs.Tab> {
  if (tab.id !== undefined && tab.status === 'loading') {
    return waitForTabComplete(tab.id, NAVIGATION_WAIT_MS);
  }
  return tab;
}

async function sendMessageToTab(
  tabId: number,
  message: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as Record<string, unknown>;
  } catch {
    // Content script may not be injected yet on already-open tabs; inject and retry once.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
    return (await chrome.tabs.sendMessage(tabId, message)) as Record<string, unknown>;
  }
}

async function handleGetTabs(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserGetTabsInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_get_tabs');
    return;
  }

  const queryInfo: chrome.tabs.QueryInfo =
    parsed.data.windowId !== undefined ? { windowId: parsed.data.windowId } : {};
  const chromeTabs = await chrome.tabs.query(queryInfo);
  const tabs = chromeTabs.map(mapChromeTab).filter((tab): tab is TabInfo => tab !== null);
  sendSuccess(ws, req, { tabs });
}

async function handleNewTab(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserNewTabInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_new_tab');
    return;
  }

  let validatedUrl: string | undefined;
  if (parsed.data.url !== undefined) {
    const check = validateHttpUrl(parsed.data.url);
    if (!check.ok) {
      sendError(ws, req, 'VALIDATION_ERROR', check.message);
      return;
    }
    validatedUrl = check.url;
  }

  const created = await chrome.tabs.create({
    ...(validatedUrl ? { url: validatedUrl } : {}),
    ...(parsed.data.windowId !== undefined ? { windowId: parsed.data.windowId } : {}),
    active: parsed.data.active,
  });

  const finalTab = validatedUrl && created.id !== undefined
    ? await waitForTabComplete(created.id, NAVIGATION_WAIT_MS)
    : created;

  const mapped = mapChromeTab(finalTab);
  if (!mapped) {
    sendError(ws, req, 'EXTENSION_ERROR', 'Created tab did not return valid tab metadata');
    return;
  }
  sendSuccess(ws, req, { tab: mapped });
}

async function handleNewWindow(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserNewWindowInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_new_window');
    return;
  }

  let validatedUrl: string | undefined;
  if (parsed.data.url !== undefined) {
    const check = validateHttpUrl(parsed.data.url);
    if (!check.ok) {
      sendError(ws, req, 'VALIDATION_ERROR', check.message);
      return;
    }
    validatedUrl = check.url;
  }

  const created = await chrome.windows.create({
    ...(validatedUrl ? { url: validatedUrl } : {}),
    focused: parsed.data.focused,
  });

  if (!created) {
    sendError(ws, req, 'EXTENSION_ERROR', 'Failed to create browser window');
    return;
  }

  const windowInfo = mapChromeWindow(created);
  if (!windowInfo) {
    sendError(ws, req, 'EXTENSION_ERROR', 'Created window did not return a valid window ID');
    return;
  }

  const firstTab = created.tabs?.[0];
  const finalTab =
    validatedUrl && firstTab?.id !== undefined
      ? await waitForTabComplete(firstTab.id, NAVIGATION_WAIT_MS)
      : firstTab;
  const mappedTab = finalTab ? mapChromeTab(finalTab) ?? undefined : undefined;

  sendSuccess(ws, req, { window: windowInfo, ...(mappedTab ? { tab: mappedTab } : {}) });
}

async function handleNavigate(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserNavigateInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_navigate');
    return;
  }

  const urlCheck = validateHttpUrl(parsed.data.url);
  if (!urlCheck.ok) {
    sendError(ws, req, 'VALIDATION_ERROR', urlCheck.message);
    return;
  }

  const target = await resolveTargetTab(parsed.data.tabId);
  if (!target?.id) {
    sendError(ws, req, 'TAB_NOT_FOUND', 'Target browser tab not found');
    return;
  }

  try {
    const waitPromise = waitForTabComplete(target.id, NAVIGATION_WAIT_MS);
    await chrome.tabs.update(target.id, { url: urlCheck.url });
    const completedTab = await waitPromise;

    sendSuccess(ws, req, {
      tabId: completedTab.id ?? target.id,
      url: completedTab.url ?? urlCheck.url,
      title: completedTab.title ?? '',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to navigate tab';
    sendError(ws, req, 'EXTENSION_ERROR', message);
  }
}

async function handleGetPage(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserGetPageInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_get_page');
    return;
  }

  const target = await resolveTargetTab(parsed.data.tabId);
  if (!target?.id) {
    sendError(ws, req, 'TAB_NOT_FOUND', 'Target browser tab not found');
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const tabId = readyTab.id ?? target.id;
  const reply = await sendMessageToTab(tabId, {
    type: 'webbridge_get_page',
    includeHtml: parsed.data.includeHtml,
    includeElements: parsed.data.includeElements,
    maxLength: parsed.data.maxLength,
  });

  if (!reply.ok) {
    sendError(
      ws,
      req,
      (reply.code as ErrorCode) ?? 'EXTENSION_ERROR',
      String(reply.message ?? 'Failed to extract page content'),
    );
    return;
  }

  sendSuccess(ws, req, {
    tabId,
    url: reply.url,
    title: reply.title,
    text: reply.text,
    ...(reply.html !== undefined ? { html: reply.html } : {}),
    ...(reply.elements !== undefined ? { elements: reply.elements } : {}),
    extractedAt: reply.extractedAt,
  });
}

async function handleClick(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserClickInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_click');
    return;
  }
  if (!parsed.data.selector && !parsed.data.elementId && !parsed.data.text) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Provide selector, elementId, or text for browser_click');
    return;
  }

  const target = await resolveTargetTab(parsed.data.tabId);
  if (!target?.id) {
    sendError(ws, req, 'TAB_NOT_FOUND', 'Target browser tab not found');
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const tabId = readyTab.id ?? target.id;
  const reply = await sendMessageToTab(tabId, {
    type: 'webbridge_click',
    selector: parsed.data.selector,
    elementId: parsed.data.elementId,
    text: parsed.data.text,
    confirmed: parsed.data.confirmed,
  });

  if (!reply.ok) {
    sendError(
      ws,
      req,
      (reply.code as ErrorCode) ?? 'ELEMENT_NOT_FOUND',
      String(reply.message ?? 'Failed to click element'),
    );
    return;
  }

  sendSuccess(ws, req, {
    tabId,
    selector: reply.selector,
    ...(reply.elementId ? { elementId: reply.elementId } : {}),
    clicked: true,
  });
}

async function handleType(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserTypeInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_type');
    return;
  }
  if (!parsed.data.selector && !parsed.data.elementId && !parsed.data.label) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Provide selector, elementId, or label for browser_type');
    return;
  }

  const target = await resolveTargetTab(parsed.data.tabId);
  if (!target?.id) {
    sendError(ws, req, 'TAB_NOT_FOUND', 'Target browser tab not found');
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const tabId = readyTab.id ?? target.id;
  const reply = await sendMessageToTab(tabId, {
    type: 'webbridge_type',
    selector: parsed.data.selector,
    elementId: parsed.data.elementId,
    label: parsed.data.label,
    text: parsed.data.text,
    clearFirst: parsed.data.clearFirst,
  });

  if (!reply.ok) {
    sendError(
      ws,
      req,
      (reply.code as ErrorCode) ?? 'ELEMENT_NOT_FOUND',
      String(reply.message ?? 'Failed to type into element'),
    );
    return;
  }

  sendSuccess(ws, req, {
    tabId,
    selector: reply.selector,
    ...(reply.elementId ? { elementId: reply.elementId } : {}),
    typed: true,
    characterCount: reply.characterCount,
  });
}

async function handleScreenshot(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserScreenshotInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_screenshot');
    return;
  }

  const target = await resolveTargetTab(parsed.data.tabId);
  if (!target?.id || target.windowId === undefined) {
    sendError(ws, req, 'TAB_NOT_FOUND', 'Target browser tab not found');
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const tabId = readyTab.id ?? target.id;
  if (!readyTab.active) {
    await chrome.tabs.update(tabId, { active: true });
  }

  const format = parsed.data.format;
  const dataUrl = await chrome.tabs.captureVisibleTab(readyTab.windowId, {
    format,
    ...(format === 'jpeg' ? { quality: 75 } : {}),
  });

  const prefix = `data:image/${format};base64,`;
  const dataBase64 = dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : dataUrl;

  sendSuccess(ws, req, {
    tabId,
    mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
    dataBase64,
    capturedAt: new Date().toISOString(),
  });
}

async function handleBridgeRequest(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  try {
    switch (req.action) {
      case 'ping':
        sendSuccess(ws, req, { pong: true });
        return;
      case 'browser_get_tabs':
        await handleGetTabs(ws, req);
        return;
      case 'browser_new_tab':
        await handleNewTab(ws, req);
        return;
      case 'browser_new_window':
        await handleNewWindow(ws, req);
        return;
      case 'browser_navigate':
        await handleNavigate(ws, req);
        return;
      case 'browser_get_page':
        await handleGetPage(ws, req);
        return;
      case 'browser_click':
        await handleClick(ws, req);
        return;
      case 'browser_type':
        await handleType(ws, req);
        return;
      case 'browser_screenshot':
        await handleScreenshot(ws, req);
        return;
    }
  } catch (err) {
    sendError(
      ws,
      req,
      'EXTENSION_ERROR',
      err instanceof Error ? err.message : 'Unexpected extension error',
    );
  }
}

const connectionManager = new BridgeConnectionManager({
  getSettings,
  createSocket: (url) => new WebSocket(url),
  getClientVersion: () => chrome.runtime.getManifest().version,
  onStatusChange: (status) => {
    chrome.runtime.sendMessage({ type: 'bridge_status_changed', status }).catch(() => {
      // Popup or sidepanel may not be open; ignore.
    });
  },
  onBridgeRequest: handleBridgeRequest,
  scheduleKeepaliveAlarm: () => {
    chrome.alarms?.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
  },
  clearKeepaliveAlarm: () => {
    void chrome.alarms?.clear(KEEPALIVE_ALARM_NAME);
  },
});

chrome.runtime.onInstalled.addListener(() => {
  void connectionManager.connect();
});

chrome.runtime.onStartup.addListener(() => {
  void connectionManager.connect();
});

chrome.runtime.onSuspend?.addListener(() => {
  connectionManager.dispose();
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM_NAME) {
    connectionManager.onKeepaliveAlarm();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendReply) => {
  if (message?.type === 'get_bridge_status') {
    void connectionManager.refreshStatus().then((status) => sendReply(status));
    return true;
  }

  if (message?.type === 'save_bridge_settings') {
    const port = typeof message.port === 'number' ? message.port : DEFAULT_PORT;
    const token = typeof message.token === 'string' ? message.token.trim() : '';
    void chrome.storage.local.set({ bridgePort: port, bridgeToken: token }).then(() => {
      void connectionManager.reconnectNow();
      sendReply({ ok: true });
    });
    return true;
  }

  if (message?.type === 'reconnect_bridge') {
    void connectionManager.reconnectNow();
    sendReply({ reconnecting: true });
    return true;
  }

  if (message?.type === 'bridge_memory_request') {
    const parsedAction = ClientMemoryActionSchema.safeParse(message.action);
    if (!parsedAction.success) {
      sendReply({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid memory action' } });
      return true;
    }
    void connectionManager
      .forwardClientRequest(parsedAction.data, (message.payload as Record<string, unknown>) ?? {})
      .then((res) => sendReply(res))
      .catch((err) =>
        sendReply({
          ok: false,
          error: {
            code: 'TRANSPORT_DISCONNECTED',
            message: err instanceof Error ? err.message : 'Bridge disconnected',
          },
        }),
      );
    return true;
  }

  return false;
});

void connectionManager.connect();
