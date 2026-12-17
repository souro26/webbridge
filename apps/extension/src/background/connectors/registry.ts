import { ChatGptConnectorAdapter } from './chatgptAdapter';
import { ClaudeConnectorAdapter } from './claudeAdapter';
import type {
  ContextConnectorAdapter,
  ContextConnectorId,
  NormalizedConversationInput,
} from './types';

const adapters: Record<ContextConnectorId, ContextConnectorAdapter> = {
  claude: new ClaudeConnectorAdapter(),
  chatgpt: new ChatGptConnectorAdapter(),
};

export function getConnectorAdapter(id: ContextConnectorId): ContextConnectorAdapter {
  return adapters[id];
}

export function listConnectorAdapters(): ContextConnectorAdapter[] {
  return Object.values(adapters);
}

export function autoParseConversationExport(rawJson: unknown): {
  source: ContextConnectorId;
  items: NormalizedConversationInput[];
} {
  if (!Array.isArray(rawJson) || rawJson.length === 0) {
    return { source: 'chatgpt', items: [] };
  }
  const sample = rawJson[0] as Record<string, unknown> | undefined;
  if (sample && ('chat_messages' in sample || 'uuid' in sample)) {
    return { source: 'claude', items: adapters.claude.parseExportJson(rawJson) };
  }
  return { source: 'chatgpt', items: adapters.chatgpt.parseExportJson(rawJson) };
}
