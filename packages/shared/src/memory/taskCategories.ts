import type {
  ApprovalStatus,
  MemoryCategory,
  MemoryEventType,
  MemoryProvenance,
  MemorySource,
} from '../types/memory.js';

export const VALID_MEMORY_CATEGORIES = new Set<MemoryCategory>([
  'writing_preference',
  'communication_preference',
  'technical_preference',
  'working_habit',
  'professional_background',
  'tone_formatting',
  'technical_description',
  'repeated_correction',
  'approved_example',
]);

export const VALID_MEMORY_SOURCES = new Set<MemorySource>([
  'user_explicit',
  'user_correction',
  'approved_example',
]);

export const VALID_MEMORY_PROVENANCES = new Set<MemoryProvenance>([
  'explicit_statement',
  'inferred_from_edit',
  'user_profile',
]);

export const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>(['pending', 'approved', 'rejected']);

export const VALID_MEMORY_EVENT_TYPES = new Set<MemoryEventType>([
  'created',
  'updated',
  'approved',
  'rejected',
  'deleted',
  'retrieved',
]);

export const CODING_TASKS = new Set([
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

export const WRITING_TASKS = new Set([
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

export const COMMUNICATION_TASKS = new Set([
  'communication',
  'email',
  'slack',
  'message',
  'outreach',
  'reply',
  'support',
]);

export const HABIT_TASKS = new Set(['workflow', 'working_habit', 'planning', 'process', 'productivity']);

export function resolveCategoriesForTask(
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

export function normalizePreferenceText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}
