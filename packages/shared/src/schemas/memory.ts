import { z } from 'zod';

export const MemoryCategorySchema = z.enum([
  'writing_preference',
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

export const UserProfileSchema = z.object({
  id: z.string(),
  displayName: z.string().optional(),
  writingStyle: z.string().optional(),
  tone: z.string().optional(),
  formattingPreferences: z.string().optional(),
  generalPreferences: z.record(z.unknown()).optional(),
  updatedAt: z.string().datetime(),
});

export const MemoryEntrySchema = z.object({
  id: z.string(),
  category: MemoryCategorySchema,
  content: z.string(),
  confidence: z.number().min(0).max(1),
  source: MemorySourceSchema,
  approvalStatus: ApprovalStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const StyleExampleSchema = z.object({
  id: z.string(),
  taskCategory: z.string(),
  originalContent: z.string(),
  revisedContent: z.string(),
  createdAt: z.string().datetime(),
});

export const GetUserProfileInputSchema = z.object({});

export const GetUserProfileOutputSchema = z.object({
  profile: UserProfileSchema.nullable(),
});

export const GetRelevantContextInputSchema = z.object({
  taskCategory: z.string().optional().describe('Optional task category (e.g. cover_letter, email) for task-specific retrieval'),
  categories: z.array(MemoryCategorySchema).optional().describe('Filter by memory categories'),
  query: z.string().optional().describe('Optional keyword filter for structured retrieval'),
  approvedOnly: z.boolean().optional().default(true).describe('Only return user-approved memories'),
  limit: z.number().int().positive().max(50).optional().default(20),
});

export const GetRelevantContextOutputSchema = z.object({
  memories: z.array(MemoryEntrySchema),
});

export const GetStyleExamplesInputSchema = z.object({
  taskCategory: z.string().optional().describe('Optional task category filter (e.g. cover_letter, email)'),
  limit: z.number().int().positive().max(20).optional().default(5),
});

export const GetStyleExamplesOutputSchema = z.object({
  examples: z.array(StyleExampleSchema),
});

export const SaveUserFeedbackInputSchema = z.object({
  taskCategory: z.string().min(1).describe('Category of task (e.g. cover_letter, summary)'),
  originalContent: z.string().min(1).describe('Original AI-generated output'),
  revisedContent: z.string().min(1).describe('User-revised output'),
  extractedPreference: z
    .object({
      category: MemoryCategorySchema,
      content: z.string().min(1),
    })
    .optional()
    .describe('Optional explicit preference derived from the edit, stored as pending until approved'),
});

export const SaveUserFeedbackOutputSchema = z.object({
  example: StyleExampleSchema,
  pendingMemory: MemoryEntrySchema.optional(),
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
