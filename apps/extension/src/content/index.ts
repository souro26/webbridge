import type { ErrorCode, SemanticElement } from '@webbridge/shared';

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

function extractSemanticElements(): SemanticElement[] {
  const candidates = document.querySelectorAll(
    'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]',
  );

  const elements: SemanticElement[] = [];
  for (const el of candidates) {
    if (elements.length >= 100) break;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;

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

function isSensitiveSubmission(el: Element): boolean {
  const isSubmitControl =
    (el instanceof HTMLButtonElement && el.type === 'submit') ||
    (el instanceof HTMLInputElement && el.type === 'submit');
  const text = `${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''}`.toLowerCase();
  const sensitiveWords = /\b(submit|pay|purchase|checkout|delete|remove|confirm purchase|place order)\b/;
  return isSubmitControl || sensitiveWords.test(text);
}

function contentError(code: ErrorCode, message: string) {
  return { ok: false as const, code, message };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'webbridge_ping_content') {
    sendResponse({ ok: true, url: window.location.href });
    return true;
  }

  if (message?.type === 'webbridge_get_page') {
    const maxLength = typeof message.maxLength === 'number' ? message.maxLength : 50_000;
    const rawText = document.body?.innerText ?? '';
    const text = rawText.slice(0, maxLength);
    const html = message.includeHtml
      ? (document.documentElement?.outerHTML ?? '').slice(0, maxLength)
      : undefined;
    const elements = message.includeElements !== false ? extractSemanticElements() : undefined;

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

  if (message?.type === 'webbridge_click') {
    const { element, resolvedSelector, elementId } = resolveElement({
      elementId: message.elementId,
      selector: message.selector,
      text: message.text,
    });

    if (!element || !(element instanceof HTMLElement)) {
      sendResponse(
        contentError('ELEMENT_NOT_FOUND', `No clickable element found for "${resolvedSelector}"`),
      );
      return true;
    }

    if (isSensitiveSubmission(element) && !message.confirmed) {
      sendResponse(
        contentError(
          'CONFIRMATION_REQUIRED',
          'Sensitive form submission or irreversible action requires confirmed: true',
        ),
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
      elementId: message.elementId,
      selector: message.selector,
      label: message.label,
    });

    if (!element || !(element instanceof HTMLElement)) {
      sendResponse(
        contentError('ELEMENT_NOT_FOUND', `No input element found for "${resolvedSelector}"`),
      );
      return true;
    }

    if (element instanceof HTMLInputElement && element.type.toLowerCase() === 'password') {
      sendResponse(
        contentError('SENSITIVE_FIELD_BLOCKED', 'Typing into password fields is blocked for security'),
      );
      return true;
    }

    const text = String(message.text ?? '');
    const clearFirst = Boolean(message.clearFirst);

    element.focus();
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const nextValue = clearFirst ? text : `${element.value}${text}`;
      element.value = nextValue;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (element.isContentEditable) {
      const nextValue = clearFirst ? text : `${element.textContent ?? ''}${text}`;
      element.textContent = nextValue;
      element.dispatchEvent(new Event('input', { bubbles: true }));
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
});
