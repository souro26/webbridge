import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const userProfile = sqliteTable('user_profile', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().default('local-owner'),
  displayName: text('display_name'),
  professionalBackground: text('professional_background'),
  writingStyle: text('writing_style'),
  tone: text('tone'),
  formattingPreferences: text('formatting_preferences'),
  generalPreferencesJson: text('general_preferences_json'),
  updatedAt: text('updated_at').notNull(),
});

export const memories = sqliteTable('memories', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().default('local-owner'),
  category: text('category').notNull(),
  content: text('content').notNull(),
  confidence: real('confidence').notNull().default(0.5),
  source: text('source').notNull(),
  provenance: text('provenance').notNull().default('explicit_statement'),
  approvalStatus: text('approval_status').notNull().default('pending'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const examples = sqliteTable('examples', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().default('local-owner'),
  taskCategory: text('task_category').notNull(),
  originalContent: text('original_content').notNull(),
  revisedContent: text('revised_content').notNull(),
  approvalStatus: text('approval_status').notNull().default('pending'),
  createdAt: text('created_at').notNull(),
});

export const memoryEvents = sqliteTable('memory_events', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().default('local-owner'),
  eventType: text('event_type').notNull(),
  memoryId: text('memory_id').references(() => memories.id, { onDelete: 'set null' }),
  metadataJson: text('metadata_json'),
  createdAt: text('created_at').notNull(),
});

export const schemaVersion = sqliteTable('schema_version', {
  version: integer('version').primaryKey(),
  appliedAt: text('applied_at').notNull(),
});

export const contextSnapshots = sqliteTable('context_snapshots', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().default('local-owner'),
  source: text('source').notNull().default('manual'),
  externalId: text('external_id'),
  url: text('url'),
  project: text('project'),
  title: text('title').notNull(),
  summary: text('summary').notNull(),
  tagsJson: text('tags_json').notNull().default('[]'),
  messageCount: integer('message_count'),
  occurredAt: text('occurred_at').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});
