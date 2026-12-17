import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, like, lte, ne } from 'drizzle-orm';
import type {
  ApprovalStatus,
  ContextSnapshot,
  ContextSource,
  MemoryCategory,
  MemoryEntry,
  MemoryEvent,
  MemoryEventType,
  MemoryProvenance,
  MemorySource,
  StyleExample,
  UserProfile,
} from '@webbridge/shared';
import {
  normalizePreferenceText,
  resolveCategoriesForTask,
  VALID_APPROVAL_STATUSES,
  VALID_MEMORY_CATEGORIES,
  VALID_MEMORY_EVENT_TYPES,
  VALID_MEMORY_PROVENANCES,
  VALID_MEMORY_SOURCES,
  WebBridgeError,
} from '@webbridge/shared';
import type { WebBridgeDatabase } from './db/client.js';
import { contextSnapshots, examples, memories, memoryEvents, userProfile } from './db/schema.js';
import { DeterministicPreferenceExtractor, type PreferenceExtractor } from './extractor.js';

export const DEFAULT_LOCAL_OWNER_ID = 'local-owner';

export interface UpsertUserProfileParams {
  id?: string;
  ownerId?: string;
  displayName?: string | null;
  professionalBackground?: string | null;
  writingStyle?: string | null;
  tone?: string | null;
  formattingPreferences?: string | null;
  generalPreferences?: Record<string, unknown> | null;
}

export interface CreateMemoryParams {
  ownerId?: string;
  category: MemoryCategory;
  content: string;
  confidence?: number;
  source?: MemorySource;
  provenance?: MemoryProvenance;
  approvalStatus?: ApprovalStatus;
}

export interface SavePreferenceParams {
  ownerId?: string;
  category: MemoryCategory;
  content: string;
  requireApproval?: boolean;
}

export interface GetRelevantContextParams {
  ownerId?: string;
  taskCategory?: string;
  categories?: MemoryCategory[];
  query?: string;
  approvedOnly?: boolean;
  includeIdentity?: boolean;
  limit?: number;
}

export interface MemoryOverview {
  profile: UserProfile | null;
  approvedMemories: MemoryEntry[];
  pendingMemories: MemoryEntry[];
  examples: StyleExample[];
}

export interface SaveUserFeedbackParams {
  ownerId?: string;
  taskCategory: string;
  originalContent?: string;
  revisedContent: string;
  extractedPreference?: {
    category: MemoryCategory;
    content: string;
  };
}

export interface UpdateMemoryParams {
  ownerId?: string;
  id: string;
  content?: string;
  category?: MemoryCategory;
  approvalStatus?: ApprovalStatus;
}

export interface MemoryRepository {
  getUserProfile(ownerId?: string, options?: { includeIdentity?: boolean }): Promise<UserProfile | null>;
  upsertUserProfile(params: UpsertUserProfileParams): Promise<UserProfile>;
  deleteUserProfile(ownerId?: string): Promise<void>;
  createMemory(params: CreateMemoryParams): Promise<MemoryEntry>;
  savePreference(params: SavePreferenceParams): Promise<MemoryEntry>;
  getMemoryById(id: string, ownerId?: string): Promise<MemoryEntry | null>;
  getRelevantContext(params: GetRelevantContextParams): Promise<MemoryEntry[]>;
  getStyleExamples(params: {
    ownerId?: string;
    taskCategory?: string;
    approvedOnly?: boolean;
    limit?: number;
    includeAll?: boolean;
  }): Promise<StyleExample[]>;
  saveUserFeedback(params: SaveUserFeedbackParams): Promise<{
    example?: StyleExample;
    pendingMemory?: MemoryEntry;
  }>;
  updateMemory(params: UpdateMemoryParams): Promise<MemoryEntry>;
  deleteMemory(id: string, ownerId?: string): Promise<void>;
  updateStyleExample(params: {
    id: string;
    approvalStatus: ApprovalStatus;
    ownerId?: string;
  }): Promise<StyleExample>;
  deleteStyleExample(id: string, ownerId?: string): Promise<void>;
  listMemoryEvents(params?: { ownerId?: string; memoryId?: string; limit?: number }): Promise<MemoryEvent[]>;
  getMemoryOverview(ownerId?: string): Promise<MemoryOverview>;
  saveContextSnapshot(params: {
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
  }): Promise<ContextSnapshot>;
  importContextSnapshots(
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
    ownerId?: string,
  ): Promise<{ imported: number; updated: number }>;
  searchContextSnapshots(params?: {
    ownerId?: string;
    query?: string;
    project?: string;
    source?: ContextSource;
    after?: string;
    before?: string;
    limit?: number;
  }): Promise<ContextSnapshot[]>;
  deleteContextSnapshot(id: string, ownerId?: string): Promise<void>;
}

const CONTRADICTION_PAIRS: Array<[RegExp, RegExp]> = [
  [/\b(concise|shorter|brief|short)\b/i, /\b(detailed|verbose|longer|comprehensive|elaborate)\b/i],
  [/\b(use|prefer)\s+bullet\s+points\b/i, /\b(avoid|no|never use)\s+bullet\s+points\b/i],
  [/\bformal\b/i, /\b(casual|informal|conversational)\b/i],
  [/\bavoid\b.*\b(filler|intensifiers|jargon)\b/i, /\buse\b.*\b(filler|intensifiers|jargon)\b/i],
];

function isContradictory(a: string, b: string): boolean {
  for (const [left, right] of CONTRADICTION_PAIRS) {
    if ((left.test(a) && right.test(b)) || (right.test(a) && left.test(b))) {
      return true;
    }
  }
  return false;
}

function parseJsonRecord(raw: string | null, context: string): Record<string, unknown> | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new WebBridgeError('DATABASE_ERROR', `Malformed JSON object in ${context}`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof WebBridgeError) {
      throw error;
    }
    throw new WebBridgeError('DATABASE_ERROR', `Corrupted JSON in ${context}`, { cause: error });
  }
}

function runDb<T>(operation: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof WebBridgeError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new WebBridgeError('DATABASE_ERROR', `${operation} failed: ${message}`, {
      cause: error,
    });
  }
}

function requireNonEmptyContent(content: string, label = 'Memory content'): string {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new WebBridgeError('VALIDATION_ERROR', `${label} cannot be empty`);
  }
  return trimmed;
}

function mapMemoryRow(row: typeof memories.$inferSelect): MemoryEntry {
  if (!VALID_MEMORY_CATEGORIES.has(row.category as MemoryCategory)) {
    throw new WebBridgeError('DATABASE_ERROR', `Malformed memory record ${row.id}: invalid category`);
  }
  if (!VALID_MEMORY_SOURCES.has(row.source as MemorySource)) {
    throw new WebBridgeError('DATABASE_ERROR', `Malformed memory record ${row.id}: invalid source`);
  }
  if (!VALID_MEMORY_PROVENANCES.has(row.provenance as MemoryProvenance)) {
    throw new WebBridgeError('DATABASE_ERROR', `Malformed memory record ${row.id}: invalid provenance`);
  }
  if (!VALID_APPROVAL_STATUSES.has(row.approvalStatus as ApprovalStatus)) {
    throw new WebBridgeError('DATABASE_ERROR', `Malformed memory record ${row.id}: invalid approvalStatus`);
  }
  if (!row.content.trim()) {
    throw new WebBridgeError('DATABASE_ERROR', `Malformed memory record ${row.id}: empty content`);
  }
  return {
    id: row.id,
    ownerId: row.ownerId,
    category: row.category as MemoryCategory,
    content: row.content,
    confidence: row.confidence,
    source: row.source as MemorySource,
    provenance: row.provenance as MemoryProvenance,
    approvalStatus: row.approvalStatus as ApprovalStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class SqliteMemoryRepository implements MemoryRepository {
  private readonly extractor: PreferenceExtractor;
  private readonly defaultOwnerId: string;

  constructor(
    private readonly db: WebBridgeDatabase,
    extractor?: PreferenceExtractor,
    options?: { defaultOwnerId?: string },
  ) {
    this.extractor = extractor ?? new DeterministicPreferenceExtractor();
    const owner = options?.defaultOwnerId?.trim() || DEFAULT_LOCAL_OWNER_ID;
    this.defaultOwnerId = owner;
  }

  private resolveOwnerId(ownerId?: string): string {
    const resolved = (ownerId ?? this.defaultOwnerId).trim();
    if (!resolved) {
      throw new WebBridgeError('VALIDATION_ERROR', 'Owner identity is required for memory operations');
    }
    return resolved;
  }

  async getUserProfile(
    ownerId?: string,
    options?: { includeIdentity?: boolean },
  ): Promise<UserProfile | null> {
    const owner = this.resolveOwnerId(ownerId);
    return runDb('getUserProfile', () => {
      const row = this.db
        .select()
        .from(userProfile)
        .where(eq(userProfile.ownerId, owner))
        .limit(1)
        .all()[0];
      if (!row) return null;

      const includeIdentity = options?.includeIdentity === true;
      return {
        id: row.id,
        ownerId: row.ownerId,
        ...(includeIdentity && row.displayName ? { displayName: row.displayName } : {}),
        ...(includeIdentity && row.professionalBackground
          ? { professionalBackground: row.professionalBackground }
          : {}),
        writingStyle: row.writingStyle ?? undefined,
        tone: row.tone ?? undefined,
        formattingPreferences: row.formattingPreferences ?? undefined,
        generalPreferences: parseJsonRecord(row.generalPreferencesJson, `user_profile(${row.id})`),
        updatedAt: row.updatedAt,
      };
    });
  }

  async upsertUserProfile(params: UpsertUserProfileParams): Promise<UserProfile> {
    const owner = this.resolveOwnerId(params.ownerId);
    return runDb('upsertUserProfile', () => {
      const now = new Date().toISOString();
      const existing = this.db
        .select()
        .from(userProfile)
        .where(eq(userProfile.ownerId, owner))
        .limit(1)
        .all()[0];

      const id = existing?.id ?? owner;

      const resolveField = (incoming: string | null | undefined, prev: string | null | undefined): string | undefined => {
        if (incoming === null) return undefined;
        if (incoming !== undefined) return incoming;
        return prev ?? undefined;
      };

      const existingGeneral = parseJsonRecord(
        existing?.generalPreferencesJson ?? null,
        `user_profile(${id})`,
      );

    const merged: UserProfile = {
      id,
      ownerId: owner,
      displayName: resolveField(params.displayName, existing?.displayName),
      professionalBackground: resolveField(params.professionalBackground, existing?.professionalBackground),
      writingStyle: resolveField(params.writingStyle, existing?.writingStyle),
      tone: resolveField(params.tone, existing?.tone),
      formattingPreferences: resolveField(params.formattingPreferences, existing?.formattingPreferences),
      generalPreferences:
        params.generalPreferences === null
          ? undefined
          : (params.generalPreferences ?? existingGeneral),
      updatedAt: now,
    };

    const values = {
      id: merged.id,
      ownerId: merged.ownerId,
      displayName: merged.displayName ?? null,
      professionalBackground: merged.professionalBackground ?? null,
      writingStyle: merged.writingStyle ?? null,
      tone: merged.tone ?? null,
      formattingPreferences: merged.formattingPreferences ?? null,
      generalPreferencesJson: merged.generalPreferences
        ? JSON.stringify(merged.generalPreferences)
        : null,
      updatedAt: merged.updatedAt,
    };

    if (existing) {
      this.db
        .update(userProfile)
        .set(values)
        .where(and(eq(userProfile.id, existing.id), eq(userProfile.ownerId, owner)))
        .run();
    } else {
      this.db.insert(userProfile).values(values).run();
    }

    return merged;
    });
  }

  async deleteUserProfile(ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
    runDb('deleteUserProfile', () => {
      this.db.delete(userProfile).where(eq(userProfile.ownerId, owner)).run();
    });
  }

  private insertMemoryWithDedupeAndContradictions(params: {
    owner: string;
    category: MemoryCategory;
    content: string;
    confidence: number;
    source: MemorySource;
    provenance: MemoryProvenance;
    approvalStatus: ApprovalStatus;
    eventMetadata?: Record<string, unknown>;
  }): MemoryEntry {
    const now = new Date().toISOString();
    const normalizedNew = normalizePreferenceText(params.content);

    return this.db.transaction((tx) => {
      const existingActive = tx
        .select()
        .from(memories)
        .where(
          and(
            eq(memories.ownerId, params.owner),
            eq(memories.category, params.category),
            inArray(memories.approvalStatus, ['pending', 'approved']),
          ),
        )
        .all();

      for (const row of existingActive) {
        if (normalizePreferenceText(row.content) === normalizedNew) {
          return mapMemoryRow(row);
        }
      }

      const entry: MemoryEntry = {
        id: randomUUID(),
        ownerId: params.owner,
        category: params.category,
        content: params.content.trim(),
        confidence: params.confidence,
        source: params.source,
        provenance: params.provenance,
        approvalStatus: params.approvalStatus,
        createdAt: now,
        updatedAt: now,
      };

      // Supersede contradictory active memories in the same owner + category when this new memory is active.
      if (params.approvalStatus !== 'rejected') {
        for (const row of existingActive) {
          if (isContradictory(row.content, entry.content)) {
            tx.update(memories)
              .set({ approvalStatus: 'rejected', updatedAt: now })
              .where(and(eq(memories.id, row.id), eq(memories.ownerId, params.owner)))
              .run();
            tx.insert(memoryEvents)
              .values({
                id: randomUUID(),
                ownerId: params.owner,
                eventType: 'rejected',
                memoryId: row.id,
                metadataJson: JSON.stringify({
                  reason: 'superseded_contradiction',
                  supersededBy: entry.id,
                }),
                createdAt: now,
              })
              .run();
          }
        }
      }

      tx.insert(memories).values(entry).run();
      tx.insert(memoryEvents)
        .values({
          id: randomUUID(),
          ownerId: params.owner,
          eventType: 'created',
          memoryId: entry.id,
          metadataJson: JSON.stringify({
            source: entry.source,
            provenance: entry.provenance,
            category: entry.category,
            ...(params.eventMetadata ?? {}),
          }),
          createdAt: now,
        })
        .run();

      return entry;
    });
  }

  async createMemory(params: CreateMemoryParams): Promise<MemoryEntry> {
    const owner = this.resolveOwnerId(params.ownerId);
    const content = requireNonEmptyContent(params.content);
    const source = params.source ?? 'user_explicit';
    const provenance =
      params.provenance ?? (source === 'user_correction' ? 'inferred_from_edit' : 'explicit_statement');

    return runDb('createMemory', () =>
      this.insertMemoryWithDedupeAndContradictions({
        owner,
        category: params.category,
        content,
        confidence: params.confidence ?? (source === 'user_explicit' ? 0.95 : 0.75),
        source,
        provenance,
        approvalStatus: params.approvalStatus ?? (source === 'user_correction' ? 'pending' : 'pending'),
      }),
    );
  }

  async savePreference(params: SavePreferenceParams): Promise<MemoryEntry> {
    const owner = this.resolveOwnerId(params.ownerId);
    const content = requireNonEmptyContent(params.content);
    return runDb('savePreference', () =>
      this.insertMemoryWithDedupeAndContradictions({
        owner,
        category: params.category,
        content,
        confidence: 0.95,
        source: 'user_explicit',
        provenance: 'explicit_statement',
        approvalStatus: params.requireApproval ? 'pending' : 'approved',
      }),
    );
  }

  async getMemoryById(id: string, ownerId?: string): Promise<MemoryEntry | null> {
    const owner = this.resolveOwnerId(ownerId);
    return runDb('getMemoryById', () => {
      const row = this.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, id), eq(memories.ownerId, owner)))
        .limit(1)
        .all()[0];
      return row ? mapMemoryRow(row) : null;
    });
  }

  async getRelevantContext(params: GetRelevantContextParams): Promise<MemoryEntry[]> {
    const owner = this.resolveOwnerId(params.ownerId);
    const hasTaskScope =
      Boolean(params.taskCategory?.trim()) ||
      Boolean(params.categories && params.categories.length > 0) ||
      Boolean(params.query && params.query.trim().length > 0);

    // MND: require meaningful task scope when retrieving approved context; never dump all memories by default.
    if (!hasTaskScope && params.approvedOnly !== false) {
      return [];
    }

    return runDb('getRelevantContext', () => {
      const conditions = [eq(memories.ownerId, owner)];

      if (params.approvedOnly !== false) {
        conditions.push(eq(memories.approvalStatus, 'approved'));
      }

      let effectiveCategories = params.categories;
      if (!effectiveCategories || effectiveCategories.length === 0) {
        effectiveCategories = resolveCategoriesForTask(
          params.taskCategory,
          Boolean(params.includeIdentity),
        );
      } else if (!params.includeIdentity) {
        effectiveCategories = effectiveCategories.filter((c) => c !== 'professional_background');
        if (effectiveCategories.length === 0) {
          return [];
        }
      }

      conditions.push(inArray(memories.category, effectiveCategories));

      if (params.query && params.query.trim().length > 0) {
        conditions.push(like(memories.content, `%${params.query.trim()}%`));
      }

      const rows = this.db
        .select()
        .from(memories)
        .where(and(...conditions))
        .orderBy(desc(memories.updatedAt))
        .limit(params.limit ?? 20)
        .all();

      return rows.map(mapMemoryRow);
    });
  }

  async getStyleExamples(params: {
    ownerId?: string;
    taskCategory?: string;
    approvedOnly?: boolean;
    limit?: number;
    includeAll?: boolean;
  }): Promise<StyleExample[]> {
    const owner = this.resolveOwnerId(params.ownerId);
    const taskCategory = params.taskCategory?.trim();
    if (!taskCategory && !params.includeAll) {
      return [];
    }

    const conditions = [eq(examples.ownerId, owner)];
    if (taskCategory) {
      conditions.push(eq(examples.taskCategory, taskCategory));
    }
    if (!params.includeAll && params.approvedOnly !== false) {
      conditions.push(eq(examples.approvalStatus, 'approved'));
    }

    const effectiveLimit = params.includeAll
      ? (params.limit ?? 20)
      : Math.min(params.limit ?? 3, 5);

    return runDb('getStyleExamples', () => {
      const rows = this.db
        .select()
        .from(examples)
        .where(and(...conditions))
        .orderBy(desc(examples.createdAt))
        .limit(effectiveLimit)
        .all();

      return rows.map((row) => {
        if (!VALID_APPROVAL_STATUSES.has(row.approvalStatus as ApprovalStatus)) {
          throw new WebBridgeError(
            'DATABASE_ERROR',
            `Malformed style example record ${row.id}: invalid approvalStatus`,
          );
        }
        return {
          id: row.id,
          ownerId: row.ownerId,
          taskCategory: row.taskCategory,
          originalContent: row.originalContent,
          revisedContent: row.revisedContent,
          approvalStatus: row.approvalStatus as ApprovalStatus,
          createdAt: row.createdAt,
        };
      });
    });
  }

  async saveUserFeedback(params: SaveUserFeedbackParams): Promise<{
    example?: StyleExample;
    pendingMemory?: MemoryEntry;
  }> {
    const owner = this.resolveOwnerId(params.ownerId);
    const now = new Date().toISOString();
    const originalTrimmed = params.originalContent?.trim() ?? '';
    const revisedTrimmed = requireNonEmptyContent(params.revisedContent, 'Revised content');

    const hasGenuineRevision =
      originalTrimmed.length > 0 && revisedTrimmed.length > 0 && originalTrimmed !== revisedTrimmed;

    // Never fabricate an original draft when only a direct preference was supplied.
    if (!hasGenuineRevision) {
      const explicitPref = params.extractedPreference ?? {
        category: 'writing_preference' as MemoryCategory,
        content: revisedTrimmed,
      };
      const prefContent = requireNonEmptyContent(explicitPref.content, 'Preference content');
      const entry = runDb('saveUserFeedback', () =>
        this.insertMemoryWithDedupeAndContradictions({
          owner,
          category: explicitPref.category,
          content: prefContent,
          confidence: 0.9,
          source: 'user_explicit',
          provenance: 'explicit_statement',
          approvalStatus: 'pending',
          eventMetadata: { taskCategory: params.taskCategory },
        }),
      );
      return { pendingMemory: entry };
    }

    const inferred = params.extractedPreference
      ? {
          category: params.extractedPreference.category,
          content: requireNonEmptyContent(params.extractedPreference.content, 'Preference content'),
          confidence: 0.75,
        }
      : await this.extractor.extract({
          taskCategory: params.taskCategory,
          originalContent: originalTrimmed,
          revisedContent: revisedTrimmed,
        });

    const example: StyleExample = {
      id: randomUUID(),
      ownerId: owner,
      taskCategory: params.taskCategory,
      originalContent: originalTrimmed,
      revisedContent: revisedTrimmed,
      approvalStatus: 'pending',
      createdAt: now,
    };

    return runDb('saveUserFeedback', () =>
      this.db.transaction((tx) => {
        tx.insert(examples).values(example).run();

        let pendingMemory: MemoryEntry | undefined;
        if (inferred) {
          pendingMemory = this.insertMemoryWithDedupeAndContradictions({
            owner,
            category: inferred.category,
            content: inferred.content,
            confidence: inferred.confidence,
            source: 'user_correction',
            provenance: 'inferred_from_edit',
            approvalStatus: 'pending',
            eventMetadata: { taskCategory: params.taskCategory, exampleId: example.id },
          });
        }

        return { example, pendingMemory };
      }),
    );
  }

  async updateMemory(params: UpdateMemoryParams): Promise<MemoryEntry> {
    const owner = this.resolveOwnerId(params.ownerId);
    const trimmedContent =
      params.content !== undefined ? requireNonEmptyContent(params.content) : undefined;
    return runDb('updateMemory', () =>
      this.db.transaction((tx) => {
        const row = tx
          .select()
          .from(memories)
          .where(and(eq(memories.id, params.id), eq(memories.ownerId, owner)))
          .limit(1)
          .all()[0];
        if (!row) {
          throw new WebBridgeError('NOT_FOUND', `Memory entry ${params.id} not found`);
        }

        const existing = mapMemoryRow(row);
        const now = new Date().toISOString();
        const updated: MemoryEntry = {
          id: existing.id,
          ownerId: existing.ownerId,
          category: params.category ?? existing.category,
          content: trimmedContent ?? existing.content,
          confidence: existing.confidence,
          source: existing.source,
          provenance: existing.provenance,
          approvalStatus: params.approvalStatus ?? existing.approvalStatus,
          createdAt: existing.createdAt,
          updatedAt: now,
        };

      tx.update(memories)
        .set({
          category: updated.category,
          content: updated.content,
          approvalStatus: updated.approvalStatus,
          updatedAt: updated.updatedAt,
        })
        .where(and(eq(memories.id, params.id), eq(memories.ownerId, owner)))
        .run();

      // If this memory is active and its content/category was edited, supersede any contradictory active memories.
      if (updated.approvalStatus !== 'rejected') {
        const siblings = tx
          .select()
          .from(memories)
          .where(
            and(
              eq(memories.ownerId, owner),
              eq(memories.category, updated.category),
              ne(memories.id, updated.id),
              inArray(memories.approvalStatus, ['pending', 'approved']),
            ),
          )
          .all();

        for (const sibling of siblings) {
          if (isContradictory(sibling.content, updated.content)) {
            tx.update(memories)
              .set({ approvalStatus: 'rejected', updatedAt: now })
              .where(and(eq(memories.id, sibling.id), eq(memories.ownerId, owner)))
              .run();
            tx.insert(memoryEvents)
              .values({
                id: randomUUID(),
                ownerId: owner,
                eventType: 'rejected',
                memoryId: sibling.id,
                metadataJson: JSON.stringify({
                  reason: 'superseded_contradiction',
                  supersededBy: updated.id,
                }),
                createdAt: now,
              })
              .run();
          }
        }
      }

      const eventType: MemoryEventType =
        params.approvalStatus === 'approved'
          ? 'approved'
          : params.approvalStatus === 'rejected'
            ? 'rejected'
            : 'updated';

      tx.insert(memoryEvents)
        .values({
          id: randomUUID(),
          ownerId: owner,
          eventType,
          memoryId: updated.id,
          createdAt: now,
        })
        .run();

      return updated;
    }),
    );
  }

  async deleteMemory(id: string, ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
    runDb('deleteMemory', () =>
      this.db.transaction((tx) => {
        const existing = tx
          .select()
          .from(memories)
          .where(and(eq(memories.id, id), eq(memories.ownerId, owner)))
          .limit(1)
          .all()[0];
        if (!existing) {
          throw new WebBridgeError('NOT_FOUND', `Memory entry ${id} not found`);
        }

        const now = new Date().toISOString();
        tx.delete(memories).where(and(eq(memories.id, id), eq(memories.ownerId, owner))).run();
        tx.insert(memoryEvents)
          .values({
            id: randomUUID(),
            ownerId: owner,
            eventType: 'deleted',
            memoryId: null,
            metadataJson: JSON.stringify({ deletedMemoryId: id }),
            createdAt: now,
          })
          .run();
      }),
    );
  }

  async updateStyleExample(params: {
    id: string;
    approvalStatus: ApprovalStatus;
    ownerId?: string;
  }): Promise<StyleExample> {
    const owner = this.resolveOwnerId(params.ownerId);
    return runDb('updateStyleExample', () => {
      const existing = this.db
        .select()
        .from(examples)
        .where(and(eq(examples.id, params.id), eq(examples.ownerId, owner)))
        .limit(1)
        .all()[0];
      if (!existing) {
        throw new WebBridgeError('NOT_FOUND', `Style example ${params.id} not found`);
      }

      this.db
        .update(examples)
        .set({ approvalStatus: params.approvalStatus })
        .where(and(eq(examples.id, params.id), eq(examples.ownerId, owner)))
        .run();

      return {
        id: existing.id,
        ownerId: existing.ownerId,
        taskCategory: existing.taskCategory,
        originalContent: existing.originalContent,
        revisedContent: existing.revisedContent,
        approvalStatus: params.approvalStatus,
        createdAt: existing.createdAt,
      };
    });
  }

  async deleteStyleExample(id: string, ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
    runDb('deleteStyleExample', () => {
      const existing = this.db
        .select()
        .from(examples)
        .where(and(eq(examples.id, id), eq(examples.ownerId, owner)))
        .limit(1)
        .all()[0];
      if (!existing) {
        throw new WebBridgeError('NOT_FOUND', `Style example ${id} not found`);
      }
      this.db.delete(examples).where(and(eq(examples.id, id), eq(examples.ownerId, owner))).run();
    });
  }

  async listMemoryEvents(params?: {
    ownerId?: string;
    memoryId?: string;
    limit?: number;
  }): Promise<MemoryEvent[]> {
    const owner = this.resolveOwnerId(params?.ownerId);
    return runDb('listMemoryEvents', () => {
      const conditions = [eq(memoryEvents.ownerId, owner)];
      if (params?.memoryId) {
        conditions.push(eq(memoryEvents.memoryId, params.memoryId));
      }

      const rows = this.db
        .select()
        .from(memoryEvents)
        .where(and(...conditions))
        .orderBy(desc(memoryEvents.createdAt))
        .limit(params?.limit ?? 50)
        .all();

      return rows.map((row) => {
        if (!VALID_MEMORY_EVENT_TYPES.has(row.eventType as MemoryEventType)) {
          throw new WebBridgeError('DATABASE_ERROR', `Malformed memory event ${row.id}: invalid eventType`);
        }
        return {
          id: row.id,
          ownerId: row.ownerId,
          eventType: row.eventType as MemoryEventType,
          memoryId: row.memoryId ?? undefined,
          metadata: parseJsonRecord(row.metadataJson, `memory_events(${row.id})`),
          createdAt: row.createdAt,
        };
      });
    });
  }

  async getMemoryOverview(ownerId?: string): Promise<MemoryOverview> {
    const owner = this.resolveOwnerId(ownerId);
    const profile = await this.getUserProfile(owner, { includeIdentity: true });
    const { approvedMemories, pendingMemories } = runDb('getMemoryOverview', () => ({
      approvedMemories: this.db
        .select()
        .from(memories)
        .where(and(eq(memories.ownerId, owner), eq(memories.approvalStatus, 'approved')))
        .orderBy(desc(memories.updatedAt))
        .limit(50)
        .all()
        .map(mapMemoryRow),
      pendingMemories: this.db
        .select()
        .from(memories)
        .where(and(eq(memories.ownerId, owner), eq(memories.approvalStatus, 'pending')))
        .orderBy(desc(memories.createdAt))
        .limit(50)
        .all()
        .map(mapMemoryRow),
    }));

    const savedExamples = await this.getStyleExamples({ ownerId: owner, limit: 20, includeAll: true });

    return {
      profile,
      approvedMemories,
      pendingMemories,
      examples: savedExamples,
    };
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
    const owner = this.resolveOwnerId(params.ownerId);
    const title = requireNonEmptyContent(params.title, 'Context title');
    const summary = requireNonEmptyContent(params.summary, 'Context summary');
    const externalId = params.externalId?.trim() || undefined;
    const url = params.url?.trim() || undefined;
    const project = params.project?.trim() || undefined;
    const tags = Array.from(
      new Set((params.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0)),
    );
    const now = new Date().toISOString();
    const occurredAt = params.occurredAt?.trim() || now;

    return runDb('saveContextSnapshot', () =>
      this.db.transaction((tx) => {
        if (externalId) {
          const existing = tx
            .select()
            .from(contextSnapshots)
            .where(
              and(
                eq(contextSnapshots.ownerId, owner),
                eq(contextSnapshots.source, params.source),
                eq(contextSnapshots.externalId, externalId),
              ),
            )
            .limit(1)
            .all()[0];

          if (existing) {
            const updated: ContextSnapshot = {
              id: existing.id,
              ownerId: owner,
              source: params.source,
              externalId,
              ...(url ? { url } : existing.url ? { url: existing.url } : {}),
              ...(project ? { project } : existing.project ? { project: existing.project } : {}),
              title,
              summary,
              tags,
              ...(params.messageCount !== undefined
                ? { messageCount: params.messageCount }
                : existing.messageCount !== null
                  ? { messageCount: existing.messageCount }
                  : {}),
              occurredAt,
              createdAt: existing.createdAt,
              updatedAt: now,
            };
            tx.update(contextSnapshots)
              .set({
                url: updated.url ?? null,
                project: updated.project ?? null,
                title: updated.title,
                summary: updated.summary,
                tagsJson: JSON.stringify(updated.tags),
                messageCount: updated.messageCount ?? null,
                occurredAt: updated.occurredAt,
                updatedAt: now,
              })
              .where(and(eq(contextSnapshots.id, existing.id), eq(contextSnapshots.ownerId, owner)))
              .run();
            return updated;
          }
        }

        const entry: ContextSnapshot = {
          id: randomUUID(),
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

        tx.insert(contextSnapshots)
          .values({
            id: entry.id,
            ownerId: owner,
            source: entry.source,
            externalId: externalId ?? null,
            url: url ?? null,
            project: project ?? null,
            title: entry.title,
            summary: entry.summary,
            tagsJson: JSON.stringify(entry.tags),
            messageCount: params.messageCount ?? null,
            occurredAt,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        return entry;
      }),
    );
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
    ownerId?: string,
  ): Promise<{ imported: number; updated: number }> {
    const owner = this.resolveOwnerId(ownerId);
    if (items.length === 0) {
      return { imported: 0, updated: 0 };
    }

    return runDb('importContextSnapshots', () =>
      this.db.transaction((tx) => {
        const existingRows = tx
          .select({
            id: contextSnapshots.id,
            source: contextSnapshots.source,
            externalId: contextSnapshots.externalId,
            url: contextSnapshots.url,
            project: contextSnapshots.project,
            messageCount: contextSnapshots.messageCount,
          })
          .from(contextSnapshots)
          .where(eq(contextSnapshots.ownerId, owner))
          .all();

        const byKey = new Map<string, (typeof existingRows)[number]>();
        for (const row of existingRows) {
          if (row.externalId) {
            byKey.set(`${row.source}:${row.externalId}`, row);
          }
        }

        let imported = 0;
        let updated = 0;
        const now = new Date().toISOString();

        for (const raw of items) {
          const title = requireNonEmptyContent(raw.title, 'Context title');
          const summary = requireNonEmptyContent(raw.summary, 'Context summary');
          const extId = raw.externalId?.trim() || undefined;
          const url = raw.url?.trim() || undefined;
          const project = raw.project?.trim() || undefined;
          const tagsJson = JSON.stringify(
            Array.from(new Set((raw.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0))),
          );
          const occurredAt = raw.occurredAt?.trim() || now;
          const key = extId ? `${raw.source}:${extId}` : '';
          const existing = key ? byKey.get(key) : undefined;

          if (existing) {
            tx.update(contextSnapshots)
              .set({
                url: url ?? existing.url ?? null,
                project: project ?? existing.project ?? null,
                title,
                summary,
                tagsJson,
                messageCount: raw.messageCount ?? existing.messageCount ?? null,
                occurredAt,
                updatedAt: now,
              })
              .where(and(eq(contextSnapshots.id, existing.id), eq(contextSnapshots.ownerId, owner)))
              .run();
            updated += 1;
          } else {
            const newId = randomUUID();
            tx.insert(contextSnapshots)
              .values({
                id: newId,
                ownerId: owner,
                source: raw.source,
                externalId: extId ?? null,
                url: url ?? null,
                project: project ?? null,
                title,
                summary,
                tagsJson,
                messageCount: raw.messageCount ?? null,
                occurredAt,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            imported += 1;
            if (key) {
              byKey.set(key, {
                id: newId,
                source: raw.source,
                externalId: extId!,
                url: url ?? null,
                project: project ?? null,
                messageCount: raw.messageCount ?? null,
              });
            }
          }
        }

        return { imported, updated };
      }),
    );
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
    const owner = this.resolveOwnerId(params?.ownerId);
    const queryLower = params?.query?.trim().toLowerCase() ?? '';
    const projectLower = params?.project?.trim().toLowerCase() ?? '';
    const afterMs = params?.after ? Date.parse(params.after) : Number.NaN;
    const beforeMs = params?.before ? Date.parse(params.before) : Number.NaN;

    return runDb('searchContextSnapshots', () => {
      const conditions = [eq(contextSnapshots.ownerId, owner)];
      if (params?.source) {
        conditions.push(eq(contextSnapshots.source, params.source));
      }
      if (!Number.isNaN(afterMs) && params?.after) {
        conditions.push(gte(contextSnapshots.occurredAt, new Date(afterMs).toISOString()));
      }
      if (!Number.isNaN(beforeMs) && params?.before) {
        conditions.push(lte(contextSnapshots.occurredAt, new Date(beforeMs).toISOString()));
      }
      const rows = this.db
        .select()
        .from(contextSnapshots)
        .where(and(...conditions))
        .orderBy(desc(contextSnapshots.occurredAt), desc(contextSnapshots.updatedAt))
        .all();

      const parsed = rows.map((row): ContextSnapshot => {
        let tags: string[] = [];
        try {
          const rawTags: unknown = JSON.parse(row.tagsJson || '[]');
          if (Array.isArray(rawTags)) {
            tags = rawTags.filter((t): t is string => typeof t === 'string');
          }
        } catch {
          throw new WebBridgeError('DATABASE_ERROR', `Corrupted tagsJson in context_snapshots(${row.id})`);
        }
        return {
          id: row.id,
          ownerId: row.ownerId,
          source: row.source as ContextSource,
          ...(row.externalId ? { externalId: row.externalId } : {}),
          ...(row.url ? { url: row.url } : {}),
          ...(row.project ? { project: row.project } : {}),
          title: row.title,
          summary: row.summary,
          tags,
          ...(row.messageCount !== null && row.messageCount !== undefined
            ? { messageCount: row.messageCount }
            : {}),
          occurredAt: row.occurredAt || row.createdAt,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      });

      return parsed
        .filter((item) => {
          if (projectLower && (item.project ?? '').toLowerCase() !== projectLower) {
            return false;
          }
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
        .slice(0, params?.limit ?? 15);
    });
  }

  async deleteContextSnapshot(id: string, ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
    runDb('deleteContextSnapshot', () => {
      const existing = this.db
        .select()
        .from(contextSnapshots)
        .where(and(eq(contextSnapshots.id, id), eq(contextSnapshots.ownerId, owner)))
        .limit(1)
        .all()[0];
      if (!existing) {
        throw new WebBridgeError('NOT_FOUND', `Context snapshot ${id} not found`);
      }
      this.db
        .delete(contextSnapshots)
        .where(and(eq(contextSnapshots.id, id), eq(contextSnapshots.ownerId, owner)))
        .run();
    });
  }
}
