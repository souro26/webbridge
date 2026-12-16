import { describe, expect, it } from 'vitest';
import { DeterministicPreferenceExtractor } from '@webbridge/memory-core';

describe('DeterministicPreferenceExtractor', () => {
  const extractor = new DeterministicPreferenceExtractor();

  it('extracts preference when generic motivational filler is removed', () => {
    const result = extractor.extract({
      taskCategory: 'cover_letter',
      originalContent: 'I am thrilled and passionate to apply for this amazing opportunity.',
      revisedContent: 'I built distributed TypeScript systems for five years.',
    });
    expect(result).not.toBeNull();
    expect(result?.category).toBe('writing_preference');
    expect(result?.content).toContain('generic motivational');
  });

  it('extracts formatting preference when bullet points are introduced', () => {
    const result = extractor.extract({
      taskCategory: 'summary',
      originalContent: 'First item and second item in one sentence.',
      revisedContent: '- First item\n- Second item',
    });
    expect(result).not.toBeNull();
    expect(result?.category).toBe('tone_formatting');
    expect(result?.content).toContain('bullet points');
  });

  it('extracts conciseness preference when text is substantially shortened', () => {
    const result = extractor.extract({
      taskCategory: 'email',
      originalContent:
        'I wanted to reach out today regarding the upcoming architecture review meeting that we scheduled for next week.',
      revisedContent: 'Confirming next week’s architecture review.',
    });
    expect(result).not.toBeNull();
    expect(result?.category).toBe('writing_preference');
    expect(result?.content).toContain('concise');
  });

  it('returns null when edit is identical or has no clear reusable pattern', () => {
    expect(
      extractor.extract({
        taskCategory: 'email',
        originalContent: 'Meet at 2pm.',
        revisedContent: 'Meet at 3pm.',
      }),
    ).toBeNull();

    expect(
      extractor.extract({
        taskCategory: 'email',
        originalContent: 'Same text',
        revisedContent: 'Same text',
      }),
    ).toBeNull();
  });

  it('extracts communication_preference when conversational filler is removed', () => {
    const result = extractor.extract({
      taskCategory: 'communication',
      originalContent: 'Hi there, happy to help! The build failed due to a missing env var. Let me know if you have any questions.',
      revisedContent: 'The build failed due to a missing env var.',
    });
    expect(result).not.toBeNull();
    expect(result?.category).toBe('communication_preference');
  });

  it('extracts technical_preference when TypeScript any or console.log is removed in coding tasks', () => {
    const anyResult = extractor.extract({
      taskCategory: 'coding',
      originalContent: 'function parse(x: any) { return x; }',
      revisedContent: 'function parse(x: unknown) { return String(x); }',
    });
    expect(anyResult).not.toBeNull();
    expect(anyResult?.category).toBe('technical_preference');

    const logResult = extractor.extract({
      taskCategory: 'debugging',
      originalContent: 'console.log(result); return result;',
      revisedContent: 'return result;',
    });
    expect(logResult).not.toBeNull();
    expect(logResult?.category).toBe('technical_preference');
  });
});
