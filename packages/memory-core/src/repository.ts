import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, like } from 'drizzle-orm';
import type {
  ApprovalStatus,
  MemoryCategory,
  MemoryEntry,
  MemoryEvent,
  MemoryEventType,
  MemorySource,
  StyleExample,
  UserProfile,
} from '@webbridge/shared';
import { WebBridgeError } from '@webbridge/shared';
import type { WebBridgeDatabase } from './db/client.js';
import { examples, memories, memoryEvents, userProfile } from './db/schema.js';
import { DeterministicPreferenceExtractor, type PreferenceExtractor } from './extractor.js';

export interface UpsertUserProfileParams {
  id?: string;
  displayName?: string;
  writingStyle?: string;
  tone?: string;
  formattingPreferences?: string;
  generalPreferences?: Record<string, unknown>;
}

export interface CreateMemoryParams {
  category: MemoryCategory;
  content: string;
  confidence?: number;
  source?: MemorySource;
  approvalStatus?: ApprovalStatus;
}

export interface GetRelevantContextParams {
  taskCategory?: string;
  categories?: MemoryCategory[];
  query?: string;
  approvedOnly?: boolean;
  limit?: number;
}

export interface MemoryOverview {
  profile: UserProfile | null;
  approvedMemories: MemoryEntry[];
  pendingMemories: MemoryEntry[];
  examples: StyleExample[];
}

export interface SaveUserFeedbackParams {
  taskCategory: string;
  originalContent: string;
  revisedContent: string;
  extractedPreference?: {
    category: MemoryCategory;
    content: string;
  };
}

export interface UpdateMemoryParams {
  id: string;
  content?: string;
  category?: MemoryCategory;
  approvalStatus?: ApprovalStatus;
}

export interface MemoryRepository {
  getUserProfile(): Promise<UserProfile | null>;
  upsertUserProfile(params: UpsertUserProfileParams): Promise<UserProfile>;
  createMemory(params: CreateMemoryParams): Promise<MemoryEntry>;
  getMemoryById(id: string): Promise<MemoryEntry | null>;
  getRelevantContext(params: GetRelevantContextParams): Promise<MemoryEntry[]>;
  getStyleExamples(params: { taskCategory?: string; limit?: number }): Promise<StyleExample[]>;
  saveUserFeedback(params: SaveUserFeedbackParams): Promise<{
    example: StyleExample;
    pendingMemory?: MemoryEntry;
  }>;
  updateMemory(params: UpdateMemoryParams): Promise<MemoryEntry>;
  deleteMemory(id: string): Promise<void>;
  listMemoryEvents(params?: { memoryId?: string; limit?: number }): Promise<MemoryEvent[]>;
  getMemoryOverview(): Promise<MemoryOverview>;
}

function mapMemoryRow(row: typeof memories.$inferSelect): MemoryEntry {
  return {
    id: row.id,
    category: row.category as MemoryCategory,
    content: row.content,
    confidence: row.confidence,
    source: row.source as MemorySource,
    approvalStatus: row.approvalStatus as ApprovalStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class SqliteMemoryRepository implements MemoryRepository {
  private readonly extractor: PreferenceExtractor;

  constructor(
    private readonly db: WebBridgeDatabase,
    extractor?: PreferenceExtractor,
  ) {
    this.extractor = extractor ?? new DeterministicPreferenceExtractor();
  }

  async getUserProfile(): Promise<UserProfile | null> {
    const rows = this.db.select().from(userProfile).limit(1).all();
    const row = rows[0];
    if (!row) return null;

    return {
      id: row.id,
      displayName: row.displayName ?? undefined,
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
    const id = params.id ?? 'default';
    const now = new Date().toISOString();
    const existing = this.db
      .select()
      .from(userProfile)
      .where(eq(userProfile.id, id))
      .limit(1)
      .all()[0];

    const merged: UserProfile = {
      id,
      displayName: params.displayName ?? existing?.displayName ?? undefined,
      writingStyle: params.writingStyle ?? existing?.writingStyle ?? undefined,
      tone: params.tone ?? existing?.tone ?? undefined,
      formattingPreferences:
        params.formattingPreferences ?? existing?.formattingPreferences ?? undefined,
      generalPreferences:
        params.generalPreferences ??
        (existing?.generalPreferencesJson
          ? (JSON.parse(existing.generalPreferencesJson) as Record<string, unknown>)
          : undefined),
      updatedAt: now,
    };

    const values = {
      id: merged.id,
      displayName: merged.displayName ?? null,
      writingStyle: merged.writingStyle ?? null,
      tone: merged.tone ?? null,
      formattingPreferences: merged.formattingPreferences ?? null,
      generalPreferencesJson: merged.generalPreferences
        ? JSON.stringify(merged.generalPreferences)
        : null,
      updatedAt: merged.updatedAt,
    };

    if (existing) {
      this.db.update(userProfile).set(values).where(eq(userProfile.id, id)).run();
    } else {
      this.db.insert(userProfile).values(values).run();
    }

    return merged;
  }

  async createMemory(params: CreateMemoryParams): Promise<MemoryEntry> {
    const now = new Date().toISOString();
    const entry: MemoryEntry = {
      id: randomUUID(),
      category: params.category,
      content: params.content,
      confidence: params.confidence ?? 0.8,
      source: params.source ?? 'user_explicit',
      approvalStatus: params.approvalStatus ?? 'pending',
      createdAt: now,
      updatedAt: now,
    };

    this.db.transaction((tx) => {
      tx.insert(memories).values(entry).run();
      tx.insert(memoryEvents)
        .values({
          id: randomUUID(),
          eventType: 'created',
          memoryId: entry.id,
          metadataJson: JSON.stringify({ source: entry.source, category: entry.category }),
          createdAt: now,
        })
        .run();
    });

    return entry;
  }

  async getMemoryById(id: string): Promise<MemoryEntry | null> {
    const row = this.db.select().from(memories).where(eq(memories.id, id)).limit(1).all()[0];
    return row ? mapMemoryRow(row) : null;
  }

  async getRelevantContext(params: GetRelevantContextParams): Promise<MemoryEntry[]> {
    const conditions = [];
    if (params.approvedOnly !== false) {
      conditions.push(eq(memories.approvalStatus, 'approved'));
    }

    const effectiveCategories =
      params.categories && params.categories.length > 0
        ? params.categories
        : params.taskCategory
          ? ([
              'writing_preference',
              'tone_formatting',
              'technical_description',
              'professional_background',
              'repeated_correction',
              'approved_example',
            ] as MemoryCategory[])
          : undefined;

    if (effectiveCategories && effectiveCategories.length > 0) {
      conditions.push(inArray(memories.category, effectiveCategories));
    }
    if (params.query && params.query.trim().length > 0) {
      conditions.push(like(memories.content, `%${params.query.trim()}%`));
    }

    const rows = this.db
      .select()
      .from(memories)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(memories.updatedAt))
      .limit(params.limit ?? 20)
      .all();

    return rows.map(mapMemoryRow);
  }

  async getStyleExamples(params: { taskCategory?: string; limit?: number }): Promise<StyleExample[]> {
    const rows = this.db
      .select()
      .from(examples)
      .where(params.taskCategory ? eq(examples.taskCategory, params.taskCategory) : undefined)
      .orderBy(desc(examples.createdAt))
      .limit(params.limit ?? 5)
      .all();

    return rows.map((row) => ({
      id: row.id,
      taskCategory: row.taskCategory,
      originalContent: row.originalContent,
      revisedContent: row.revisedContent,
      createdAt: row.createdAt,
    }));
  }

  async saveUserFeedback(params: SaveUserFeedbackParams): Promise<{
    example: StyleExample;
    pendingMemory?: MemoryEntry;
  }> {
    const now = new Date().toISOString();
    const example: StyleExample = {
      id: randomUUID(),
      taskCategory: params.taskCategory,
      originalContent: params.originalContent,
      revisedContent: params.revisedContent,
      createdAt: now,
    };

    const inferred = params.extractedPreference
      ? {
          category: params.extractedPreference.category,
          content: params.extractedPreference.content,
          confidence: 0.75,
        }
      : await this.extractor.extract({
          taskCategory: params.taskCategory,
          originalContent: params.originalContent,
          revisedContent: params.revisedContent,
        });

    let pendingMemory: MemoryEntry | undefined;

    this.db.transaction((tx) => {
      tx.insert(examples).values(example).run();

      if (inferred) {
        pendingMemory = {
          id: randomUUID(),
          category: inferred.category,
          content: inferred.content,
          confidence: inferred.confidence,
          source: 'user_correction',
          approvalStatus: 'pending',
          createdAt: now,
          updatedAt: now,
        };

        tx.insert(memories).values(pendingMemory).run();
        tx.insert(memoryEvents)
          .values({
            id: randomUUID(),
            eventType: 'created',
            memoryId: pendingMemory.id,
            metadataJson: JSON.stringify({
              source: 'user_correction',
              taskCategory: params.taskCategory,
            }),
            createdAt: now,
          })
          .run();
      }
    });

    return { example, pendingMemory };
  }

  async updateMemory(params: UpdateMemoryParams): Promise<MemoryEntry> {
    return this.db.transaction((tx) => {
      const row = tx.select().from(memories).where(eq(memories.id, params.id)).limit(1).all()[0];
      if (!row) {
        throw new WebBridgeError('NOT_FOUND', `Memory entry ${params.id} not found`);
      }

      const now = new Date().toISOString();
      const updated: MemoryEntry = {
        id: row.id,
        category: params.category ?? (row.category as MemoryCategory),
        content: params.content ?? row.content,
        confidence: row.confidence,
        source: row.source as MemorySource,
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
        .where(eq(memories.id, params.id))
        .run();

      const eventType: MemoryEventType =
        params.approvalStatus === 'approved'
          ? 'approved'
          : params.approvalStatus === 'rejected'
            ? 'rejected'
            : 'updated';

      tx.insert(memoryEvents)
        .values({
          id: randomUUID(),
          eventType,
          memoryId: updated.id,
          createdAt: now,
        })
        .run();

      return updated;
    });
  }

  async deleteMemory(id: string): Promise<void> {
    this.db.transaction((tx) => {
      const existing = tx.select().from(memories).where(eq(memories.id, id)).limit(1).all()[0];
      if (!existing) {
        throw new WebBridgeError('NOT_FOUND', `Memory entry ${id} not found`);
      }

      const now = new Date().toISOString();
      // Deleting the memory triggers ON DELETE SET NULL on prior memory_events rows.
      tx.delete(memories).where(eq(memories.id, id)).run();
      tx.insert(memoryEvents)
        .values({
          id: randomUUID(),
          eventType: 'deleted',
          memoryId: null,
          metadataJson: JSON.stringify({ deletedMemoryId: id }),
          createdAt: now,
        })
        .run();
    });
  }

  async listMemoryEvents(params?: { memoryId?: string; limit?: number }): Promise<MemoryEvent[]> {
    const rows = this.db
      .select()
      .from(memoryEvents)
      .where(params?.memoryId ? eq(memoryEvents.memoryId, params.memoryId) : undefined)
      .orderBy(desc(memoryEvents.createdAt))
      .limit(params?.limit ?? 50)
      .all();

    return rows.map((row) => ({
      id: row.id,
      eventType: row.eventType as MemoryEventType,
      memoryId: row.memoryId ?? undefined,
      metadata: row.metadataJson
        ? (JSON.parse(row.metadataJson) as Record<string, unknown>)
        : undefined,
      createdAt: row.createdAt,
    }));
  }

  async getMemoryOverview(): Promise<MemoryOverview> {
    const profile = await this.getUserProfile();
    const approvedMemories = this.db
      .select()
      .from(memories)
      .where(eq(memories.approvalStatus, 'approved'))
      .orderBy(desc(memories.updatedAt))
      .limit(50)
      .all()
      .map(mapMemoryRow);

    const pendingMemories = this.db
      .select()
      .from(memories)
      .where(eq(memories.approvalStatus, 'pending'))
      .orderBy(desc(memories.createdAt))
      .limit(50)
      .all()
      .map(mapMemoryRow);

    const savedExamples = await this.getStyleExamples({ limit: 20 });

    return {
      profile,
      approvedMemories,
      pendingMemories,
      examples: savedExamples,
    };
  }
}
