import {
  normalizePreferenceText,
  resolveCategoriesForTask,
  VALID_APPROVAL_STATUSES,
  VALID_MEMORY_CATEGORIES,
  WebBridgeError,
  type ApprovalStatus,
  type ContextSnapshot,
  type ContextSource,
  type MemoryCategory,
  type MemoryEntry,
  type StyleExample,
  type UserProfile,
} from '@webbridge/shared';

const DB_NAME = 'webbridge-memory-v1';
const DB_VERSION = 2;
const STORE_MEMORIES = 'memories';
const STORE_EXAMPLES = 'examples';
const STORE_PROFILES = 'profiles';
const STORE_CONTEXT = 'context_snapshots';

export const DEFAULT_EXTENSION_OWNER_ID = 'local-owner';

export interface ExtensionMemoryOverview {
  profile: UserProfile | null;
  approvedMemories: MemoryEntry[];
  pendingMemories: MemoryEntry[];
  examples: StyleExample[];
}

function openMemoryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_MEMORIES)) {
        const memStore = db.createObjectStore(STORE_MEMORIES, { keyPath: 'id' });
        memStore.createIndex('ownerId', 'ownerId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_EXAMPLES)) {
        const exStore = db.createObjectStore(STORE_EXAMPLES, { keyPath: 'id' });
        exStore.createIndex('ownerId', 'ownerId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PROFILES)) {
        db.createObjectStore(STORE_PROFILES, { keyPath: 'ownerId' });
      }
      if (!db.objectStoreNames.contains(STORE_CONTEXT)) {
        const ctxStore = db.createObjectStore(STORE_CONTEXT, { keyPath: 'id' });
        ctxStore.createIndex('ownerId', 'ownerId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(new WebBridgeError('DATABASE_ERROR', 'Failed to open browser Style Memory store'));
  });
}

function idbGetAllByOwner<T>(db: IDBDatabase, storeName: string, ownerId: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const idx = tx.objectStore(storeName).index('ownerId');
    const req = idx.getAll(ownerId);
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => reject(new WebBridgeError('DATABASE_ERROR', `Failed to read ${storeName}`));
  });
}

function idbGet<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(new WebBridgeError('DATABASE_ERROR', `Failed to read ${storeName}`));
  });
}

function idbPut<T>(db: IDBDatabase, storeName: string, value: T): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).put(value);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(new WebBridgeError('DATABASE_ERROR', `Failed to write ${storeName}`));
  });
}

function idbDelete(db: IDBDatabase, storeName: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(new WebBridgeError('DATABASE_ERROR', `Failed to delete from ${storeName}`));
  });
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new WebBridgeError('VALIDATION_ERROR', `${label} cannot be empty`);
  }
  return trimmed;
}

export class IndexedDbMemoryRepository {
  constructor(private readonly defaultOwnerId = DEFAULT_EXTENSION_OWNER_ID) {}

  async getUserProfile(
    ownerId = this.defaultOwnerId,
    options?: { includeIdentity?: boolean },
  ): Promise<UserProfile | null> {
    const db = await openMemoryDb();
    try {
      const row = await idbGet<UserProfile>(db, STORE_PROFILES, ownerId);
      if (!row) return null;
      const includeIdentity = options?.includeIdentity === true;
      return {
        ...row,
        displayName: includeIdentity ? row.displayName : undefined,
        professionalBackground: includeIdentity ? row.professionalBackground : undefined,
      };
    } finally {
      db.close();
    }
  }

  async upsertUserProfile(params: {
    ownerId?: string;
    displayName?: string | null;
    professionalBackground?: string | null;
    writingStyle?: string | null;
    tone?: string | null;
    formattingPreferences?: string | null;
    generalPreferences?: Record<string, unknown> | null;
  }): Promise<UserProfile> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const db = await openMemoryDb();
    try {
      const existing = await idbGet<UserProfile>(db, STORE_PROFILES, owner);
      const resolveField = (incoming: string | null | undefined, prev?: string) => {
        if (incoming === null) return undefined;
        if (incoming !== undefined) return incoming;
        return prev;
      };
      const updated: UserProfile = {
        id: existing?.id ?? owner,
        ownerId: owner,
        displayName: resolveField(params.displayName, existing?.displayName),
        professionalBackground: resolveField(
          params.professionalBackground,
          existing?.professionalBackground,
        ),
        writingStyle: resolveField(params.writingStyle, existing?.writingStyle),
        tone: resolveField(params.tone, existing?.tone),
        formattingPreferences: resolveField(
          params.formattingPreferences,
          existing?.formattingPreferences,
        ),
        generalPreferences:
          params.generalPreferences === null
            ? undefined
            : (params.generalPreferences ?? existing?.generalPreferences),
        updatedAt: new Date().toISOString(),
      };
      await idbPut(db, STORE_PROFILES, updated);
      return updated;
    } finally {
      db.close();
    }
  }

  async deleteUserProfile(ownerId = this.defaultOwnerId): Promise<void> {
    const db = await openMemoryDb();
    try {
      await idbDelete(db, STORE_PROFILES, ownerId);
    } finally {
      db.close();
    }
  }

  async savePreference(params: {
    ownerId?: string;
    category: MemoryCategory;
    content: string;
    requireApproval?: boolean;
  }): Promise<MemoryEntry> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const content = requireNonEmpty(params.content, 'Memory content');
    if (!VALID_MEMORY_CATEGORIES.has(params.category)) {
      throw new WebBridgeError('VALIDATION_ERROR', `Invalid memory category: ${params.category}`);
    }

    const db = await openMemoryDb();
    try {
      const existing = await idbGetAllByOwner<MemoryEntry>(db, STORE_MEMORIES, owner);
      const norm = normalizePreferenceText(content);
      const duplicate = existing.find(
        (m) =>
          m.category === params.category &&
          m.approvalStatus !== 'rejected' &&
          normalizePreferenceText(m.content) === norm,
      );
      const now = new Date().toISOString();
      if (duplicate) {
        const refreshed: MemoryEntry = {
          ...duplicate,
          confidence: Math.max(duplicate.confidence, 0.95),
          approvalStatus: params.requireApproval ? duplicate.approvalStatus : 'approved',
          updatedAt: now,
        };
        await idbPut(db, STORE_MEMORIES, refreshed);
        return refreshed;
      }

      const created: MemoryEntry = {
        id: crypto.randomUUID(),
        ownerId: owner,
        category: params.category,
        content,
        confidence: 0.95,
        source: 'user_explicit',
        provenance: 'explicit_statement',
        approvalStatus: params.requireApproval ? 'pending' : 'approved',
        createdAt: now,
        updatedAt: now,
      };
      await idbPut(db, STORE_MEMORIES, created);
      return created;
    } finally {
      db.close();
    }
  }

  async saveUserFeedback(params: {
    ownerId?: string;
    taskCategory: string;
    originalContent?: string;
    revisedContent: string;
    extractedPreference?: { category: MemoryCategory; content: string };
  }): Promise<{ example?: StyleExample; pendingMemory?: MemoryEntry }> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const originalTrimmed = params.originalContent?.trim() ?? '';
    const revisedTrimmed = requireNonEmpty(params.revisedContent, 'Revised content');
    const now = new Date().toISOString();
    const hasRevision =
      originalTrimmed.length > 0 && revisedTrimmed.length > 0 && originalTrimmed !== revisedTrimmed;

    const db = await openMemoryDb();
    try {
      let example: StyleExample | undefined;
      if (hasRevision) {
        example = {
          id: crypto.randomUUID(),
          ownerId: owner,
          taskCategory: params.taskCategory,
          originalContent: originalTrimmed,
          revisedContent: revisedTrimmed,
          approvalStatus: 'pending',
          createdAt: now,
        };
        await idbPut(db, STORE_EXAMPLES, example);
      }

      const pref = params.extractedPreference ?? {
        category: (params.taskCategory === 'coding'
          ? 'technical_preference'
          : 'writing_preference') as MemoryCategory,
        content: revisedTrimmed,
      };

      const pendingMemory: MemoryEntry = {
        id: crypto.randomUUID(),
        ownerId: owner,
        category: pref.category,
        content: requireNonEmpty(pref.content, 'Preference content'),
        confidence: hasRevision ? 0.75 : 0.9,
        source: hasRevision ? 'user_correction' : 'user_explicit',
        provenance: hasRevision ? 'inferred_from_edit' : 'explicit_statement',
        approvalStatus: 'pending',
        createdAt: now,
        updatedAt: now,
      };
      await idbPut(db, STORE_MEMORIES, pendingMemory);
      return { example, pendingMemory };
    } finally {
      db.close();
    }
  }

  async getRelevantContext(params: {
    ownerId?: string;
    taskCategory?: string;
    categories?: MemoryCategory[];
    query?: string;
    approvedOnly?: boolean;
    includeIdentity?: boolean;
    limit?: number;
  }): Promise<MemoryEntry[]> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const hasTaskScope =
      Boolean(params.taskCategory?.trim()) ||
      Boolean(params.categories && params.categories.length > 0) ||
      Boolean(params.query && params.query.trim().length > 0);
    if (!hasTaskScope && params.approvedOnly !== false) {
      return [];
    }

    let effectiveCategories = params.categories;
    if (!effectiveCategories || effectiveCategories.length === 0) {
      effectiveCategories = resolveCategoriesForTask(
        params.taskCategory,
        Boolean(params.includeIdentity),
      );
    } else if (!params.includeIdentity) {
      effectiveCategories = effectiveCategories.filter((c) => c !== 'professional_background');
      if (effectiveCategories.length === 0) return [];
    }
    const categorySet = new Set(effectiveCategories);
    const queryLower = params.query?.trim().toLowerCase() ?? '';

    const db = await openMemoryDb();
    try {
      const all = await idbGetAllByOwner<MemoryEntry>(db, STORE_MEMORIES, owner);
      return all
        .filter((m) => {
          if (params.approvedOnly !== false && m.approvalStatus !== 'approved') return false;
          if (!categorySet.has(m.category)) return false;
          if (queryLower && !m.content.toLowerCase().includes(queryLower)) return false;
          return true;
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, params.limit ?? 20);
    } finally {
      db.close();
    }
  }

  async updateMemory(params: {
    id: string;
    ownerId?: string;
    content?: string;
    category?: MemoryCategory;
    approvalStatus?: ApprovalStatus;
  }): Promise<MemoryEntry> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const db = await openMemoryDb();
    try {
      const existing = await idbGet<MemoryEntry>(db, STORE_MEMORIES, params.id);
      if (!existing || existing.ownerId !== owner) {
        throw new WebBridgeError('NOT_FOUND', `Memory entry ${params.id} not found`);
      }
      if (params.approvalStatus && !VALID_APPROVAL_STATUSES.has(params.approvalStatus)) {
        throw new WebBridgeError('VALIDATION_ERROR', 'Invalid approvalStatus');
      }
      const updated: MemoryEntry = {
        ...existing,
        category: params.category ?? existing.category,
        content:
          params.content !== undefined
            ? requireNonEmpty(params.content, 'Memory content')
            : existing.content,
        approvalStatus: params.approvalStatus ?? existing.approvalStatus,
        updatedAt: new Date().toISOString(),
      };
      await idbPut(db, STORE_MEMORIES, updated);
      return updated;
    } finally {
      db.close();
    }
  }

  async deleteMemory(id: string, ownerId = this.defaultOwnerId): Promise<void> {
    const db = await openMemoryDb();
    try {
      const existing = await idbGet<MemoryEntry>(db, STORE_MEMORIES, id);
      if (!existing || existing.ownerId !== ownerId) {
        throw new WebBridgeError('NOT_FOUND', `Memory entry ${id} not found`);
      }
      await idbDelete(db, STORE_MEMORIES, id);
    } finally {
      db.close();
    }
  }

  async getStyleExamples(params: {
    ownerId?: string;
    taskCategory?: string;
    approvedOnly?: boolean;
    limit?: number;
    includeAll?: boolean;
  }): Promise<StyleExample[]> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const taskCategory = params.taskCategory?.trim();
    if (!taskCategory && !params.includeAll) return [];

    const db = await openMemoryDb();
    try {
      const all = await idbGetAllByOwner<StyleExample>(db, STORE_EXAMPLES, owner);
      const effectiveLimit = params.includeAll
        ? (params.limit ?? 20)
        : Math.min(params.limit ?? 3, 5);
      return all
        .filter((ex) => {
          if (taskCategory && ex.taskCategory !== taskCategory) return false;
          if (!params.includeAll && params.approvedOnly !== false && ex.approvalStatus !== 'approved') {
            return false;
          }
          return true;
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, effectiveLimit);
    } finally {
      db.close();
    }
  }

  async updateStyleExample(params: {
    id: string;
    approvalStatus: ApprovalStatus;
    ownerId?: string;
  }): Promise<StyleExample> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const db = await openMemoryDb();
    try {
      const existing = await idbGet<StyleExample>(db, STORE_EXAMPLES, params.id);
      if (!existing || existing.ownerId !== owner) {
        throw new WebBridgeError('NOT_FOUND', `Style example ${params.id} not found`);
      }
      const updated: StyleExample = { ...existing, approvalStatus: params.approvalStatus };
      await idbPut(db, STORE_EXAMPLES, updated);
      return updated;
    } finally {
      db.close();
    }
  }

  async deleteStyleExample(id: string, ownerId = this.defaultOwnerId): Promise<void> {
    const db = await openMemoryDb();
    try {
      const existing = await idbGet<StyleExample>(db, STORE_EXAMPLES, id);
      if (!existing || existing.ownerId !== ownerId) {
        throw new WebBridgeError('NOT_FOUND', `Style example ${id} not found`);
      }
      await idbDelete(db, STORE_EXAMPLES, id);
    } finally {
      db.close();
    }
  }

  async getMemoryOverview(ownerId = this.defaultOwnerId): Promise<ExtensionMemoryOverview> {
    const profile = await this.getUserProfile(ownerId, { includeIdentity: true });
    const db = await openMemoryDb();
    try {
      const allMemories = await idbGetAllByOwner<MemoryEntry>(db, STORE_MEMORIES, ownerId);
      const approvedMemories = allMemories
        .filter((m) => m.approvalStatus === 'approved')
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 50);
      const pendingMemories = allMemories
        .filter((m) => m.approvalStatus === 'pending')
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 50);
      const examples = await this.getStyleExamples({ ownerId, limit: 20, includeAll: true });
      return { profile, approvedMemories, pendingMemories, examples };
    } finally {
      db.close();
    }
  }

  async saveContextSnapshot(params: {
    ownerId?: string;
    source: ContextSource;
    externalId?: string;
    url?: string;
    project?: string;
    title: string;
    summary: string;
    tags?: string[];
    messageCount?: number;
    occurredAt?: string;
  }): Promise<ContextSnapshot> {
    const owner = params.ownerId?.trim() || this.defaultOwnerId;
    const title = requireNonEmpty(params.title, 'Context title');
    const summary = requireNonEmpty(params.summary, 'Context summary');
    const externalId = params.externalId?.trim() || undefined;
    const url = params.url?.trim() || undefined;
    const project = params.project?.trim() || undefined;
    const tags = Array.from(
      new Set((params.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0)),
    );
    const now = new Date().toISOString();
    const occurredAt = params.occurredAt?.trim() || now;

    const db = await openMemoryDb();
    try {
      if (externalId) {
        const all = await idbGetAllByOwner<ContextSnapshot>(db, STORE_CONTEXT, owner);
        const existing = all.find((item) => item.source === params.source && item.externalId === externalId);
        if (existing) {
          const updated: ContextSnapshot = {
            ...existing,
            ...(url ? { url } : {}),
            ...(project ? { project } : {}),
            title,
            summary,
            tags,
            ...(params.messageCount !== undefined ? { messageCount: params.messageCount } : {}),
            occurredAt,
            updatedAt: now,
          };
          await idbPut(db, STORE_CONTEXT, updated);
          return updated;
        }
      }

      const entry: ContextSnapshot = {
        id: crypto.randomUUID(),
        ownerId: owner,
        source: params.source,
        ...(externalId ? { externalId } : {}),
        ...(url ? { url } : {}),
        ...(project ? { project } : {}),
        title,
        summary,
        tags,
        ...(params.messageCount !== undefined ? { messageCount: params.messageCount } : {}),
        occurredAt,
        createdAt: now,
        updatedAt: now,
      };
      await idbPut(db, STORE_CONTEXT, entry);
      return entry;
    } finally {
      db.close();
    }
  }

  async importContextSnapshots(
    items: Array<{
      source: ContextSource;
      externalId?: string;
      url?: string;
      project?: string;
      title: string;
      summary: string;
      tags?: string[];
      messageCount?: number;
      occurredAt?: string;
    }>,
    ownerId = this.defaultOwnerId,
  ): Promise<{ imported: number; updated: number }> {
    const owner = ownerId.trim() || this.defaultOwnerId;
    const db = await openMemoryDb();
    let imported = 0;
    let updated = 0;
    try {
      const existingAll = await idbGetAllByOwner<ContextSnapshot>(db, STORE_CONTEXT, owner);
      const byExt = new Map<string, ContextSnapshot>();
      for (const item of existingAll) {
        if (item.externalId) {
          byExt.set(`${item.source}:${item.externalId}`, item);
        }
      }
      const now = new Date().toISOString();
      for (const raw of items) {
        const title = raw.title.trim();
        const summary = raw.summary.trim();
        if (!title || !summary) continue;
        const ext = raw.externalId?.trim() || undefined;
        const key = ext ? `${raw.source}:${ext}` : '';
        const prev = key ? byExt.get(key) : undefined;
        const occurredAt = raw.occurredAt?.trim() || now;
        const tags = Array.from(
          new Set((raw.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0)),
        );
        const record: ContextSnapshot = {
          id: prev?.id ?? crypto.randomUUID(),
          ownerId: owner,
          source: raw.source,
          ...(ext ? { externalId: ext } : {}),
          ...(raw.url?.trim() ? { url: raw.url.trim() } : prev?.url ? { url: prev.url } : {}),
          ...(raw.project?.trim()
            ? { project: raw.project.trim() }
            : prev?.project
              ? { project: prev.project }
              : {}),
          title,
          summary,
          tags,
          ...(raw.messageCount !== undefined
            ? { messageCount: raw.messageCount }
            : prev?.messageCount !== undefined
              ? { messageCount: prev.messageCount }
              : {}),
          occurredAt,
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };
        await idbPut(db, STORE_CONTEXT, record);
        if (prev) {
          updated += 1;
        } else {
          imported += 1;
          if (key) byExt.set(key, record);
        }
      }
      return { imported, updated };
    } finally {
      db.close();
    }
  }

  async searchContextSnapshots(params?: {
    ownerId?: string;
    query?: string;
    project?: string;
    source?: ContextSource;
    after?: string;
    before?: string;
    limit?: number;
  }): Promise<ContextSnapshot[]> {
    const owner = params?.ownerId?.trim() || this.defaultOwnerId;
    const queryLower = params?.query?.trim().toLowerCase() ?? '';
    const projectLower = params?.project?.trim().toLowerCase() ?? '';
    const afterMs = params?.after ? Date.parse(params.after) : Number.NaN;
    const beforeMs = params?.before ? Date.parse(params.before) : Number.NaN;

    const db = await openMemoryDb();
    try {
      const all = await idbGetAllByOwner<ContextSnapshot>(db, STORE_CONTEXT, owner);
      return all
        .map((item) => ({ ...item, occurredAt: item.occurredAt || item.createdAt }))
        .filter((item) => {
          if (params?.source && item.source !== params.source) return false;
          if (projectLower && (item.project ?? '').toLowerCase() !== projectLower) return false;
          const occurredMs = Date.parse(item.occurredAt);
          if (!Number.isNaN(afterMs) && !Number.isNaN(occurredMs) && occurredMs < afterMs) {
            return false;
          }
          if (!Number.isNaN(beforeMs) && !Number.isNaN(occurredMs) && occurredMs > beforeMs) {
            return false;
          }
          if (queryLower) {
            const haystack = [item.title, item.summary, item.project ?? '', ...item.tags]
              .join(' ')
              .toLowerCase();
            if (!haystack.includes(queryLower)) return false;
          }
          return true;
        })
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
        .slice(0, params?.limit ?? 15);
    } finally {
      db.close();
    }
  }

  async deleteContextSnapshot(id: string, ownerId = this.defaultOwnerId): Promise<void> {
    const db = await openMemoryDb();
    try {
      const existing = await idbGet<ContextSnapshot>(db, STORE_CONTEXT, id);
      if (!existing || existing.ownerId !== ownerId) {
        throw new WebBridgeError('NOT_FOUND', `Context snapshot ${id} not found`);
      }
      await idbDelete(db, STORE_CONTEXT, id);
    } finally {
      db.close();
    }
  }
}
