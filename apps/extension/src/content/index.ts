import type { ErrorCode, SemanticElement } from '@webbridge/shared';
import {
  classifySensitiveField,
  parseBooleanControlValue,
  setNativeInputValue,
} from './elementSecurity';

const LISTENER_GUARD_KEY = '__webbridgeContentScriptRegistered';

let nextElementCounter = 1;

function ensureWebBridgeId(el: Element): string {
  const existing = el.getAttribute('data-webbridge-id');
  if (existing) return existing;
  const id = `wb-${nextElementCounter++}`;
  el.setAttribute('data-webbridge-id', id);
  return id;
}

function getAccessibleLabel(el: Element): string | undefined {
  const aria = el.getAttribute('aria-label')?.trim();
  if (aria) return aria;

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    if (el.id) {
      const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      const labelText = label?.textContent?.trim();
      if (labelText) return labelText;
    }
    const parentLabel = el.closest('label')?.textContent?.trim();
    if (parentLabel) return parentLabel;
    if ('placeholder' in el && el.placeholder) return el.placeholder.trim();
    if (el.name) return el.name.trim();
  }

  return undefined;
}

function isElementVisible(el: Element): boolean {
  if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'hidden') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') {
    return false;
  }
  if (style.opacity !== '' && Number.parseFloat(style.opacity) === 0) {
    return false;
  }
  return true;
}

const HTML_BLOCKED_SELECTOR =
  'script, style, noscript, template, iframe, input[type="hidden"], [hidden], [aria-hidden="true"]';

function isCssHiddenElement(el: Element): boolean {
  if (el.matches(HTML_BLOCKED_SELECTOR)) return true;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return true;
  if (style.opacity !== '' && Number.parseFloat(style.opacity) === 0) return true;
  return false;
}

function pruneInvisibleClonedNodes(liveNode: Element, clonedNode: Element): void {
  const liveChildren = Array.from(liveNode.children);
  const clonedChildren = Array.from(clonedNode.children);
  for (let i = liveChildren.length - 1; i >= 0; i -= 1) {
    const liveChild = liveChildren[i];
    const clonedChild = clonedChildren[i];
    if (!liveChild || !clonedChild) continue;
    if (isCssHiddenElement(liveChild)) {
      clonedChild.remove();
    } else {
      pruneInvisibleClonedNodes(liveChild, clonedChild);
    }
  }
}

function sanitizeHtmlSubtree(root: Element): string {
  if (isCssHiddenElement(root)) {
    return '';
  }

  const clone = root.cloneNode(true) as Element;
  pruneInvisibleClonedNodes(root, clone);

  // Strip all HTML comments
  const commentWalker = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
  const comments: Node[] = [];
  let current = commentWalker.nextNode();
  while (current) {
    comments.push(current);
    current = commentWalker.nextNode();
  }
  for (const comment of comments) {
    comment.parentNode?.removeChild(comment);
  }

  const allNodes = [clone, ...Array.from(clone.querySelectorAll('*'))];
  for (const node of allNodes) {
    if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement) {
      node.removeAttribute('value');
    }
    if (node instanceof HTMLTextAreaElement) {
      node.removeAttribute('value');
      node.textContent = '';
    }
    if (node instanceof HTMLOptionElement) {
      node.removeAttribute('selected');
    }

    for (const attr of Array.from(node.attributes)) {
      const nameLower = attr.name.toLowerCase();
      if (nameLower.startsWith('on') || nameLower.startsWith('data-')) {
        node.removeAttribute(attr.name);
        continue;
      }
      if ((nameLower === 'href' || nameLower === 'src') && /^\s*(javascript|data):/i.test(attr.value)) {
        node.removeAttribute(attr.name);
      }
    }
  }

  return clone.outerHTML;
}

function extractSemanticElements(root: ParentNode = document): SemanticElement[] {
  const interactiveSelector =
    'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]';
  const candidates: Element[] = [];
  if (root instanceof Element && root.matches(interactiveSelector)) {
    candidates.push(root);
  }
  candidates.push(...Array.from(root.querySelectorAll(interactiveSelector)));

  const elements: SemanticElement[] = [];
  for (const el of candidates) {
    if (elements.length >= 100) break;
    if (!isElementVisible(el)) continue;

    const elementId = ensureWebBridgeId(el);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') ?? undefined;
    const text = el.textContent?.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined;
    const label = getAccessibleLabel(el);
    const type = el instanceof HTMLInputElement || el instanceof HTMLButtonElement ? el.type : undefined;
    const disabled =
      el instanceof HTMLButtonElement ||
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement
        ? el.disabled
        : undefined;

    elements.push({
      elementId,
      tag,
      ...(role ? { role } : {}),
      ...(text ? { text } : {}),
      ...(label ? { label } : {}),
      ...(type ? { type } : {}),
      selector: `[data-webbridge-id="${elementId}"]`,
      ...(disabled !== undefined ? { disabled } : {}),
    });
  }

  return elements;
}

function resolveElement(params: {
  elementId?: string;
  selector?: string;
  text?: string;
  label?: string;
}): { element: Element | null; resolvedSelector: string; elementId?: string } {
  if (params.elementId) {
    const sel = `[data-webbridge-id="${CSS.escape(params.elementId)}"]`;
    return {
      element: document.querySelector(sel),
      resolvedSelector: sel,
      elementId: params.elementId,
    };
  }

  if (params.selector) {
    return {
      element: document.querySelector(params.selector),
      resolvedSelector: params.selector,
    };
  }

  const targetText = (params.text ?? params.label)?.trim().toLowerCase();
  if (targetText) {
    const interactive = document.querySelectorAll(
      'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]',
    );
    for (const el of interactive) {
      const label = getAccessibleLabel(el)?.toLowerCase();
      const text = el.textContent?.replace(/\s+/g, ' ').trim().toLowerCase();
      if (label === targetText || text === targetText || label?.includes(targetText) || text?.includes(targetText)) {
        const id = ensureWebBridgeId(el);
        return {
          element: el,
          resolvedSelector: `[data-webbridge-id="${id}"]`,
          elementId: id,
        };
      }
    }
  }

  return {
    element: null,
    resolvedSelector: params.selector ?? params.elementId ?? params.text ?? params.label ?? '',
  };
}

function isControlDisabled(el: HTMLElement): boolean {
  if (el.getAttribute('aria-disabled') === 'true') return true;
  if (
    el instanceof HTMLButtonElement ||
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement
  ) {
    return el.disabled;
  }
  return false;
}

function contentError(code: ErrorCode, message: string, extra?: Record<string, unknown>) {
  return { ok: false as const, code, message, ...(extra ?? {}) };
}

function handleContentMessage(
  message: Record<string, unknown>,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean {
  if (message?.type === 'webbridge_ping_content') {
    sendResponse({ ok: true, url: window.location.href });
    return true;
  }

  if (message?.type === 'webbridge_get_page') {
    const maxLength = typeof message.maxLength === 'number' ? message.maxLength : 50_000;
    const scopeSelector = typeof message.selector === 'string' ? message.selector : undefined;

    let scopeRoot: Element | null = document.body;
    if (scopeSelector) {
      try {
        scopeRoot = document.querySelector(scopeSelector);
      } catch {
        sendResponse(
          contentError('VALIDATION_ERROR', `Invalid CSS selector "${scopeSelector}"`),
        );
        return true;
      }
      if (!scopeRoot) {
        sendResponse(
          contentError('ELEMENT_NOT_FOUND', `No element found matching selector "${scopeSelector}"`),
        );
        return true;
      }
    }

    const rawText =
      scopeRoot instanceof HTMLElement
        ? scopeRoot.innerText
        : (scopeRoot?.textContent ?? '');
    const text = rawText.slice(0, maxLength);
    const html = message.includeHtml
      ? sanitizeHtmlSubtree(scopeRoot ?? document.documentElement).slice(0, maxLength)
      : undefined;
    const elements =
      message.includeElements !== false
        ? extractSemanticElements(scopeSelector ? scopeRoot : document)
        : undefined;

    sendResponse({
      ok: true,
      url: window.location.href,
      title: document.title ?? '',
      text,
      ...(html !== undefined ? { html } : {}),
      ...(elements !== undefined ? { elements } : {}),
      extractedAt: new Date().toISOString(),
    });
    return true;
  }

  if (message?.type === 'webbridge_get_dpr') {
    sendResponse({
      ok: true,
      devicePixelRatio: window.devicePixelRatio || 1,
    });
    return true;
  }

  if (message?.type === 'webbridge_measure_region') {
    const { element, resolvedSelector } = resolveElement({
      elementId: typeof message.elementId === 'string' ? message.elementId : undefined,
      selector: typeof message.selector === 'string' ? message.selector : undefined,
    });
    if (!element || !(element instanceof HTMLElement)) {
      sendResponse(
        contentError('ELEMENT_NOT_FOUND', `No element found for "${resolvedSelector}"`),
      );
      return true;
    }
    element.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    const width = Math.max(0, right - x);
    const height = Math.max(0, bottom - y);
    if (width <= 0 || height <= 0) {
      sendResponse(
        contentError('VALIDATION_ERROR', `Target element "${resolvedSelector}" has zero visible size`),
      );
      return true;
    }
    sendResponse({
      ok: true,
      rect: { x, y, width, height },
      devicePixelRatio: window.devicePixelRatio || 1,
    });
    return true;
  }

  if (message?.type === 'webbridge_click') {
    const { element, resolvedSelector, elementId } = resolveElement({
      elementId: typeof message.elementId === 'string' ? message.elementId : undefined,
      selector: typeof message.selector === 'string' ? message.selector : undefined,
      text: typeof message.text === 'string' ? message.text : undefined,
    });

    if (!element || !(element instanceof HTMLElement)) {
      sendResponse(
        contentError('ELEMENT_NOT_FOUND', `No clickable element found for "${resolvedSelector}"`),
      );
      return true;
    }

    if (isControlDisabled(element)) {
      sendResponse(
        contentError('VALIDATION_ERROR', `Target element "${resolvedSelector}" is disabled`),
      );
      return true;
    }

    element.scrollIntoView({ block: 'center', behavior: 'instant' });
    element.click();

    sendResponse({
      ok: true,
      selector: resolvedSelector,
      ...(elementId ? { elementId } : {}),
      clicked: true,
    });
    return true;
  }

  if (message?.type === 'webbridge_type') {
    const { element, resolvedSelector, elementId } = resolveElement({
      elementId: typeof message.elementId === 'string' ? message.elementId : undefined,
      selector: typeof message.selector === 'string' ? message.selector : undefined,
      label: typeof message.label === 'string' ? message.label : undefined,
    });

    if (!element || !(element instanceof HTMLElement)) {
      sendResponse(
        contentError('ELEMENT_NOT_FOUND', `No input element found for "${resolvedSelector}"`),
      );
      return true;
    }

    if (isControlDisabled(element)) {
      sendResponse(
        contentError('VALIDATION_ERROR', `Target input "${resolvedSelector}" is disabled`),
      );
      return true;
    }

    if (
      (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
      element.readOnly
    ) {
      sendResponse(
        contentError('VALIDATION_ERROR', `Target input "${resolvedSelector}" is read-only`),
      );
      return true;
    }

    const fieldCheck = classifySensitiveField(element);
    if (fieldCheck.blocked) {
      sendResponse(
        contentError(
          'SENSITIVE_FIELD_BLOCKED',
          fieldCheck.reason ?? 'Typing into sensitive fields is blocked for security',
        ),
      );
      return true;
    }

    const text = String(message.text ?? '');
    const clearFirst = Boolean(message.clearFirst);

    element.focus();

    if (element instanceof HTMLInputElement && element.type.toLowerCase() === 'checkbox') {
      const desired = parseBooleanControlValue(text);
      if (desired === null) {
        sendResponse(
          contentError(
            'VALIDATION_ERROR',
            `Checkbox "${resolvedSelector}" expects a boolean-like value (true/false, checked/unchecked, on/off)`,
          ),
        );
        return true;
      }
      if (element.checked !== desired) {
        element.click();
      }
      if (element.checked !== desired) {
        sendResponse(
          contentError(
            'EXTENSION_ERROR',
            `Failed to set checkbox "${resolvedSelector}" to ${String(desired)}`,
          ),
        );
        return true;
      }
      sendResponse({
        ok: true,
        selector: resolvedSelector,
        ...(elementId ? { elementId } : {}),
        typed: true,
        characterCount: text.length,
      });
      return true;
    }

    if (element instanceof HTMLInputElement && element.type.toLowerCase() === 'radio') {
      const desired = parseBooleanControlValue(text);
      if (desired === false) {
        sendResponse(
          contentError(
            'VALIDATION_ERROR',
            `Radio button "${resolvedSelector}" cannot be deselected directly; select another option instead`,
          ),
        );
        return true;
      }
      if (!element.checked) {
        element.click();
      }
      if (!element.checked) {
        sendResponse(
          contentError(
            'EXTENSION_ERROR',
            `Failed to select radio button "${resolvedSelector}"`,
          ),
        );
        return true;
      }
      sendResponse({
        ok: true,
        selector: resolvedSelector,
        ...(elementId ? { elementId } : {}),
        typed: true,
        characterCount: text.length,
      });
      return true;
    }

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const nextValue = clearFirst ? text : `${element.value}${text}`;
      setNativeInputValue(element, nextValue);
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));

      if (element.value !== nextValue) {
        sendResponse(
          contentError(
            'EXTENSION_ERROR',
            `Target input "${resolvedSelector}" did not retain the expected value`,
          ),
        );
        return true;
      }
    } else if (element.isContentEditable) {
      const nextValue = clearFirst ? text : `${element.textContent ?? ''}${text}`;
      element.textContent = nextValue;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      if (element.textContent !== nextValue) {
        sendResponse(
          contentError(
            'EXTENSION_ERROR',
            `Target editable element "${resolvedSelector}" did not retain the expected content`,
          ),
        );
        return true;
      }
    } else {
      sendResponse(
        contentError('VALIDATION_ERROR', `Target element "${resolvedSelector}" is not editable`),
      );
      return true;
    }

    sendResponse({
      ok: true,
      selector: resolvedSelector,
      ...(elementId ? { elementId } : {}),
      typed: true,
      characterCount: text.length,
    });
    return true;
  }

  return false;
}

function getEditableValue(el: Element): string {
  if (el instanceof HTMLTextAreaElement) {
    return el.value;
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return el.innerText || el.textContent || '';
  }
  return '';
}

function inferTaskCategoryFromHost(): string {
  const host = window.location.hostname.toLowerCase();
  if (host.includes('mail.google') || host.includes('outlook') || host.includes('slack')) {
    return 'email';
  }
  if (host.includes('github') || host.includes('gitlab')) {
    return 'coding';
  }
  return 'writing';
}

function showEditCaptureToast(originalContent: string, revisedContent: string): void {
  const existing = document.getElementById('webbridge-edit-toast-host');
  existing?.remove();

  const host = document.createElement('div');
  host.id = 'webbridge-edit-toast-host';
  const shadow = host.attachShadow({ mode: 'open' });

  const container = document.createElement('div');
  container.style.cssText =
    'position:fixed;bottom:16px;right:16px;z-index:2147483647;background:#111827;color:#f9fafb;' +
    'padding:10px 14px;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.28);' +
    'font:13px/1.4 system-ui,-apple-system,sans-serif;display:flex;align-items:center;gap:10px;max-width:360px;';

  const label = document.createElement('span');
  label.textContent = 'WebBridge: Save this edit to Style Memory?';

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.textContent = 'Save';
  saveBtn.style.cssText =
    'background:#2563eb;color:#fff;border:none;border-radius:5px;padding:4px 10px;cursor:pointer;font-weight:600;';

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.textContent = 'Dismiss';
  dismissBtn.style.cssText =
    'background:transparent;color:#9ca3af;border:1px solid #374151;border-radius:5px;padding:4px 8px;cursor:pointer;';

  const timer = window.setTimeout(() => host.remove(), 15_000);

  dismissBtn.addEventListener('click', () => {
    window.clearTimeout(timer);
    host.remove();
  });

  saveBtn.addEventListener('click', () => {
    window.clearTimeout(timer);
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';
    chrome.runtime.sendMessage(
      {
        type: 'capture_edit_feedback',
        taskCategory: inferTaskCategoryFromHost(),
        originalContent,
        revisedContent,
      },
      (reply?: { ok?: boolean; error?: { message?: string } }) => {
        if (reply?.ok) {
          label.textContent = 'Saved for review in WebBridge Memory.';
          saveBtn.remove();
          dismissBtn.textContent = 'Close';
          window.setTimeout(() => host.remove(), 3_000);
        } else {
          label.textContent = reply?.error?.message ?? 'Could not save edit.';
          saveBtn.remove();
          dismissBtn.textContent = 'Close';
        }
      },
    );
  });

  container.append(label, saveBtn, dismissBtn);
  shadow.appendChild(container);
  document.documentElement.appendChild(host);
}

function registerEditCaptureObserver(): void {
  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
    return;
  }
  const initialDrafts = new WeakMap<Element, string>();

  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLElement && target.isContentEditable)) {
        return;
      }
      if (classifySensitiveField(target).blocked) {
        return;
      }
      const value = getEditableValue(target).trim();
      if (value.length >= 40 && !initialDrafts.has(target)) {
        initialDrafts.set(target, value);
      }
    },
    true,
  );

  document.addEventListener(
    'focusout',
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const original = initialDrafts.get(target);
      if (!original) return;
      initialDrafts.delete(target);

      const revised = getEditableValue(target).trim();
      if (revised.length < 30 || revised === original) {
        return;
      }
      if (Math.abs(revised.length - original.length) < 6 && revised.slice(0, 24) === original.slice(0, 24)) {
        return;
      }
      showEditCaptureToast(original, revised);
    },
    true,
  );
}

const globalGuard = globalThis as Record<string, unknown>;
if (!globalGuard[LISTENER_GUARD_KEY]) {
  globalGuard[LISTENER_GUARD_KEY] = true;
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) =>
    handleContentMessage(
      (message ?? {}) as Record<string, unknown>,
      sender,
      sendResponse,
    ),
  );
  registerEditCaptureObserver();
}
