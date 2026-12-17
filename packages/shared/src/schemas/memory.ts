import { z } from 'zod';

export const MemoryCategorySchema = z.enum([
  'writing_preference',
  'communication_preference',
  'technical_preference',
  'working_habit',
  'tone_formatting',
  'technical_description',
  'professional_background',
  'repeated_correction',
  'approved_example',
]);

export const MemorySourceSchema = z.enum([
  'user_explicit',
  'user_correction',
  'approved_example',
]);

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected']);

export const MemoryProvenanceSchema = z.enum([
  'explicit_statement',
  'inferred_from_edit',
  'user_profile',
]);

export const UserProfileSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  displayName: z.string().optional(),
  professionalBackground: z.string().optional(),
  writingStyle: z.string().optional(),
  tone: z.string().optional(),
  formattingPreferences: z.string().optional(),
  generalPreferences: z.record(z.unknown()).optional(),
  updatedAt: z.string().datetime(),
});

export const MemoryEntrySchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  category: MemoryCategorySchema,
  content: z.string(),
  confidence: z.number().min(0).max(1),
  source: MemorySourceSchema,
  provenance: MemoryProvenanceSchema,
  approvalStatus: ApprovalStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const StyleExampleSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  taskCategory: z.string(),
  originalContent: z.string(),
  revisedContent: z.string(),
  approvalStatus: ApprovalStatusSchema,
  createdAt: z.string().datetime(),
});

export const GetUserProfileInputSchema = z.object({
  includeIdentity: z
    .boolean()
    .optional()
    .default(false)
    .describe('Include displayName and professionalBackground; omitted by default for Minimum Necessary Disclosure'),
});

export const GetUserProfileOutputSchema = z.object({
  profile: UserProfileSchema.nullable(),
});

export const UpsertUserProfileInputSchema = z.object({
  displayName: z.string().max(200).nullable().optional().describe('Optional user display name; pass null to clear'),
  professionalBackground: z.string().max(2000).nullable().optional().describe('Optional user-supplied professional background; pass null to clear'),
  writingStyle: z.string().max(500).nullable().optional().describe('Optional writing style preference; pass null to clear'),
  tone: z.string().max(500).nullable().optional().describe('Optional tone preference; pass null to clear'),
  formattingPreferences: z.string().max(500).nullable().optional().describe('Optional formatting preferences; pass null to clear'),
  generalPreferences: z.record(z.unknown()).nullable().optional(),
});

export const DeleteUserProfileInputSchema = z.object({});

export const GetRelevantContextInputSchema = z.object({
  taskCategory: z.string().optional().describe('Optional task category (e.g. cover_letter, email) for task-specific retrieval'),
  categories: z.array(MemoryCategorySchema).optional().describe('Filter by memory categories'),
  query: z.string().optional().describe('Optional keyword filter for structured retrieval'),
  approvedOnly: z.boolean().optional().default(true).describe('Only return user-approved memories'),
  includeIdentity: z.boolean().optional().default(false).describe('Include professional_background entries when explicitly needed'),
  limit: z.number().int().positive().max(50).optional().default(20),
});

export const GetRelevantContextOutputSchema = z.object({
  memories: z.array(MemoryEntrySchema),
});

export const GetStyleExamplesInputSchema = z.object({
  taskCategory: z.string().min(1).optional().describe('Task category filter (e.g. cover_letter, email); required for scoped retrieval'),
  approvedOnly: z.boolean().optional().default(true).describe('Only return user-approved style examples'),
  limit: z.number().int().positive().max(5).optional().default(3),
});

export const GetStyleExamplesOutputSchema = z.object({
  examples: z.array(StyleExampleSchema),
});

export const SaveUserFeedbackInputSchema = z.object({
  taskCategory: z.string().min(1).describe('Category of task (e.g. cover_letter, summary)'),
  originalContent: z.string().optional().describe('Original AI-generated output (required to create a style example; omit if no prior draft exists)'),
  revisedContent: z.string().min(1).describe('User-revised output or directly stated preference'),
  extractedPreference: z
    .object({
      category: MemoryCategorySchema,
      content: z.string().min(1),
    })
    .optional()
    .describe('Optional explicit preference derived from the edit, stored as pending until approved'),
});

export const SaveUserFeedbackOutputSchema = z.object({
  example: StyleExampleSchema.optional(),
  pendingMemory: MemoryEntrySchema.optional(),
});

export const SavePreferenceInputSchema = z.object({
  category: MemoryCategorySchema,
  content: z.string().min(1).max(2000),
  requireApproval: z.boolean().optional().default(false),
});

export const UpdateMemoryInputSchema = z.object({
  id: z.string().min(1).describe('ID of the memory entry to update'),
  content: z.string().min(1).optional().describe('Updated memory content'),
  category: MemoryCategorySchema.optional(),
  approvalStatus: ApprovalStatusSchema.optional().describe('Approve, reject, or mark pending'),
});

export const UpdateMemoryOutputSchema = z.object({
  memory: MemoryEntrySchema,
});

export const DeleteMemoryInputSchema = z.object({
  id: z.string().min(1).describe('ID of the memory entry to delete'),
});

export const DeleteStyleExampleInputSchema = z.object({
  id: z.string().min(1).describe('ID of the style example to delete'),
});

export const UpdateStyleExampleInputSchema = z.object({
  id: z.string().min(1).describe('ID of the style example to update'),
  approvalStatus: ApprovalStatusSchema,
});

export const ContextSourceSchema = z.enum([
  'claude',
  'chatgpt',
  'cursor',
  'claude_code',
  'browser',
  'manual',
]);

export const ContextSnapshotSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  source: ContextSourceSchema,
  externalId: z.string().optional(),
  url: z.string().optional(),
  project: z.string().optional(),
  title: z.string(),
  summary: z.string(),
  tags: z.array(z.string()),
  messageCount: z.number().int().nonnegative().optional(),
  occurredAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const SaveContextSnapshotInputSchema = z.object({
  source: ContextSourceSchema.default('manual'),
  externalId: z.string().max(256).optional().describe('Source conversation ID for deduplicated incremental sync'),
  url: z.string().max(1000).optional().describe('Optional source conversation URL'),
  project: z.string().max(200).optional().describe('Optional project/repo name (e.g. webbridge, tether)'),
  title: z.string().min(1).max(200).describe('Short title of the decision, session, or note'),
  summary: z.string().min(1).max(16000).describe('Compact structured summary of key decisions, code context, or takeaways'),
  tags: z.array(z.string().min(1).max(64)).max(20).optional().default([]),
  messageCount: z.number().int().nonnegative().optional(),
  occurredAt: z.string().optional().describe('Original ISO timestamp of the chat or event (defaults to now)'),
});

export const SearchContextInputSchema = z.object({
  query: z.string().max(200).optional().describe('Keyword search across title, summary, project, and tags'),
  project: z.string().max(200).optional(),
  source: ContextSourceSchema.optional(),
  after: z.string().optional().describe('Filter snapshots with occurredAt >= this ISO date/timestamp'),
  before: z.string().optional().describe('Filter snapshots with occurredAt <= this ISO date/timestamp'),
  limit: z.number().int().positive().max(50).optional().default(15),
});

export const DeleteContextSnapshotInputSchema = z.object({
  id: z.string().min(1).describe('ID of the context snapshot to delete'),
});
