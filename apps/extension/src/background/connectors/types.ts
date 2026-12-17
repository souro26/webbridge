import type { ContextSource } from '@webbridge/shared';

export type ContextConnectorId = 'claude' | 'chatgpt';

export interface NormalizedConversationInput {
  source: ContextSource;
  externalId: string;
  url?: string;
  project?: string;
  title: string;
  summary: string;
  tags: string[];
  messageCount: number;
  occurredAt: string;
}

export interface SyncProgress {
  connectorId: ContextConnectorId;
  stage: 'discovering' | 'syncing' | 'saving';
  processed: number;
  total?: number;
}

export interface ContextConnectorAdapter {
  readonly id: ContextConnectorId;
  readonly displayName: string;
  readonly hostPatterns: string[];
  syncFromActiveBrowserSession(
    onProgress?: (progress: SyncProgress) => void,
    sinceIso?: string,
    offset?: number,
  ): Promise<NormalizedConversationInput[]>;
  parseExportJson(rawJson: unknown): NormalizedConversationInput[];
}

export function compactMessagesToSummary(
  messages: Array<{ role: string; text: string }>,
  title: string,
): string {
  const cleaned = messages
    .map((m) => ({
      role: m.role,
      text: m.text.replace(/\s+/g, ' ').trim(),
    }))
    .filter((m) => m.text.length > 0);

  if (cleaned.length === 0) {
    return title;
  }

  const firstUser = cleaned.find((m) => m.role === 'user' || m.role === 'human');
  const lastAssistant = [...cleaned]
    .reverse()
    .find((m) => m.role === 'assistant' || m.role === 'model');

  const parts: string[] = [];
  if (firstUser) {
    parts.push(`Goal: ${truncate(firstUser.text, 320)}`);
  }
  if (lastAssistant && lastAssistant !== firstUser) {
    parts.push(`Outcome: ${truncate(lastAssistant.text, 480)}`);
  }
  if (parts.length === 0) {
    parts.push(truncate(cleaned[0]!.text, 600));
  }
  parts.push(`(${cleaned.length} messages)`);
  return parts.join(' | ');
}

function truncate(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 3)}...`;
}

export function extractTopicTags(title: string, summary: string): string[] {
  const combined = `${title} ${summary}`.toLowerCase();
  const candidates = [
    'typescript',
    'javascript',
    'react',
    'python',
    'sql',
    'sqlite',
    'oauth',
    'auth',
    'docker',
    'render',
    'api',
    'css',
    'ui',
    'bug',
    'writing',
    'email',
    'mcp',
  ];
  return candidates.filter((kw) => combined.includes(kw)).slice(0, 6);
}
