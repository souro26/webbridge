import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, like, ne } from 'drizzle-orm';
import type {
  ApprovalStatus,
  MemoryCategory,
  MemoryEntry,
  MemoryEvent,
  MemoryEventType,
  MemoryProvenance,
  MemorySource,
  StyleExample,
  UserProfile,
} from '@webbridge/shared';
import { WebBridgeError } from '@webbridge/shared';
import type { WebBridgeDatabase } from './db/client.js';
import { examples, memories, memoryEvents, userProfile } from './db/schema.js';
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
}

function normalizePreferenceText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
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

function mapMemoryRow(row: typeof memories.$inferSelect): MemoryEntry {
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
      generalPreferences: row.generalPreferencesJson
        ? (JSON.parse(row.generalPreferencesJson) as Record<string, unknown>)
        : undefined,
      updatedAt: row.updatedAt,
    };
  }

  async upsertUserProfile(params: UpsertUserProfileParams): Promise<UserProfile> {
    const owner = this.resolveOwnerId(params.ownerId);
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

    const existingGeneral = existing?.generalPreferencesJson
      ? (JSON.parse(existing.generalPreferencesJson) as Record<string, unknown>)
      : undefined;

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
  }

  async deleteUserProfile(ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
    this.db.delete(userProfile).where(eq(userProfile.ownerId, owner)).run();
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
    const source = params.source ?? 'user_explicit';
    const provenance =
      params.provenance ?? (source === 'user_correction' ? 'inferred_from_edit' : 'explicit_statement');

    return this.insertMemoryWithDedupeAndContradictions({
      owner,
      category: params.category,
      content: params.content,
      confidence: params.confidence ?? (source === 'user_explicit' ? 0.95 : 0.75),
      source,
      provenance,
      approvalStatus: params.approvalStatus ?? (source === 'user_correction' ? 'pending' : 'pending'),
    });
  }

  async savePreference(params: SavePreferenceParams): Promise<MemoryEntry> {
    const owner = this.resolveOwnerId(params.ownerId);
    return this.insertMemoryWithDedupeAndContradictions({
      owner,
      category: params.category,
      content: params.content,
      confidence: 0.95,
      source: 'user_explicit',
      provenance: 'explicit_statement',
      approvalStatus: params.requireApproval ? 'pending' : 'approved',
    });
  }

  async getMemoryById(id: string, ownerId?: string): Promise<MemoryEntry | null> {
    const owner = this.resolveOwnerId(ownerId);
    const row = this.db
      .select()
      .from(memories)
      .where(and(eq(memories.id, id), eq(memories.ownerId, owner)))
      .limit(1)
      .all()[0];
    return row ? mapMemoryRow(row) : null;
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

    const conditions = [eq(memories.ownerId, owner)];

    if (params.approvedOnly !== false) {
      conditions.push(eq(memories.approvalStatus, 'approved'));
    }

const CODING_TASKS = new Set([
  'coding',
  'code',
  'code_review',
  'debugging',
  'engineering',
  'software',
  'architecture',
  'refactor',
  'testing',
  'typescript',
  'javascript',
  'python',
]);

const WRITING_TASKS = new Set([
  'writing',
  'cover_letter',
  'blog',
  'essay',
  'article',
  'documentation',
  'docs',
  'summary',
  'copywriting',
]);

const COMMUNICATION_TASKS = new Set([
  'communication',
  'email',
  'slack',
  'message',
  'outreach',
  'reply',
  'support',
]);

const HABIT_TASKS = new Set(['workflow', 'working_habit', 'planning', 'process', 'productivity']);

function resolveCategoriesForTask(
  taskCategory: string | undefined,
  includeIdentity: boolean,
): MemoryCategory[] {
  const normalized = taskCategory?.trim().toLowerCase() ?? '';
  let categories: MemoryCategory[];

  if (CODING_TASKS.has(normalized)) {
    categories = [
      'technical_preference',
      'technical_description',
      'working_habit',
      'repeated_correction',
    ];
  } else if (WRITING_TASKS.has(normalized)) {
    categories = [
      'writing_preference',
      'tone_formatting',
      'communication_preference',
      'repeated_correction',
      'approved_example',
    ];
  } else if (COMMUNICATION_TASKS.has(normalized)) {
    categories = [
      'communication_preference',
      'tone_formatting',
      'writing_preference',
      'working_habit',
      'repeated_correction',
      'approved_example',
    ];
  } else if (HABIT_TASKS.has(normalized)) {
    categories = ['working_habit', 'communication_preference', 'repeated_correction'];
  } else {
    categories = [
      'writing_preference',
      'communication_preference',
      'technical_preference',
      'working_habit',
      'tone_formatting',
      'technical_description',
      'repeated_correction',
      'approved_example',
    ];
  }

  if (includeIdentity) {
    categories.push('professional_background');
  }
  return categories;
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

    const rows = this.db
      .select()
      .from(examples)
      .where(and(...conditions))
      .orderBy(desc(examples.createdAt))
      .limit(effectiveLimit)
      .all();

    return rows.map((row) => ({
      id: row.id,
      ownerId: row.ownerId,
      taskCategory: row.taskCategory,
      originalContent: row.originalContent,
      revisedContent: row.revisedContent,
      approvalStatus: row.approvalStatus as ApprovalStatus,
      createdAt: row.createdAt,
    }));
  }

  async saveUserFeedback(params: SaveUserFeedbackParams): Promise<{
    example?: StyleExample;
    pendingMemory?: MemoryEntry;
  }> {
    const owner = this.resolveOwnerId(params.ownerId);
    const now = new Date().toISOString();
    const originalTrimmed = params.originalContent?.trim() ?? '';
    const revisedTrimmed = params.revisedContent.trim();

    const hasGenuineRevision =
      originalTrimmed.length > 0 && revisedTrimmed.length > 0 && originalTrimmed !== revisedTrimmed;

    // Never fabricate an original draft when only a direct preference was supplied.
    if (!hasGenuineRevision) {
      const explicitPref = params.extractedPreference ?? {
        category: 'writing_preference' as MemoryCategory,
        content: revisedTrimmed,
      };
      const entry = this.insertMemoryWithDedupeAndContradictions({
        owner,
        category: explicitPref.category,
        content: explicitPref.content,
        confidence: 0.9,
        source: 'user_explicit',
        provenance: 'explicit_statement',
        approvalStatus: 'pending',
        eventMetadata: { taskCategory: params.taskCategory },
      });
      return { pendingMemory: entry };
    }

    const example: StyleExample = {
      id: randomUUID(),
      ownerId: owner,
      taskCategory: params.taskCategory,
      originalContent: originalTrimmed,
      revisedContent: revisedTrimmed,
      approvalStatus: 'pending',
      createdAt: now,
    };

    this.db.insert(examples).values(example).run();

    const inferred = params.extractedPreference
      ? {
          category: params.extractedPreference.category,
          content: params.extractedPreference.content,
          confidence: 0.75,
        }
      : await this.extractor.extract({
          taskCategory: params.taskCategory,
          originalContent: originalTrimmed,
          revisedContent: revisedTrimmed,
        });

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
  }

  async updateMemory(params: UpdateMemoryParams): Promise<MemoryEntry> {
    const owner = this.resolveOwnerId(params.ownerId);
    return this.db.transaction((tx) => {
      const row = tx
        .select()
        .from(memories)
        .where(and(eq(memories.id, params.id), eq(memories.ownerId, owner)))
        .limit(1)
        .all()[0];
      if (!row) {
        throw new WebBridgeError('NOT_FOUND', `Memory entry ${params.id} not found`);
      }

      const now = new Date().toISOString();
      const updated: MemoryEntry = {
        id: row.id,
        ownerId: row.ownerId,
        category: params.category ?? (row.category as MemoryCategory),
        content: params.content !== undefined ? params.content.trim() : row.content,
        confidence: row.confidence,
        source: row.source as MemorySource,
        provenance: row.provenance as MemoryProvenance,
        approvalStatus: params.approvalStatus ?? (row.approvalStatus as ApprovalStatus),
        createdAt: row.createdAt,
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
    });
  }

  async deleteMemory(id: string, ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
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
    });
  }

  async updateStyleExample(params: {
    id: string;
    approvalStatus: ApprovalStatus;
    ownerId?: string;
  }): Promise<StyleExample> {
    const owner = this.resolveOwnerId(params.ownerId);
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
  }

  async deleteStyleExample(id: string, ownerId?: string): Promise<void> {
    const owner = this.resolveOwnerId(ownerId);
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
  }

  async listMemoryEvents(params?: {
    ownerId?: string;
    memoryId?: string;
    limit?: number;
  }): Promise<MemoryEvent[]> {
    const owner = this.resolveOwnerId(params?.ownerId);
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

    return rows.map((row) => ({
      id: row.id,
      ownerId: row.ownerId,
      eventType: row.eventType as MemoryEventType,
      memoryId: row.memoryId ?? undefined,
      metadata: row.metadataJson
        ? (JSON.parse(row.metadataJson) as Record<string, unknown>)
        : undefined,
      createdAt: row.createdAt,
    }));
  }

  async getMemoryOverview(ownerId?: string): Promise<MemoryOverview> {
    const owner = this.resolveOwnerId(ownerId);
    const profile = await this.getUserProfile(owner, { includeIdentity: true });
    const approvedMemories = this.db
      .select()
      .from(memories)
      .where(and(eq(memories.ownerId, owner), eq(memories.approvalStatus, 'approved')))
      .orderBy(desc(memories.updatedAt))
      .limit(50)
      .all()
      .map(mapMemoryRow);

    const pendingMemories = this.db
      .select()
      .from(memories)
      .where(and(eq(memories.ownerId, owner), eq(memories.approvalStatus, 'pending')))
      .orderBy(desc(memories.createdAt))
      .limit(50)
      .all()
      .map(mapMemoryRow);

    const savedExamples = await this.getStyleExamples({ ownerId: owner, limit: 20, includeAll: true });

    return {
      profile,
      approvedMemories,
      pendingMemories,
      examples: savedExamples,
    };
  }
}
