export interface SensitiveActionClassification {
  sensitive: boolean;
  consequences: string[];
  targetDescription: string;
}

export interface SensitiveFieldClassification {
  blocked: boolean;
  reason?: string;
  category?: string;
}

const SENSITIVE_ACTION_RULES: Array<{ pattern: RegExp; consequence: string }> = [
  {
    pattern: /\b(pay|purchase|checkout|buy|place order|complete order|subscribe|donate|transfer|wire|confirm payment)\b/i,
    consequence: 'Initiates a payment, purchase, or financial transaction',
  },
  {
    pattern: /\b(delete|remove|destroy|erase|revoke|deactivate|close account|terminate|purge|clear all)\b/i,
    consequence: 'Deletes data or removes access',
  },
  {
    pattern: /\b(send|reply|forward|post message|send email|send message)\b/i,
    consequence: 'Sends an email or message',
  },
  {
    pattern: /\b(publish|post|share publicly|deploy|release|merge|broadcast)\b/i,
    consequence: 'Publishes or shares content externally',
  },
  {
    pattern: /\b(grant|authorize|change password|2fa|mfa|permission|invite|disconnect|unlink|admin)\b/i,
    consequence: 'Changes account security or permissions',
  },
  {
    pattern: /\b(submit|confirm|finalize|accept terms|sign)\b/i,
    consequence: 'Submits a form or confirms an irreversible action',
  },
];

export function classifySensitiveClickTarget(
  el: Element,
  visited: Set<Element> = new Set(),
): SensitiveActionClassification {
  if (visited.has(el)) {
    return {
      sensitive: false,
      consequences: [],
      targetDescription: `<${el.tagName.toLowerCase()}>`,
    };
  }
  visited.add(el);

  const tag = el.tagName.toLowerCase();
  const type =
    el instanceof HTMLButtonElement || el instanceof HTMLInputElement
      ? (el.type ?? '').toLowerCase()
      : '';
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  const ariaLabel = el.getAttribute('aria-label')?.trim() ?? '';
  const title = el.getAttribute('title')?.trim() ?? '';
  const name = el.getAttribute('name')?.trim() ?? '';
  const value = el instanceof HTMLInputElement ? el.value.trim() : '';
  const dataAction = el.getAttribute('data-action')?.trim() ?? '';

  const combinedText = [text, ariaLabel, title, name, value, dataAction]
    .filter(Boolean)
    .join(' ');

  const consequences: string[] = [];

  const isSubmitControl =
    (tag === 'button' && (type === 'submit' || (type === '' && el.closest('form') !== null))) ||
    (tag === 'input' && type === 'submit');

  if (isSubmitControl) {
    consequences.push('Submits a form');
  }

  for (const rule of SENSITIVE_ACTION_RULES) {
    if (rule.pattern.test(combinedText)) {
      if (!consequences.includes(rule.consequence)) {
        consequences.push(rule.consequence);
      }
    }
  }

  let controlDescription: string | undefined;
  if (el instanceof HTMLLabelElement && el.control) {
    const controlClassification = classifySensitiveClickTarget(el.control, visited);
    for (const c of controlClassification.consequences) {
      if (!consequences.includes(c)) {
        consequences.push(c);
      }
    }
    if (controlClassification.sensitive) {
      controlDescription = controlClassification.targetDescription;
    }
  }

  const sensitive = consequences.length > 0;
  const label = text || ariaLabel || value || title || name || tag;
  const baseDesc = `<${tag}${type ? ` type="${type}"` : ''}> "${label.slice(0, 80)}"`;
  const targetDescription = controlDescription ? `${baseDesc} -> ${controlDescription}` : baseDesc;

  return {
    sensitive,
    consequences,
    targetDescription,
  };
}

function getFieldMetadataString(el: Element): string {
  const parts: string[] = [];
  const attrs = ['name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'data-testid'];
  for (const attr of attrs) {
    const v = el.getAttribute(attr);
    if (v) parts.push(v);
  }

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    if (el.id) {
      const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label?.textContent) parts.push(label.textContent);
    }
    const parentLabel = el.closest('label');
    if (parentLabel?.textContent) parts.push(parentLabel.textContent);
  }

  const ariaLabelledBy = el.getAttribute('aria-labelledby');
  if (ariaLabelledBy) {
    for (const refId of ariaLabelledBy.split(/\s+/)) {
      const refEl = document.getElementById(refId);
      if (refEl?.textContent) parts.push(refEl.textContent);
    }
  }

  // Bounded nearby-text detection: immediate previous sibling or compact parent container only.
  const prevSiblingText = el.previousElementSibling?.textContent?.replace(/\s+/g, ' ').trim();
  if (prevSiblingText && prevSiblingText.length <= 120) {
    parts.push(prevSiblingText);
  }

  const parent = el.parentElement;
  if (parent && parent !== document.body && parent !== document.documentElement) {
    const parentText = parent.textContent?.replace(/\s+/g, ' ').trim();
    if (parentText && parentText.length <= 120) {
      parts.push(parentText);
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

const SENSITIVE_AUTOCOMPLETE_VALUES = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
]);

const SENSITIVE_FIELD_PATTERNS: Array<{ pattern: RegExp; category: string; reason: string }> = [
  {
    pattern: /\b(pass(word|phrase|code)?|pwd)\b/i,
    category: 'password',
    reason: 'Typing into password fields is blocked for security',
  },
  {
    pattern: /\b(otp|one[- ]?time[- ]?(code|password)|2fa|mfa|totp|verification[- ]?code|auth(entication)?[- ]?code|pin[- ]?code)\b/i,
    category: 'otp',
    reason: 'Typing into OTP or authentication code fields is blocked for security',
  },
  {
    pattern: /\b(cvv|cvc|csc|card[- ]?security[- ]?code|security[- ]?code)\b/i,
    category: 'cvv',
    reason: 'Typing into card security code (CVV/CVC) fields is blocked for security',
  },
  {
    pattern: /\b(card[- ]?number|credit[- ]?card|debit[- ]?card|cc[- _]?num(ber)?|cardnumber|cc[- _]?exp|expir(y|ation)[- ]?date)\b/i,
    category: 'payment_card',
    reason: 'Typing into payment card fields is blocked for security',
  },
  {
    pattern: /\b(routing[- ]?number|bank[- ]?account|account[- ]?number|iban|swift|bic|sort[- ]?code|bank[- ]?(pin|password))\b/i,
    category: 'bank_credential',
    reason: 'Typing into bank account or financial credential fields is blocked for security',
  },
  {
    pattern: /\b(ssn|social[- ]?security|tax[- ]?id|ein|tin[- ]?(number|no|id)|passport[- ]?(number|no)?|driver'?s?[- ]?licen[cs]e|national[- ]?id)\b/i,
    category: 'sensitive_identifier',
    reason: 'Typing into sensitive personal identifier fields is blocked for security',
  },
];

export function classifySensitiveField(el: Element): SensitiveFieldClassification {
  if (el instanceof HTMLInputElement) {
    const inputType = (el.type ?? 'text').toLowerCase();
    if (inputType === 'password') {
      return {
        blocked: true,
        category: 'password',
        reason: 'Typing into password fields is blocked for security',
      };
    }
    if (inputType === 'hidden') {
      return {
        blocked: true,
        category: 'hidden',
        reason: 'Typing into hidden input fields is blocked for security',
      };
    }
  }

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const textSecurity = window
      .getComputedStyle(el)
      .getPropertyValue('-webkit-text-security')
      .trim()
      .toLowerCase();
    if (textSecurity && textSecurity !== 'none') {
      return {
        blocked: true,
        category: 'password',
        reason: 'Typing into CSS-masked sensitive fields (-webkit-text-security) is blocked for security',
      };
    }
  }

  const autocomplete = (el.getAttribute('autocomplete') ?? '').trim().toLowerCase();
  if (autocomplete) {
    const tokens = autocomplete.split(/\s+/);
    for (const token of tokens) {
      if (SENSITIVE_AUTOCOMPLETE_VALUES.has(token)) {
        return {
          blocked: true,
          category: token,
          reason: `Typing into sensitive field (autocomplete="${token}") is blocked for security`,
        };
      }
    }
  }

  const meta = getFieldMetadataString(el);
  if (meta) {
    for (const rule of SENSITIVE_FIELD_PATTERNS) {
      if (rule.pattern.test(meta)) {
        return {
          blocked: true,
          category: rule.category,
          reason: rule.reason,
        };
      }
    }
  }

  return { blocked: false };
}

export function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

export function parseBooleanControlValue(rawText: string): boolean | null {
  const normalized = rawText.trim().toLowerCase();
  if (['true', 'checked', 'on', '1', 'yes', 'select'].includes(normalized)) {
    return true;
  }
  if (['false', 'unchecked', 'off', '0', 'no', 'deselect', 'uncheck'].includes(normalized)) {
    return false;
  }
  return null;
}
