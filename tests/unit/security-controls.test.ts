import { describe, expect, it } from 'vitest';
import { BrowserClickInputSchema } from '@webbridge/shared';
import {
  ApprovalManager,
  buildElementFingerprint,
} from '../../apps/extension/src/background/approvalManager.js';
import { SitePermissionManager } from '../../apps/extension/src/background/sitePermissions.js';

describe('ApprovalManager out-of-band human approval', () => {
  it('blocks until approved, consumes once, and rejects replay or mismatched bindings', () => {
    let clock = 1_000_000;
    const manager = new ApprovalManager({ ttlMs: 60_000, now: () => clock });

    const fpSubmit = buildElementFingerprint({
      tag: 'button',
      selector: '[data-webbridge-id="wb-1"]',
      text: 'Submit Order',
      type: 'submit',
    });

    // 1. Not approved yet -> consumeApproved returns not_found
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 10,
        origin: 'http://127.0.0.1:4000',
        elementFingerprint: fpSubmit,
      }),
    ).toEqual({ ok: false, reason: 'not_found' });

    // 2. Create pending approval
    const pending = manager.requestApproval({
      action: 'browser_click',
      tabId: 10,
      origin: 'http://127.0.0.1:4000',
      url: 'http://127.0.0.1:4000/checkout',
      elementFingerprint: fpSubmit,
      targetDescription: '<button type="submit"> "Submit Order"',
      elementTag: 'button',
      elementSelector: '[data-webbridge-id="wb-1"]',
      elementText: 'Submit Order',
      consequences: ['Submits a form'],
    });
    expect(pending.status).toBe('pending');

    // Duplicate request returns the same pending item
    const dup = manager.requestApproval({
      action: 'browser_click',
      tabId: 10,
      origin: 'http://127.0.0.1:4000',
      url: 'http://127.0.0.1:4000/checkout',
      elementFingerprint: fpSubmit,
      targetDescription: '<button type="submit"> "Submit Order"',
      elementTag: 'button',
      elementSelector: '[data-webbridge-id="wb-1"]',
      elementText: 'Submit Order',
      consequences: ['Submits a form'],
    });
    expect(dup.id).toBe(pending.id);

    // 3. Approve in UI
    const approved = manager.decide(pending.id, 'approved');
    expect(approved?.status).toBe('approved');

    // 4. Mismatched tabId or origin or element CANNOT consume the approval
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 99,
        origin: 'http://127.0.0.1:4000',
        elementFingerprint: fpSubmit,
      }),
    ).toEqual({ ok: false, reason: 'not_found' });

    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 10,
        origin: 'https://evil.example',
        elementFingerprint: fpSubmit,
      }),
    ).toEqual({ ok: false, reason: 'not_found' });

    const fpOther = buildElementFingerprint({
      tag: 'button',
      selector: '[data-webbridge-id="wb-2"]',
      text: 'Delete Account',
    });
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 10,
        origin: 'http://127.0.0.1:4000',
        elementFingerprint: fpOther,
      }),
    ).toEqual({ ok: false, reason: 'not_found' });

    // 5. Exact binding consumes once
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 10,
        origin: 'http://127.0.0.1:4000',
        elementFingerprint: fpSubmit,
      }),
    ).toEqual({ ok: true, approvalId: pending.id });

    // 6. Replay fails
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 10,
        origin: 'http://127.0.0.1:4000',
        elementFingerprint: fpSubmit,
      }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });

  it('blocks on rejection, expires after TTL, and invalidates on tab change', () => {
    let clock = 5_000_000;
    const manager = new ApprovalManager({ ttlMs: 10_000, now: () => clock });
    const fp = buildElementFingerprint({ tag: 'button', selector: '#send', text: 'Send Email' });

    const p1 = manager.requestApproval({
      action: 'browser_click',
      tabId: 1,
      origin: 'https://mail.example.com',
      url: 'https://mail.example.com/compose',
      elementFingerprint: fp,
      targetDescription: '<button> "Send Email"',
      elementTag: 'button',
      elementSelector: '#send',
      consequences: ['Sends an email or message'],
    });
    manager.decide(p1.id, 'rejected');
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 1,
        origin: 'https://mail.example.com',
        elementFingerprint: fp,
      }),
    ).toEqual({ ok: false, reason: 'rejected' });

    // Expiry test
    const p2 = manager.requestApproval({
      action: 'browser_click',
      tabId: 2,
      origin: 'https://shop.example.com',
      url: 'https://shop.example.com/pay',
      elementFingerprint: fp,
      targetDescription: '<button> "Pay"',
      elementTag: 'button',
      elementSelector: '#pay',
      consequences: ['Initiates a payment'],
    });
    manager.decide(p2.id, 'approved');
    clock += 10_001;
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 2,
        origin: 'https://shop.example.com',
        elementFingerprint: fp,
      }),
    ).toEqual({ ok: false, reason: 'expired' });

    // Tab invalidation test
    const p3 = manager.requestApproval({
      action: 'browser_click',
      tabId: 3,
      origin: 'https://shop.example.com',
      url: 'https://shop.example.com/pay',
      elementFingerprint: fp,
      targetDescription: '<button> "Pay"',
      elementTag: 'button',
      elementSelector: '#pay',
      consequences: ['Initiates a payment'],
    });
    manager.decide(p3.id, 'approved');
    manager.invalidateTab(3);
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 3,
        origin: 'https://shop.example.com',
        elementFingerprint: fp,
      }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('prunes consumed records immediately and expired/rejected records after retention expiry', () => {
    let clock = 10_000_000;
    const manager = new ApprovalManager({
      ttlMs: 10_000,
      retentionMs: 30_000,
      now: () => clock,
    });
    const fp = buildElementFingerprint({ tag: 'button', selector: '#pay', text: 'Pay' });

    // Consumed record is deleted immediately on consumption
    const p1 = manager.requestApproval({
      action: 'browser_click',
      tabId: 1,
      origin: 'https://shop.example.com',
      url: 'https://shop.example.com/checkout?token=secret',
      elementFingerprint: fp,
      targetDescription: '<button> "Pay"',
      elementTag: 'button',
      elementSelector: '#pay',
      elementText: 'Pay $42',
      consequences: ['Initiates a payment'],
    });
    manager.decide(p1.id, 'approved');
    expect(manager.getStoredRecordCount()).toBe(1);
    expect(
      manager.consumeApproved({
        action: 'browser_click',
        tabId: 1,
        origin: 'https://shop.example.com',
        elementFingerprint: fp,
      }),
    ).toEqual({ ok: true, approvalId: p1.id });
    expect(manager.getStoredRecordCount()).toBe(0);

    // Expired record is pruned after ttlMs + retentionMs
    manager.requestApproval({
      action: 'browser_click',
      tabId: 2,
      origin: 'https://shop.example.com',
      url: 'https://shop.example.com/checkout',
      elementFingerprint: fp,
      targetDescription: '<button> "Pay"',
      elementTag: 'button',
      elementSelector: '#pay',
      consequences: ['Initiates a payment'],
    });
    expect(manager.getStoredRecordCount()).toBe(1);
    clock += 10_000 + 30_001;
    expect(manager.listVisible()).toEqual([]);
    expect(manager.getStoredRecordCount()).toBe(0);
  });

  it('does not expose confirmed authorization parameter in BrowserClickInputSchema', () => {
    const parsed = BrowserClickInputSchema.parse({ selector: '#submit', confirmed: true }) as Record<
      string,
      unknown
    >;
    expect(parsed.confirmed).toBeUndefined();
  });
});

describe('SitePermissionManager access control', () => {
  it('enforces deny-by-default, explicit allow/block, immediate revocation, and restricted URLs', () => {
    const mgr = new SitePermissionManager();

    // Unconfigured site denied by default
    expect(mgr.checkUrl('https://example.com/page').allowed).toBe(false);

    // Restricted protocols always denied
    expect(mgr.checkUrl('chrome://settings').allowed).toBe(false);
    expect(mgr.checkUrl('chrome-extension://abcdef/popup.html').allowed).toBe(false);
    expect(mgr.checkUrl('file:///etc/passwd').allowed).toBe(false);
    expect(mgr.checkUrl('javascript:alert(1)').allowed).toBe(false);

    // Explicit allow succeeds
    mgr.setRule('example.com', 'allow');
    expect(mgr.checkUrl('https://example.com/page').allowed).toBe(true);

    // Immediate revocation blocks subsequent requests
    mgr.removeRule('example.com');
    expect(mgr.checkUrl('https://example.com/page').allowed).toBe(false);

    // Explicit block overrides even in allow_non_sensitive mode
    mgr.setDefaultPolicy('prompt_or_block');
    expect(mgr.checkUrl('https://example.com/page').allowed).toBe(true);
    // Conservative sensitive host still blocked by default
    expect(mgr.checkUrl('https://mail.google.com/mail').allowed).toBe(false);
    expect(mgr.checkUrl('https://mybank.com/login').allowed).toBe(false);

    mgr.setRule('example.com', 'block');
    expect(mgr.checkUrl('https://example.com/page').allowed).toBe(false);
  });
});
