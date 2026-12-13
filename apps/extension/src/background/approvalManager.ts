import type { ApprovalDecision, PendingApprovalSummary } from '@webbridge/shared';

export interface ApprovalBinding {
  action: 'browser_click';
  tabId: number;
  origin: string;
  elementFingerprint: string;
}

export interface CreatePendingApprovalInput extends ApprovalBinding {
  url: string;
  targetDescription: string;
  elementTag: string;
  elementSelector: string;
  elementText?: string;
  consequences: string[];
}

interface StoredApproval extends PendingApprovalSummary {
  elementFingerprint: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export type ConsumeApprovalResult =
  | { ok: true; approvalId: string }
  | { ok: false; reason: 'not_found' | 'rejected' | 'expired' };

export const DEFAULT_APPROVAL_TTL_MS = 60_000;
export const DEFAULT_APPROVAL_RETENTION_MS = 60_000;

export function buildElementFingerprint(parts: {
  tag: string;
  selector: string;
  text?: string;
  type?: string;
  formAction?: string;
}): string {
  return JSON.stringify([
    parts.tag.toLowerCase(),
    parts.selector,
    (parts.text ?? '').trim().slice(0, 120),
    (parts.type ?? '').toLowerCase(),
    parts.formAction ?? '',
  ]);
}

function isSameBinding(record: StoredApproval, binding: ApprovalBinding): boolean {
  return (
    record.action === binding.action &&
    record.tabId === binding.tabId &&
    record.origin === binding.origin &&
    record.elementFingerprint === binding.elementFingerprint
  );
}

export class ApprovalManager {
  private readonly records = new Map<string, StoredApproval>();
  private readonly ttlMs: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(options?: {
    ttlMs?: number;
    retentionMs?: number;
    now?: () => number;
    createId?: () => string;
  }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.retentionMs = options?.retentionMs ?? DEFAULT_APPROVAL_RETENTION_MS;
    this.now = options?.now ?? (() => Date.now());
    this.createId = options?.createId ?? (() => crypto.randomUUID());
  }

  getStoredRecordCount(): number {
    return this.records.size;
  }

  private sweepExpired(currentMs = this.now()): void {
    for (const [id, record] of this.records.entries()) {
      if ((record.status === 'pending' || record.status === 'approved') && currentMs > record.expiresAtMs) {
        record.status = 'expired';
      }
      if (
        (record.status === 'expired' || record.status === 'rejected') &&
        currentMs > record.expiresAtMs + this.retentionMs
      ) {
        this.records.delete(id);
      }
    }
  }

  private toSummary(record: StoredApproval): PendingApprovalSummary {
    return {
      id: record.id,
      action: record.action,
      tabId: record.tabId,
      url: record.url,
      origin: record.origin,
      targetDescription: record.targetDescription,
      elementTag: record.elementTag,
      elementSelector: record.elementSelector,
      ...(record.elementText ? { elementText: record.elementText } : {}),
      consequences: [...record.consequences],
      status: record.status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  requestApproval(input: CreatePendingApprovalInput): PendingApprovalSummary {
    const currentMs = this.now();
    this.sweepExpired(currentMs);

    // Reuse an existing active pending request for the exact same binding so retries don't spam UI.
    for (const record of this.records.values()) {
      if (record.status === 'pending' && isSameBinding(record, input)) {
        return this.toSummary(record);
      }
    }

    const id = this.createId();
    const expiresAtMs = currentMs + this.ttlMs;
    const stored: StoredApproval = {
      id,
      action: input.action,
      tabId: input.tabId,
      url: input.url,
      origin: input.origin,
      targetDescription: input.targetDescription,
      elementTag: input.elementTag,
      elementSelector: input.elementSelector,
      ...(input.elementText ? { elementText: input.elementText } : {}),
      consequences: [...input.consequences],
      status: 'pending',
      createdAt: new Date(currentMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      elementFingerprint: input.elementFingerprint,
      createdAtMs: currentMs,
      expiresAtMs,
    };

    this.records.set(id, stored);
    return this.toSummary(stored);
  }

  /**
   * Must only be called from a trusted extension UI gesture (popup/sidepanel).
   */
  decide(id: string, decision: 'approved' | 'rejected'): PendingApprovalSummary | null {
    const currentMs = this.now();
    this.sweepExpired(currentMs);

    const record = this.records.get(id);
    if (!record || record.status !== 'pending') {
      return null;
    }

    record.status = decision;
    if (decision === 'approved') {
      record.expiresAtMs = currentMs + this.ttlMs;
      record.expiresAt = new Date(record.expiresAtMs).toISOString();
    }
    return this.toSummary(record);
  }

  /**
   * Atomically verifies and consumes a single-use human approval matching the exact binding.
   */
  consumeApproved(binding: ApprovalBinding): ConsumeApprovalResult {
    const currentMs = this.now();
    this.sweepExpired(currentMs);

    let latestMatch: StoredApproval | undefined;
    for (const record of this.records.values()) {
      if (isSameBinding(record, binding)) {
        if (!latestMatch || record.createdAtMs >= latestMatch.createdAtMs) {
          latestMatch = record;
        }
      }
    }

    if (!latestMatch) {
      return { ok: false, reason: 'not_found' };
    }

    if (latestMatch.status === 'approved') {
      // MND: immediately delete consumed record so sensitive URL and element text are not retained.
      this.records.delete(latestMatch.id);
      return { ok: true, approvalId: latestMatch.id };
    }

    if (latestMatch.status === 'rejected') {
      return { ok: false, reason: 'rejected' };
    }

    if (latestMatch.status === 'expired') {
      return { ok: false, reason: 'expired' };
    }

    // 'pending' or already 'consumed' -> cannot execute
    return { ok: false, reason: 'not_found' };
  }

  listVisible(): PendingApprovalSummary[] {
    const currentMs = this.now();
    this.sweepExpired(currentMs);

    const visibleStatuses: Set<ApprovalDecision> = new Set(['pending', 'approved']);
    return Array.from(this.records.values())
      .filter((r) => visibleStatuses.has(r.status))
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .map((r) => this.toSummary(r));
  }

  invalidateTab(tabId: number): void {
    for (const record of this.records.values()) {
      if (record.tabId === tabId && (record.status === 'pending' || record.status === 'approved')) {
        record.status = 'expired';
      }
    }
  }
}
