import type { MemoryCategory } from '@webbridge/shared';

export interface ExtractionInput {
  taskCategory: string;
  originalContent: string;
  revisedContent: string;
}

export interface ExtractedPreference {
  category: MemoryCategory;
  content: string;
  confidence: number;
}

/**
 * Interface for preference extraction from before/after user edits.
 * DeterministicPreferenceExtractor is used by default in v0.1; an optional
 * LLM-assisted implementation can be plugged in without changing callers.
 */
export interface PreferenceExtractor {
  extract(input: ExtractionInput): Promise<ExtractedPreference | null> | ExtractedPreference | null;
}

const GENERIC_FILLER_PATTERNS = [
  /\bthrilled\b/i,
  /\bpassionate\b/i,
  /\bexcited to apply\b/i,
  /\bamazing opportunity\b/i,
  /\bhope this (?:email |message )?finds you well\b/i,
  /\bi am writing to express\b/i,
  /\bdear sir\/madam\b/i,
  /\bsynergy\b/i,
  /\brockstar\b/i,
];

const INTENSIFIER_PATTERNS = [
  /\bvery\b/i,
  /\breally\b/i,
  /\bextremely\b/i,
  /\bincredibly\b/i,
  /\bactually\b/i,
  /\bbasically\b/i,
];

const CONVERSATIONAL_FILLER_PATTERNS = [
  /^(?:hi|hello|hey|sure|certainly|of course)[,!.\s]/i,
  /\blet me know if you (?:have any questions|need anything else)/i,
  /\bhappy to help\b/i,
  /\bfeel free to reach out\b/i,
];

const CODING_TASK_CATEGORIES = new Set([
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

function countMatches(text: string, patterns: RegExp[]): number {
  return patterns.reduce((count, pattern) => (pattern.test(text) ? count + 1 : count), 0);
}

function hasBulletList(text: string): boolean {
  return /^\s*[-*]\s+\S+/m.test(text);
}

export class DeterministicPreferenceExtractor implements PreferenceExtractor {
  extract(input: ExtractionInput): ExtractedPreference | null {
    const original = input.originalContent.trim();
    const revised = input.revisedContent.trim();

    if (!original || !revised || original === revised) {
      return null;
    }

    const taskCat = input.taskCategory.trim().toLowerCase();
    if (CODING_TASK_CATEGORIES.has(taskCat)) {
      if (/\b:\s*any\b/.test(original) && !/\b:\s*any\b/.test(revised)) {
        return {
          category: 'technical_preference',
          content: 'Avoid TypeScript `any`; use explicit types or `unknown` with narrowing.',
          confidence: 0.8,
        };
      }
      if (/\bconsole\.log\s*\(/.test(original) && !/\bconsole\.log\s*\(/.test(revised)) {
        return {
          category: 'technical_preference',
          content: 'Remove debug console.log statements; use structured logging or clean returns.',
          confidence: 0.76,
        };
      }
    }

    const originalConvFiller = countMatches(original, CONVERSATIONAL_FILLER_PATTERNS);
    const revisedConvFiller = countMatches(revised, CONVERSATIONAL_FILLER_PATTERNS);
    if (originalConvFiller > 0 && revisedConvFiller === 0) {
      return {
        category: 'communication_preference',
        content: 'Lead directly with the answer; skip conversational greetings and sign-offs.',
        confidence: 0.78,
      };
    }

    const originalFiller = countMatches(original, GENERIC_FILLER_PATTERNS);
    const revisedFiller = countMatches(revised, GENERIC_FILLER_PATTERNS);
    if (originalFiller > 0 && revisedFiller === 0) {
      return {
        category: 'writing_preference',
        content: 'Avoid generic motivational or filler language; lead with concrete specifics.',
        confidence: 0.78,
      };
    }

    if (!hasBulletList(original) && hasBulletList(revised)) {
      return {
        category: 'tone_formatting',
        content: 'Use bullet points to structure key information clearly.',
        confidence: 0.72,
      };
    }

    if (original.length >= 60 && revised.length <= original.length * 0.65) {
      return {
        category: 'writing_preference',
        content: 'Prefer direct, concise writing with shorter paragraphs.',
        confidence: 0.72,
      };
    }

    const originalIntensifiers = countMatches(original, INTENSIFIER_PATTERNS);
    const revisedIntensifiers = countMatches(revised, INTENSIFIER_PATTERNS);
    if (originalIntensifiers > 0 && revisedIntensifiers < originalIntensifiers) {
      return {
        category: 'writing_preference',
        content: 'Avoid unnecessary intensifiers and adjectives; keep phrasing direct.',
        confidence: 0.68,
      };
    }

    return null;
  }
}
