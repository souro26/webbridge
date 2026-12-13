import type { SitePermissionConfig, SitePermissionDecision, SitePermissionRule } from '@webbridge/shared';

export interface SiteAccessCheckResult {
  allowed: boolean;
  reason: string;
  origin?: string;
  matchedRule?: SitePermissionRule;
}

const RESTRICTED_PROTOCOLS = new Set([
  'chrome:',
  'chrome-extension:',
  'chrome-search:',
  'devtools:',
  'edge:',
  'about:',
  'file:',
  'view-source:',
  'javascript:',
  'data:',
  'blob:',
]);

const CONSERVATIVE_SENSITIVE_PATTERNS: RegExp[] = [
  /^accounts\.google\.com$/i,
  /^mail\.google\.com$/i,
  /^outlook\.(live|office)\.com$/i,
  /^login\./i,
  /^auth\./i,
  /^sso\./i,
  /\.bank\./i,
  /bank/i,
  /^paypal\.com$/i,
  /\.paypal\.com$/i,
  /^stripe\.com$/i,
  /\.stripe\.com$/i,
  /^console\.aws\.amazon\.com$/i,
  /^console\.cloud\.google\.com$/i,
  /^portal\.azure\.com$/i,
  /^chromewebstore\.google\.com$/i,
  /^chrome\.google\.com$/i,
];

export const DEFAULT_SITE_PERMISSION_CONFIG: SitePermissionConfig = {
  defaultPolicy: 'allow_explicit_only',
  rules: [],
};

export function normalizeSitePattern(rawPattern: string): string | null {
  const trimmed = rawPattern.trim().toLowerCase();
  if (!trimmed) return null;

  // Accept full URL or origin or host (with optional wildcard *.example.com or host:port)
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      return parsed.host.toLowerCase();
    } catch {
      return null;
    }
  }

  // Strip any trailing path
  const hostPart = trimmed.split('/')[0] ?? '';
  if (!hostPart || /\s/.test(hostPart)) return null;
  return hostPart;
}

function matchesPattern(hostname: string, hostWithPort: string, pattern: string): boolean {
  const normalized = pattern.toLowerCase();
  if (normalized === hostWithPort || normalized === hostname) {
    return true;
  }
  if (normalized.startsWith('*.')) {
    const suffix = normalized.slice(2);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  return false;
}

function isConservativeSensitiveHost(hostname: string): boolean {
  return CONSERVATIVE_SENSITIVE_PATTERNS.some((re) => re.test(hostname));
}

export class SitePermissionManager {
  private config: SitePermissionConfig;

  constructor(initialConfig?: Partial<SitePermissionConfig>) {
    this.config = {
      defaultPolicy: initialConfig?.defaultPolicy ?? DEFAULT_SITE_PERMISSION_CONFIG.defaultPolicy,
      rules: [...(initialConfig?.rules ?? [])],
    };
  }

  getConfig(): SitePermissionConfig {
    return {
      defaultPolicy: this.config.defaultPolicy,
      rules: this.config.rules.map((r) => ({ ...r })),
    };
  }

  setConfig(next: SitePermissionConfig): void {
    this.config = {
      defaultPolicy: next.defaultPolicy,
      rules: next.rules.map((r) => ({ ...r })),
    };
  }

  setDefaultPolicy(policy: SitePermissionConfig['defaultPolicy']): SitePermissionConfig {
    this.config = {
      ...this.config,
      defaultPolicy: policy,
    };
    return this.getConfig();
  }

  setRule(rawPattern: string, decision: SitePermissionDecision): SitePermissionConfig {
    const pattern = normalizeSitePattern(rawPattern);
    if (!pattern) {
      throw new Error(`Invalid site pattern: "${rawPattern}"`);
    }
    const now = new Date().toISOString();
    const filtered = this.config.rules.filter((r) => r.pattern !== pattern);
    filtered.unshift({ pattern, decision, updatedAt: now });
    this.config = {
      ...this.config,
      rules: filtered,
    };
    return this.getConfig();
  }

  removeRule(rawPattern: string): SitePermissionConfig {
    const pattern = normalizeSitePattern(rawPattern) ?? rawPattern.trim().toLowerCase();
    this.config = {
      ...this.config,
      rules: this.config.rules.filter((r) => r.pattern !== pattern),
    };
    return this.getConfig();
  }

  checkUrl(rawUrl: string | undefined): SiteAccessCheckResult {
    if (!rawUrl || rawUrl.trim().length === 0) {
      return {
        allowed: false,
        reason: 'Tab has no accessible URL.',
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        allowed: false,
        reason: `Invalid URL "${rawUrl}".`,
      };
    }

    if (RESTRICTED_PROTOCOLS.has(parsed.protocol) || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return {
        allowed: false,
        reason: `Restricted URL protocol "${parsed.protocol}" is never accessible to WebBridge.`,
      };
    }

    const hostname = parsed.hostname.toLowerCase();
    const hostWithPort = parsed.host.toLowerCase();
    const origin = parsed.origin;

    // Explicit block rules take precedence over allow rules for safety.
    const blockRule = this.config.rules.find(
      (r) => r.decision === 'block' && matchesPattern(hostname, hostWithPort, r.pattern),
    );
    if (blockRule) {
      return {
        allowed: false,
        origin,
        matchedRule: blockRule,
        reason: `Access to ${origin} is blocked by your WebBridge site rule (${blockRule.pattern}).`,
      };
    }

    const allowRule = this.config.rules.find(
      (r) => r.decision === 'allow' && matchesPattern(hostname, hostWithPort, r.pattern),
    );
    if (allowRule) {
      return {
        allowed: true,
        origin,
        matchedRule: allowRule,
        reason: `Allowed by rule (${allowRule.pattern}).`,
      };
    }

    if (isConservativeSensitiveHost(hostname)) {
      return {
        allowed: false,
        origin,
        reason: `Access to sensitive site ${origin} is denied by default. Add an explicit allow rule in the WebBridge extension UI if you intend to grant access.`,
      };
    }

    if (this.config.defaultPolicy === 'allow_explicit_only') {
      return {
        allowed: false,
        origin,
        reason: `Access to ${origin} is not configured. Allow this site in the WebBridge extension UI to grant access.`,
      };
    }

    return {
      allowed: true,
      origin,
      reason: 'Allowed by default policy.',
    };
  }
}
