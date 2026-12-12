import {
  BridgeWireMessageSchema,
  BrowserClickInputSchema,
  BrowserGetPageInputSchema,
  BrowserGetTabsInputSchema,
  BrowserNavigateInputSchema,
  BrowserNewTabInputSchema,
  BrowserNewWindowInputSchema,
  BrowserScreenshotInputSchema,
  BrowserTypeInputSchema,
  ClientMemoryActionSchema,
  type BridgeConnectionState,
  type BridgeRequestMessage,
  type BridgeResponseMessage,
  type BridgeServerInfo,
  type BridgeStatus,
  type ClientMemoryAction,
  type ClientResponseMessage,
  type ErrorCode,
  type TabInfo,
  type WindowInfo,
} from '@webbridge/shared';
import { calculateBackoffMs } from './connectionState';

const DEFAULT_PORT = 37412;
const NAVIGATION_WAIT_MS = 10_000;
const KEEPALIVE_ALARM_NAME = 'webbridge_bridge_keepalive';

let socket: WebSocket | null = null;
let connectionState: BridgeConnectionState = 'not_configured';
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let nextRetryInMs: number | undefined;
let lastError: string | undefined;
let serverInfo: BridgeServerInfo | undefined;
let currentPort = DEFAULT_PORT;
let hasToken = false;

const pendingClientRequests = new Map<
  string,
  { resolve: (res: ClientResponseMessage) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

interface BridgeSettings {
  port: number;
  token: string | null;
}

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

function sendSuccess(ws: WebSocket, req: BridgeRequestMessage, payload: unknown): void {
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
  ws: WebSocket,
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

function buildBridgeStatus(): BridgeStatus {
  const connected = socket !== null && socket.readyState === WebSocket.OPEN;
  const authenticated = connectionState === 'connected';
  return {
    state: connectionState,
    connected,
    authenticated,
    missingToken: !hasToken,
    port: currentPort,
    reconnectAttempt,
    ...(nextRetryInMs !== undefined ? { nextRetryInMs } : {}),
    ...(lastError ? { lastError } : {}),
    ...(serverInfo ? { serverInfo } : {}),
  };
}

function broadcastStatus(): void {
  chrome.runtime.sendMessage({ type: 'bridge_status_changed', status: buildBridgeStatus() }).catch(() => {
    // Popup or sidepanel may not be open; ignore.
  });
}

function setConnectionState(
  next: BridgeConnectionState,
  options?: { error?: string; retryInMs?: number },
): void {
  connectionState = next;
  lastError = options?.error;
  nextRetryInMs = options?.retryInMs;
  broadcastStatus();
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(): void {
  if (
    reconnectTimer !== null ||
    connectionState === 'not_configured' ||
    connectionState === 'authentication_failed'
  ) {
    return;
  }

  const delay = calculateBackoffMs(reconnectAttempt);
  reconnectAttempt += 1;
  setConnectionState(connectionState === 'connected' ? 'reconnecting' : 'server_unavailable', {
    error: lastError,
    retryInMs: delay,
  });

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    nextRetryInMs = undefined;
    void connectBridge();
  }, delay);
}

async function connectBridge(): Promise<void> {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const { port, token } = await getSettings();
  currentPort = port;
  hasToken = token !== null;

  if (!token) {
    clearReconnectTimer();
    reconnectAttempt = 0;
    setConnectionState('not_configured');
    return;
  }

  setConnectionState(reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  socket = ws;

  ws.addEventListener('open', () => {
    setConnectionState('authenticating');
    ws.send(
      JSON.stringify({
        type: 'auth_hello',
        requestId: crypto.randomUUID(),
        token,
        clientVersion: chrome.runtime.getManifest().version,
        timestamp: new Date().toISOString(),
      }),
    );
  });

  ws.addEventListener('message', (event) => {
    let json: unknown;
    try {
      json = JSON.parse(String(event.data));
    } catch {
      return;
    }

    const parsed = BridgeWireMessageSchema.safeParse(json);
    if (!parsed.success) return;

    const msg = parsed.data;
    if (msg.type === 'auth_ack') {
      if (msg.authenticated) {
        reconnectAttempt = 0;
        serverInfo = msg.serverInfo;
        setConnectionState('connected');
        chrome.alarms?.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
        ws.send(
          JSON.stringify({
            type: 'event',
            event: 'extension_ready',
            payload: {},
            timestamp: new Date().toISOString(),
          }),
        );
      } else {
        clearReconnectTimer();
        setConnectionState('authentication_failed', {
          error: msg.error?.message ?? 'Bridge authentication failed',
        });
        ws.close();
      }
      return;
    }

    if (msg.type === 'client_response') {
      const pending = pendingClientRequests.get(msg.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingClientRequests.delete(msg.requestId);
      pending.resolve(msg);
      return;
    }

    if (msg.type === 'request' && connectionState === 'connected') {
      void handleBridgeRequest(ws, msg);
    }
  });

  ws.addEventListener('close', () => {
    const wasConnected = connectionState === 'connected';
    if (socket === ws) {
      socket = null;
    }
    for (const [id, pending] of pendingClientRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Bridge disconnected'));
      pendingClientRequests.delete(id);
    }

    if (connectionState === 'authentication_failed' || connectionState === 'not_configured') {
      return;
    }

    if (wasConnected) {
      lastError = 'Local MCP server disconnected. Attempting to reconnect...';
      setConnectionState('reconnecting', { error: lastError });
    } else {
      lastError = `Unable to reach local MCP server on 127.0.0.1:${currentPort}`;
    }
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    ws.close();
  });
}

async function forwardClientRequest(
  action: ClientMemoryAction,
  payload: Record<string, unknown>,
): Promise<ClientResponseMessage> {
  if (!socket || socket.readyState !== WebSocket.OPEN || connectionState !== 'connected') {
    throw new Error('Bridge is not connected and authenticated');
  }

  const requestId = crypto.randomUUID();
  return new Promise<ClientResponseMessage>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingClientRequests.delete(requestId);
      reject(new Error(`Memory bridge request ${action} timed out`));
    }, 10_000);

    pendingClientRequests.set(requestId, { resolve, reject, timer });

    socket!.send(
      JSON.stringify({
        type: 'client_request',
        requestId,
        action,
        payload,
        timestamp: new Date().toISOString(),
      }),
    );
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  void connectBridge();
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (
    alarm.name === KEEPALIVE_ALARM_NAME &&
    connectionState !== 'connected' &&
    connectionState !== 'not_configured' &&
    connectionState !== 'authentication_failed'
  ) {
    void connectBridge();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendReply) => {
  if (message?.type === 'get_bridge_status') {
    void getSettings().then((settings) => {
      currentPort = settings.port;
      hasToken = settings.token !== null;
      if (!hasToken && connectionState !== 'not_configured') {
        connectionState = 'not_configured';
      }
      sendReply(buildBridgeStatus());
    });
    return true;
  }

  if (message?.type === 'save_bridge_settings') {
    const port = typeof message.port === 'number' ? message.port : DEFAULT_PORT;
    const token = typeof message.token === 'string' ? message.token.trim() : '';
    void chrome.storage.local.set({ bridgePort: port, bridgeToken: token }).then(() => {
      clearReconnectTimer();
      reconnectAttempt = 0;
      lastError = undefined;
      if (connectionState === 'authentication_failed') {
        connectionState = 'connecting';
      }
      socket?.close();
      socket = null;
      void connectBridge();
      sendReply({ ok: true });
    });
    return true;
  }

  if (message?.type === 'reconnect_bridge') {
    clearReconnectTimer();
    reconnectAttempt = 0;
    lastError = undefined;
    if (connectionState === 'authentication_failed') {
      connectionState = 'connecting';
    }
    socket?.close();
    socket = null;
    void connectBridge();
    sendReply({ reconnecting: true });
    return true;
  }

  if (message?.type === 'bridge_memory_request') {
    const parsedAction = ClientMemoryActionSchema.safeParse(message.action);
    if (!parsedAction.success) {
      sendReply({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid memory action' } });
      return true;
    }
    void forwardClientRequest(
      parsedAction.data,
      (message.payload as Record<string, unknown>) ?? {},
    )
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

void connectBridge();
