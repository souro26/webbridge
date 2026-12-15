import { describe, expect, it } from 'vitest';
import { BrowserClickInputSchema } from '@webbridge/shared';
import { SitePermissionManager } from '../../apps/extension/src/background/sitePermissions.js';

describe('BrowserClickInputSchema & SitePermissionManager access control', () => {
  it('does not expose confirmed authorization parameter in BrowserClickInputSchema', () => {
    const parsed = BrowserClickInputSchema.parse({ selector: '#submit', confirmed: true }) as Record<
      string,
      unknown
    >;
    expect(parsed.confirmed).toBeUndefined();
  });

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
