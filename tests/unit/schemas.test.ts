import { describe, expect, it } from 'vitest';
import {
  BridgeWireMessageSchema,
  BrowserNavigateInputSchema,
  SaveUserFeedbackInputSchema,
} from '@webbridge/shared';

describe('shared schemas', () => {
  it('validates browser_navigate input URLs', () => {
    const valid = BrowserNavigateInputSchema.safeParse({
      url: 'https://example.com',
      tabId: 1,
    });
    expect(valid.success).toBe(true);

    const invalid = BrowserNavigateInputSchema.safeParse({
      url: 'not-a-url',
    });
    expect(invalid.success).toBe(false);
  });

  it('validates bridge request wire messages', () => {
    const valid = BridgeWireMessageSchema.safeParse({
      type: 'request',
      requestId: '11111111-1111-4111-8111-111111111111',
      correlationId: '22222222-2222-4222-8222-222222222222',
      action: 'browser_get_tabs',
      payload: {},
      timestamp: new Date().toISOString(),
    });
    expect(valid.success).toBe(true);
  });

  it('requires non-empty content in save_user_feedback', () => {
    const invalid = SaveUserFeedbackInputSchema.safeParse({
      taskCategory: 'cover_letter',
      originalContent: 'Original draft',
      revisedContent: '',
    });
    expect(invalid.success).toBe(false);
  });
});
