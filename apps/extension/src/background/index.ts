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
  SaveContextSnapshotInputSchema,
  SearchContextInputSchema,
  WebBridgeError,
  type BridgeRequestMessage,
  type BridgeResponseMessage,
  type ErrorCode,
  type SitePermissionConfig,
  type TabInfo,
  type WindowInfo,
} from '@webbridge/shared';
import {
  BridgeConnectionManager,
  type BridgeSettings,
  type SocketLike,
} from './connectionManager';
import {
  autoParseConversationExport,
  getConnectorAdapter,
} from './connectors/registry';
import type { ContextConnectorId } from './connectors/types';
import { IndexedDbMemoryRepository } from './indexedDbMemory';
import { ExtensionMcpDispatcher } from './mcpDispatcher';
import { ExtensionRemoteGatewayClient } from './remoteGatewayClient';
import { DEFAULT_SITE_PERMISSION_CONFIG, SitePermissionManager } from './sitePermissions';

const DEFAULT_PORT = 37412;
const NAVIGATION_WAIT_MS = 10_000;
const KEEPALIVE_ALARM_NAME = 'webbridge_bridge_keepalive';
const SITE_PERMISSIONS_STORAGE_KEY = 'sitePermissions';

const sitePermissions = new SitePermissionManager(DEFAULT_SITE_PERMISSION_CONFIG);
let sitePermissionsLoaded = false;

async function loadSitePermissions(): Promise<void> {
  if (sitePermissionsLoaded) return;
  const stored = await chrome.storage.local.get([SITE_PERMISSIONS_STORAGE_KEY]);
  const raw = stored[SITE_PERMISSIONS_STORAGE_KEY] as Partial<SitePermissionConfig> | undefined;
  if (raw && Array.isArray(raw.rules)) {
    sitePermissions.setConfig({
      defaultPolicy:
        raw.defaultPolicy === 'prompt_or_block' ? 'prompt_or_block' : 'allow_explicit_only',
      rules: raw.rules,
    });
  }
  sitePermissionsLoaded = true;
}

async function saveSitePermissions(config: SitePermissionConfig): Promise<void> {
  sitePermissions.setConfig(config);
  sitePermissionsLoaded = true;
  await chrome.storage.local.set({ [SITE_PERMISSIONS_STORAGE_KEY]: config });
}

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[SITE_PERMISSIONS_STORAGE_KEY]) return;
  const raw = changes[SITE_PERMISSIONS_STORAGE_KEY].newValue as Partial<SitePermissionConfig> | undefined;
  if (raw && Array.isArray(raw.rules)) {
    sitePermissions.setConfig({
      defaultPolicy:
        raw.defaultPolicy === 'prompt_or_block' ? 'prompt_or_block' : 'allow_explicit_only',
      rules: raw.rules,
    });
    sitePermissionsLoaded = true;
  } else {
    sitePermissionsLoaded = false;
  }
});

async function ensureSiteAccess(
  rawUrl: string | undefined,
): Promise<{ ok: true; origin: string } | { ok: false; message: string }> {
  await loadSitePermissions();
  const check = sitePermissions.checkUrl(rawUrl);
  if (!check.allowed || !check.origin) {
    return { ok: false, message: check.reason };
  }

  if (chrome.permissions?.contains) {
    try {
      const hasHostPerm = await chrome.permissions.contains({
        origins: [`${check.origin}/*`],
      });
      if (!hasHostPerm) {
        return {
          ok: false,
          message: `Chrome host permission is not granted for ${check.origin}.`,
        };
      }
    } catch {
      // Ignore if permissions API is unavailable in a test stub.
    }
  }

  return { ok: true, origin: check.origin };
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

function mapChromeTab(tab: chrome.tabs.Tab, includeUrl = true): TabInfo | null {
  if (tab.id === undefined || tab.windowId === undefined) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title ?? '',
    ...(includeUrl ? { url: tab.url ?? '' } : {}),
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
  return active[0] ?? null;
}

function waitForTabComplete(
  tabId: number,
  timeoutMs: number,
  checkInitial = true,
): Promise<chrome.tabs.Tab> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved?.removeListener(onRemoved);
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

    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId && !settled) {
        settled = true;
        cleanup();
        reject(new WebBridgeError('TAB_NOT_FOUND', 'Target browser tab was closed'));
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
    chrome.tabs.onRemoved?.addListener(onRemoved);

    if (checkInitial) {
      void chrome.tabs
        .get(tabId)
        .then((current) => {
          if (!settled && current.status === 'complete') {
            settled = true;
            cleanup();
            resolve(current);
          }
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        });
    }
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
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js'],
      });
    } catch (injectErr) {
      const detail = injectErr instanceof Error ? injectErr.message : String(injectErr);
      throw new WebBridgeError(
        'EXTENSION_ERROR',
        `Unable to inject WebBridge content script into tab ${tabId}: ${detail}`,
      );
    }
    try {
      return (await chrome.tabs.sendMessage(tabId, message)) as Record<string, unknown>;
    } catch (retryErr) {
      const detail = retryErr instanceof Error ? retryErr.message : String(retryErr);
      throw new WebBridgeError(
        'EXTENSION_ERROR',
        `Content script did not respond on tab ${tabId} after injection: ${detail}`,
      );
    }
  }
}

async function handleGetTabs(ws: WebSocket, req: BridgeRequestMessage): Promise<void> {
  const parsed = BrowserGetTabsInputSchema.safeParse(req.payload);
  if (!parsed.success) {
    sendError(ws, req, 'VALIDATION_ERROR', 'Invalid parameters for browser_get_tabs');
    return;
  }

  const { scope, query, windowId, includeUrl, limit } = parsed.data;
  if (scope === 'query' && (!query || query.trim().length === 0)) {
    sendError(ws, req, 'VALIDATION_ERROR', 'query is required when scope is "query"');
    return;
  }
  if (scope === 'window' && windowId === undefined) {
    sendError(ws, req, 'VALIDATION_ERROR', 'windowId is required when scope is "window"');
    return;
  }

  await loadSitePermissions();
  let chromeTabs: chrome.tabs.Tab[];
  if (scope === 'active') {
    // Fail closed: only inspect the active tab in the specified or last-focused window, never all windows.
    chromeTabs = await chrome.tabs.query({
      active: true,
      ...(windowId !== undefined ? { windowId } : { lastFocusedWindow: true }),
    });
  } else {
    const queryInfo: chrome.tabs.QueryInfo =
      windowId !== undefined ? { windowId } : {};
    chromeTabs = await chrome.tabs.query(queryInfo);
  }

  const normalizedQuery = query?.trim().toLowerCase();
  const effectiveLimit = scope === 'active' ? 1 : limit;
  const tabs: TabInfo[] = [];

  for (const chromeTab of chromeTabs) {
    if (tabs.length >= effectiveLimit) break;
    const rawUrl = chromeTab.url || chromeTab.pendingUrl || '';
    const access = await ensureSiteAccess(rawUrl);
    if (!access.ok) continue;

    if (scope === 'query' && normalizedQuery) {
      const titleLower = (chromeTab.title ?? '').toLowerCase();
      let hostLower = '';
      try {
        hostLower = new URL(rawUrl).host.toLowerCase();
      } catch {
        hostLower = '';
      }
      if (!titleLower.includes(normalizedQuery) && !hostLower.includes(normalizedQuery)) {
        continue;
      }
    }

    const mapped = mapChromeTab(chromeTab, includeUrl);
    if (mapped) {
      tabs.push(mapped);
    }
  }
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
    const access = await ensureSiteAccess(check.url);
    if (!access.ok) {
      sendError(ws, req, 'PERMISSION_DENIED', access.message);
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

  if (validatedUrl) {
    const finalUrl = finalTab.url ?? (finalTab.id !== undefined ? (await chrome.tabs.get(finalTab.id)).url : undefined);
    const finalAccess = await ensureSiteAccess(finalUrl);
    if (!finalAccess.ok) {
      sendError(
        ws,
        req,
        'PERMISSION_DENIED',
        'New tab redirected to a site that is not permitted by your WebBridge site rules.',
      );
      return;
    }
  }

  const mapped = mapChromeTab(finalTab, true);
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
    const access = await ensureSiteAccess(check.url);
    if (!access.ok) {
      sendError(ws, req, 'PERMISSION_DENIED', access.message);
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

  if (validatedUrl && finalTab) {
    const finalUrl = finalTab.url ?? (finalTab.id !== undefined ? (await chrome.tabs.get(finalTab.id)).url : undefined);
    const finalAccess = await ensureSiteAccess(finalUrl);
    if (!finalAccess.ok) {
      sendError(
        ws,
        req,
        'PERMISSION_DENIED',
        'New window redirected to a site that is not permitted by your WebBridge site rules.',
      );
      return;
    }
  }

  const mappedTab = finalTab ? mapChromeTab(finalTab, true) ?? undefined : undefined;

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

  const destAccess = await ensureSiteAccess(urlCheck.url);
  if (!destAccess.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', destAccess.message);
    return;
  }

  const target = await resolveTargetTab(parsed.data.tabId);
  if (!target?.id) {
    sendError(ws, req, 'TAB_NOT_FOUND', 'Target browser tab not found');
    return;
  }

  // Prevent hijacking an existing tab unless it is blank/newtab or already permitted.
  const currentUrl = target.url ?? '';
  const isBlankOrNewTab =
    currentUrl === '' || currentUrl === 'about:blank' || currentUrl.startsWith('chrome://newtab');
  if (!isBlankOrNewTab) {
    const currentAccess = await ensureSiteAccess(currentUrl);
    if (!currentAccess.ok) {
      sendError(ws, req, 'PERMISSION_DENIED', currentAccess.message);
      return;
    }
  }

  try {
    const waitPromise = waitForTabComplete(target.id, NAVIGATION_WAIT_MS, false);
    await chrome.tabs.update(target.id, { url: urlCheck.url });
    const completedTab = await waitPromise;
    const finalUrl = completedTab.url ?? (await chrome.tabs.get(target.id)).url;
    const finalAccess = await ensureSiteAccess(finalUrl);
    if (!finalAccess.ok) {
      sendError(
        ws,
        req,
        'PERMISSION_DENIED',
        'Navigation redirected to a site that is not permitted by your WebBridge site rules.',
      );
      return;
    }

    sendSuccess(ws, req, {
      tabId: completedTab.id ?? target.id,
      url: finalUrl ?? urlCheck.url,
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

  const access = await ensureSiteAccess(target.url);
  if (!access.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', access.message);
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const readyAccess = await ensureSiteAccess(readyTab.url ?? target.url);
  if (!readyAccess.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', readyAccess.message);
    return;
  }
  const tabId = readyTab.id ?? target.id;
  const reply = await sendMessageToTab(tabId, {
    type: 'webbridge_get_page',
    selector: parsed.data.selector,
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

  const access = await ensureSiteAccess(target.url);
  if (!access.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', access.message);
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const tabUrl = readyTab.url ?? target.url ?? '';
  const readyAccess = await ensureSiteAccess(tabUrl);
  if (!readyAccess.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', readyAccess.message);
    return;
  }
  const tabId = readyTab.id ?? target.id;

  const reply = await sendMessageToTab(tabId, {
    type: 'webbridge_click',
    selector: parsed.data.selector,
    elementId: parsed.data.elementId,
    text: parsed.data.text,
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

  const access = await ensureSiteAccess(target.url);
  if (!access.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', access.message);
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const readyAccess = await ensureSiteAccess(readyTab.url ?? target.url);
  if (!readyAccess.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', readyAccess.message);
    return;
  }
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

async function cropScreenshotDataUrl(
  dataUrl: string,
  format: 'png' | 'jpeg',
  clip: { x: number; y: number; width: number; height: number },
  devicePixelRatio = 1,
): Promise<{ dataBase64: string; width: number; height: number }> {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(clip.x * devicePixelRatio)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(clip.y * devicePixelRatio)));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(clip.width * devicePixelRatio)));
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(clip.height * devicePixelRatio)));

    const canvas = new OffscreenCanvas(sw, sh);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new WebBridgeError('EXTENSION_ERROR', '2D canvas context unavailable for screenshot cropping');
    }
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
    const croppedBlob = await canvas.convertToBlob({
      type: mimeType,
      ...(format === 'jpeg' ? { quality: 0.75 } : {}),
    });
    const arrayBuf = await croppedBlob.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { dataBase64: btoa(binary), width: sw, height: sh };
  } finally {
    bitmap.close();
  }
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

  const access = await ensureSiteAccess(target.url);
  if (!access.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', access.message);
    return;
  }

  const readyTab = await ensureTabLoaded(target);
  const readyAccess = await ensureSiteAccess(readyTab.url ?? target.url);
  if (!readyAccess.ok) {
    sendError(ws, req, 'PERMISSION_DENIED', readyAccess.message);
    return;
  }
  const tabId = readyTab.id ?? target.id;
  const windowId = readyTab.windowId ?? target.windowId;

  let previousActiveTabId: number | undefined;
  if (!readyTab.active) {
    const currentActive = await chrome.tabs.query({ windowId, active: true });
    if (currentActive[0]?.id !== undefined && currentActive[0].id !== tabId) {
      previousActiveTabId = currentActive[0].id;
    }
    await chrome.tabs.update(tabId, { active: true });
  }

  try {
    let cropClip = parsed.data.clip;
    let devicePixelRatio = 1;
    if (cropClip) {
      const dprReply = await sendMessageToTab(tabId, { type: 'webbridge_get_dpr' });
      if (dprReply.ok && typeof dprReply.devicePixelRatio === 'number') {
        devicePixelRatio = dprReply.devicePixelRatio;
      }
    } else if (parsed.data.selector || parsed.data.elementId) {
      const regionReply = await sendMessageToTab(tabId, {
        type: 'webbridge_measure_region',
        selector: parsed.data.selector,
        elementId: parsed.data.elementId,
      });
      if (!regionReply.ok) {
        sendError(
          ws,
          req,
          (regionReply.code as ErrorCode) ?? 'ELEMENT_NOT_FOUND',
          String(regionReply.message ?? 'Failed to locate element for screenshot'),
        );
        return;
      }
      cropClip = regionReply.rect as { x: number; y: number; width: number; height: number };
      devicePixelRatio =
        typeof regionReply.devicePixelRatio === 'number' ? regionReply.devicePixelRatio : 1;
    }

    const format = parsed.data.format;
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
      format,
      ...(format === 'jpeg' ? { quality: 75 } : {}),
    });

    if (cropClip) {
      const cropped = await cropScreenshotDataUrl(dataUrl, format, cropClip, devicePixelRatio);
      sendSuccess(ws, req, {
        tabId,
        mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
        dataBase64: cropped.dataBase64,
        capturedAt: new Date().toISOString(),
        cropped: true,
        width: cropped.width,
        height: cropped.height,
      });
      return;
    }

    const prefix = `data:image/${format};base64,`;
    const dataBase64 = dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : dataUrl;

    sendSuccess(ws, req, {
      tabId,
      mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      dataBase64,
      capturedAt: new Date().toISOString(),
      cropped: false,
    });
  } finally {
    if (previousActiveTabId !== undefined) {
      try {
        await chrome.tabs.update(previousActiveTabId, { active: true });
      } catch {
        // Ignore if previous tab was closed during capture.
      }
    }
  }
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
    if (err instanceof WebBridgeError) {
      sendError(ws, req, err.code, err.message);
      return;
    }
    sendError(
      ws,
      req,
      'EXTENSION_ERROR',
      err instanceof Error ? err.message : 'Unexpected extension error',
    );
  }
}

const extensionMemoryRepo = new IndexedDbMemoryRepository();

function invokeExtensionBrowserAction(
  action: BridgeRequestMessage['action'],
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const reqId = crypto.randomUUID();
    const virtualSocket: SocketLike = {
      readyState: 1,
      send(raw: string) {
        const parsed = JSON.parse(raw) as BridgeResponseMessage;
        if (parsed.ok) {
          resolve((parsed.payload ?? {}) as Record<string, unknown>);
        } else {
          reject(
            new WebBridgeError(
              parsed.error?.code ?? 'EXTENSION_ERROR',
              parsed.error?.message ?? 'Browser action failed',
            ),
          );
        }
      },
      close() {},
      addEventListener() {},
    };
    void handleBridgeRequest(virtualSocket as unknown as WebSocket, {
      requestId: reqId,
      correlationId: reqId,
      type: 'request',
      timestamp: new Date().toISOString(),
      action,
      payload,
    });
  });
}

const mcpDispatcher = new ExtensionMcpDispatcher(
  invokeExtensionBrowserAction,
  extensionMemoryRepo,
);

const remoteGatewayClient = new ExtensionRemoteGatewayClient(
  mcpDispatcher,
  (remoteStatus) => {
    chrome.runtime.sendMessage({ type: 'remote_gateway_status_changed', status: remoteStatus }).catch(() => {
      // UI may be closed.
    });
  },
  () => chrome.runtime.getManifest().version,
);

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

const AUTO_SYNC_ALARM_NAME = 'webbridge_context_autosync';
const AUTO_SYNC_COOLDOWN_MS = 15 * 60 * 1000;
const lastAutoSyncAttemptMs: Partial<Record<ContextConnectorId, number>> = {};

async function isAutoSyncEnabled(): Promise<boolean> {
  const stored = await chrome.storage.local.get(['autoSyncEnabled']);
  return stored.autoSyncEnabled !== false;
}

async function persistSyncedContextItems(
  items: Parameters<typeof extensionMemoryRepo.importContextSnapshots>[0],
): Promise<{ imported: number; updated: number }> {
  // Always persist in Chrome IndexedDB and return immediately
  const idbCounts = await extensionMemoryRepo.importContextSnapshots(items);
  if (connectionManager.getStatus().authenticated && items.length > 0) {
    // Mirror to optional local Companion Daemon in the background without blocking UI sync
    void (async () => {
      try {
        for (let i = 0; i < items.length; i += 100) {
          await connectionManager.forwardClientRequest('context_import', {
            items: items.slice(i, i + 100),
          });
        }
      } catch {
        // Ignore if optional Companion Daemon is busy or outdated
      }
    })();
  }
  return idbCounts;
}

async function runConnectorSync(
  connectorId: ContextConnectorId,
  offset = 0,
): Promise<{
  total: number;
  imported: number;
  updated: number;
  hasMore: boolean;
  nextOffset: number;
  status: Record<string, unknown>;
}> {
  const storedBefore = await chrome.storage.local.get(['connectorSyncStatus']);
  const prevBefore = (storedBefore.connectorSyncStatus as Record<string, { lastSyncedAt?: string; totalSynced?: number; nextOffset?: number }>) ?? {};
  const sinceIso = offset === 0 ? prevBefore[connectorId]?.lastSyncedAt : undefined;
  const adapter = getConnectorAdapter(connectorId);
  const items = await adapter.syncFromActiveBrowserSession(undefined, sinceIso, offset);
  const counts = await persistSyncedContextItems(items);
  const stored = await chrome.storage.local.get(['connectorSyncStatus']);
  const prev = (stored.connectorSyncStatus as Record<string, { totalSynced?: number; nextOffset?: number }>) ?? {};
  const prevTotal = prev[connectorId]?.totalSynced ?? 0;
  const prevNextOffset = prev[connectorId]?.nextOffset ?? 0;
  const hasMore = items.length >= 20;
  const nextOffset = offset > 0 ? offset + items.length : Math.max(prevNextOffset, items.length);
  const nextStatus = {
    ...prev,
    [connectorId]: {
      lastSyncedAt: new Date().toISOString(),
      totalSynced: sinceIso || offset > 0 ? prevTotal + (counts?.imported ?? 0) : items.length,
      imported: counts?.imported ?? items.length,
      updated: counts?.updated ?? 0,
      hasMore,
      nextOffset,
    },
  };
  await chrome.storage.local.set({ connectorSyncStatus: nextStatus });
  return {
    total: items.length,
    imported: counts?.imported ?? items.length,
    updated: counts?.updated ?? 0,
    hasMore,
    nextOffset,
    status: nextStatus,
  };
}

async function maybeAutoSyncConnector(connectorId: ContextConnectorId): Promise<void> {
  if (!(await isAutoSyncEnabled())) return;
  const now = Date.now();
  const last = lastAutoSyncAttemptMs[connectorId] ?? 0;
  if (now - last < AUTO_SYNC_COOLDOWN_MS) return;
  lastAutoSyncAttemptMs[connectorId] = now;
  try {
    await runConnectorSync(connectorId);
  } catch {
    // Background auto-sync silently skips when tab is not signed in or unavailable.
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void connectionManager.connect();
  void remoteGatewayClient.init();
  chrome.alarms?.create(AUTO_SYNC_ALARM_NAME, { periodInMinutes: 15 });
});

chrome.runtime.onStartup.addListener(() => {
  void connectionManager.connect();
  void remoteGatewayClient.init();
  chrome.alarms?.create(AUTO_SYNC_ALARM_NAME, { periodInMinutes: 15 });
});

chrome.runtime.onSuspend?.addListener(() => {
  connectionManager.dispose();
  remoteGatewayClient.dispose();
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM_NAME) {
    connectionManager.onKeepaliveAlarm();
  } else if (alarm.name === AUTO_SYNC_ALARM_NAME) {
    void maybeAutoSyncConnector('claude');
    void maybeAutoSyncConnector('chatgpt');
  } else {
    remoteGatewayClient.onKeepaliveAlarm(alarm.name);
  }
});

chrome.tabs?.onUpdated?.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.url) return;
  if (tab.url.startsWith('https://claude.ai/')) {
    void maybeAutoSyncConnector('claude');
  } else if (tab.url.startsWith('https://chatgpt.com/') || tab.url.startsWith('https://chat.openai.com/')) {
    void maybeAutoSyncConnector('chatgpt');
  }
});

async function handleLocalIndexedDbMemoryRequest(
  action: string,
  payload: Record<string, unknown>,
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: { code: ErrorCode; message: string } }> {
  try {
    switch (action) {
      case 'memory_overview':
        return { ok: true, payload: (await extensionMemoryRepo.getMemoryOverview()) as unknown as Record<string, unknown> };
      case 'memory_save_feedback': {
        const res = await extensionMemoryRepo.saveUserFeedback({
          taskCategory: String(payload.taskCategory ?? 'writing'),
          originalContent: typeof payload.originalContent === 'string' ? payload.originalContent : undefined,
          revisedContent: String(payload.revisedContent ?? ''),
        });
        return { ok: true, payload: res as unknown as Record<string, unknown> };
      }
      case 'memory_update': {
        const updated = await extensionMemoryRepo.updateMemory({
          id: String(payload.id ?? ''),
          content: typeof payload.content === 'string' ? payload.content : undefined,
          approvalStatus:
            payload.approvalStatus === 'approved' || payload.approvalStatus === 'rejected' || payload.approvalStatus === 'pending'
              ? payload.approvalStatus
              : undefined,
        });
        return { ok: true, payload: { memory: updated } };
      }
      case 'memory_delete':
        await extensionMemoryRepo.deleteMemory(String(payload.id ?? ''));
        return { ok: true, payload: { deleted: true } };
      case 'example_update': {
        const example = await extensionMemoryRepo.updateStyleExample({
          id: String(payload.id ?? ''),
          approvalStatus:
            payload.approvalStatus === 'approved' || payload.approvalStatus === 'rejected'
              ? payload.approvalStatus
              : 'pending',
        });
        return { ok: true, payload: { example } };
      }
      case 'example_delete':
        await extensionMemoryRepo.deleteStyleExample(String(payload.id ?? ''));
        return { ok: true, payload: { deleted: true } };
      case 'profile_upsert': {
        const profile = await extensionMemoryRepo.upsertUserProfile({
          displayName: payload.displayName as string | null | undefined,
          professionalBackground: payload.professionalBackground as string | null | undefined,
          writingStyle: payload.writingStyle as string | null | undefined,
          tone: payload.tone as string | null | undefined,
          formattingPreferences: payload.formattingPreferences as string | null | undefined,
        });
        return { ok: true, payload: { profile } };
      }
      case 'profile_delete':
        await extensionMemoryRepo.deleteUserProfile();
        return { ok: true, payload: { deleted: true } };
      case 'context_list': {
        const parsed = SearchContextInputSchema.safeParse(payload);
        const snapshots = await extensionMemoryRepo.searchContextSnapshots(
          parsed.success ? parsed.data : {},
        );
        return { ok: true, payload: { snapshots } };
      }
      case 'context_save': {
        const parsed = SaveContextSnapshotInputSchema.safeParse(payload);
        if (!parsed.success) {
          return { ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid context snapshot payload' } };
        }
        const snapshot = await extensionMemoryRepo.saveContextSnapshot(parsed.data);
        return { ok: true, payload: { snapshot } };
      }
      case 'context_import': {
        const items = Array.isArray(payload.items) ? payload.items : [];
        const valid = items
          .map((raw) => SaveContextSnapshotInputSchema.safeParse(raw))
          .filter((r): r is { success: true; data: ReturnType<typeof SaveContextSnapshotInputSchema.parse> } => r.success)
          .map((r) => r.data);
        const result = await extensionMemoryRepo.importContextSnapshots(valid);
        return { ok: true, payload: result };
      }
      case 'context_delete':
        await extensionMemoryRepo.deleteContextSnapshot(String(payload.id ?? ''));
        return { ok: true, payload: { deleted: true } };
      default:
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: `Unsupported memory action: ${action}` } };
    }
  } catch (err) {
    if (err instanceof WebBridgeError) {
      return { ok: false, error: { code: err.code, message: err.message } };
    }
    return { ok: false, error: { code: 'DATABASE_ERROR', message: err instanceof Error ? err.message : 'Memory error' } };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendReply) => {
  // Content-script edit-capture message: permitted only from matching extension ID on allowed site origins.
  if (message?.type === 'capture_edit_feedback' && sender.id === chrome.runtime.id && sender.tab?.url) {
    const tabUrl = sender.tab.url;
    void ensureSiteAccess(tabUrl).then((access) => {
      if (!access.ok) {
        sendReply({
          ok: false,
          error: { code: 'PERMISSION_DENIED', message: access.message },
        });
        return;
      }
      const originalContent =
        typeof message.originalContent === 'string' ? message.originalContent.trim() : '';
      const revisedContent =
        typeof message.revisedContent === 'string' ? message.revisedContent.trim() : '';
      const taskCategory =
        typeof message.taskCategory === 'string' && message.taskCategory.trim()
          ? message.taskCategory.trim()
          : 'writing';
      if (
        !originalContent ||
        !revisedContent ||
        originalContent === revisedContent ||
        originalContent.length > 10_000 ||
        revisedContent.length > 10_000
      ) {
        sendReply({
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: 'Invalid edit feedback payload' },
        });
        return;
      }
      if (connectionManager.getStatus().authenticated) {
        void connectionManager
          .forwardClientRequest('memory_save_feedback', {
            taskCategory,
            originalContent,
            revisedContent,
          })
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
      } else {
        void handleLocalIndexedDbMemoryRequest('memory_save_feedback', {
          taskCategory,
          originalContent,
          revisedContent,
        }).then((res) => sendReply(res));
      }
    });
    return true;
  }

  // Security boundary: only accept privileged extension UI messages from extension-origin pages,
  // never from content scripts running in http/https webpages.
  const extensionOriginPrefix = chrome.runtime.getURL('');
  const isTrustedExtensionUi =
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(extensionOriginPrefix);
  if (!isTrustedExtensionUi) {
    return false;
  }

  if (message?.type === 'get_site_permissions') {
    void loadSitePermissions().then(() => {
      sendReply({ ok: true, config: sitePermissions.getConfig() });
    });
    return true;
  }

  if (message?.type === 'set_site_permission') {
    const pattern = typeof message.pattern === 'string' ? message.pattern : '';
    const decision = message.decision === 'allow' || message.decision === 'block' ? message.decision : null;
    if (!pattern || !decision) {
      sendReply({ ok: false, error: 'Invalid site permission rule' });
      return true;
    }
    void loadSitePermissions()
      .then(async () => {
        const next = sitePermissions.setRule(pattern, decision);
        await saveSitePermissions(next);
        sendReply({ ok: true, config: next });
      })
      .catch((err) => {
        sendReply({ ok: false, error: err instanceof Error ? err.message : 'Invalid site pattern' });
      });
    return true;
  }

  if (message?.type === 'remove_site_permission') {
    const pattern = typeof message.pattern === 'string' ? message.pattern : '';
    void loadSitePermissions().then(async () => {
      const next = sitePermissions.removeRule(pattern);
      await saveSitePermissions(next);
      sendReply({ ok: true, config: next });
    });
    return true;
  }

  if (message?.type === 'set_site_default_policy') {
    const policy =
      message.defaultPolicy === 'prompt_or_block' || message.defaultPolicy === 'allow_explicit_only'
        ? message.defaultPolicy
        : null;
    if (!policy) {
      sendReply({ ok: false, error: 'Invalid default policy' });
      return true;
    }
    void loadSitePermissions().then(async () => {
      const next = sitePermissions.setDefaultPolicy(policy);
      await saveSitePermissions(next);
      sendReply({ ok: true, config: next });
    });
    return true;
  }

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

  if (message?.type === 'remote_gateway_status') {
    sendReply(remoteGatewayClient.getStatus());
    return true;
  }

  if (message?.type === 'remote_gateway_pair') {
    const gatewayUrl = typeof message.gatewayUrl === 'string' ? message.gatewayUrl : '';
    const deviceName = typeof message.deviceName === 'string' ? message.deviceName : undefined;
    void remoteGatewayClient
      .pairAndConnect(gatewayUrl, deviceName)
      .then((binding) => sendReply({ ok: true, binding }))
      .catch((err) =>
        sendReply({ ok: false, error: err instanceof Error ? err.message : 'Pairing failed' }),
      );
    return true;
  }

  if (message?.type === 'remote_gateway_unpair') {
    void remoteGatewayClient.unpair().then(() => sendReply({ ok: true }));
    return true;
  }

  if (message?.type === 'remote_gateway_reconnect') {
    void remoteGatewayClient.connect().then(() => sendReply({ ok: true }));
    return true;
  }

  if (message?.type === 'get_connector_sync_status') {
    void chrome.storage.local.get(['connectorSyncStatus', 'autoSyncEnabled']).then((stored) => {
      sendReply({
        ok: true,
        status: stored.connectorSyncStatus ?? {},
        autoSyncEnabled: stored.autoSyncEnabled !== false,
      });
    });
    return true;
  }

  if (message?.type === 'set_auto_sync') {
    const enabled = Boolean(message.enabled);
    void chrome.storage.local.set({ autoSyncEnabled: enabled }).then(() => {
      sendReply({ ok: true, autoSyncEnabled: enabled });
    });
    return true;
  }

  if (message?.type === 'sync_context_connector') {
    const connectorId = message.connectorId === 'claude' || message.connectorId === 'chatgpt'
      ? (message.connectorId as ContextConnectorId)
      : null;
    if (!connectorId) {
      sendReply({ ok: false, error: 'Unsupported connector ID' });
      return true;
    }
    const offset = typeof message.offset === 'number' && message.offset >= 0 ? message.offset : 0;
    void runConnectorSync(connectorId, offset)
      .then((res) => {
        sendReply({ ok: true, connectorId, ...res });
      })
      .catch((err) => {
        sendReply({
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to sync connector',
        });
      });
    return true;
  }

  if (message?.type === 'import_context_export') {
    const rawText = typeof message.rawText === 'string' ? message.rawText : '';
    void (async () => {
      try {
        const parsedJson: unknown = JSON.parse(rawText);
        const { source, items } = autoParseConversationExport(parsedJson);
        if (items.length === 0) {
          sendReply({ ok: false, error: 'No ChatGPT or Claude conversations found in JSON file.' });
          return;
        }
        const counts = await persistSyncedContextItems(items);
        const stored = await chrome.storage.local.get(['connectorSyncStatus']);
        const prev = (stored.connectorSyncStatus as Record<string, unknown>) ?? {};
        const nextStatus = {
          ...prev,
          [source]: {
            lastSyncedAt: new Date().toISOString(),
            totalSynced: items.length,
            imported: counts?.imported ?? items.length,
            updated: counts?.updated ?? 0,
          },
        };
        await chrome.storage.local.set({ connectorSyncStatus: nextStatus });
        sendReply({ ok: true, source, total: items.length, ...counts, status: nextStatus });
      } catch (err) {
        sendReply({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid JSON export file',
        });
      }
    })();
    return true;
  }

  if (message?.type === 'bridge_memory_request') {
    const parsedAction = ClientMemoryActionSchema.safeParse(message.action);
    if (!parsedAction.success) {
      sendReply({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid memory action' } });
      return true;
    }
    const payload = (message.payload as Record<string, unknown>) ?? {};
    if (connectionManager.getStatus().authenticated) {
      void connectionManager
        .forwardClientRequest(parsedAction.data, payload)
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
    } else {
      void handleLocalIndexedDbMemoryRequest(parsedAction.data, payload).then((res) =>
        sendReply(res),
      );
    }
    return true;
  }

  return false;
});

void connectionManager.connect();
void remoteGatewayClient.init();
