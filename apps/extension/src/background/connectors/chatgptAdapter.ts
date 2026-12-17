import {
  compactMessagesToSummary,
  extractTopicTags,
  type ContextConnectorAdapter,
  type NormalizedConversationInput,
  type SyncProgress,
} from './types';

interface ChatGptMappingNode {
  message?: {
    author?: { role?: string };
    content?: { parts?: unknown[] };
    create_time?: number | null;
  } | null;
  children?: string[];
}

interface ChatGptConversationExport {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number | null;
  update_time?: number | null;
  mapping?: Record<string, ChatGptMappingNode>;
}

function toIsoFromUnix(seconds: number | null | undefined): string {
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
    return new Date(seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

function extractMessagesFromMapping(
  mapping: Record<string, ChatGptMappingNode> | undefined,
): Array<{ role: string; text: string }> {
  if (!mapping) return [];
  const nodes = Object.values(mapping)
    .filter((n) => n.message?.author?.role && n.message?.author?.role !== 'system')
    .sort((a, b) => (a.message?.create_time ?? 0) - (b.message?.create_time ?? 0));

  const out: Array<{ role: string; text: string }> = [];
  for (const node of nodes) {
    const role = node.message?.author?.role ?? 'user';
    const parts = Array.isArray(node.message?.content?.parts) ? node.message!.content!.parts! : [];
    const text = parts
      .filter((p): p is string => typeof p === 'string')
      .join(' ')
      .trim();
    if (text) {
      out.push({ role, text });
    }
  }
  return out;
}

export class ChatGptConnectorAdapter implements ContextConnectorAdapter {
  readonly id = 'chatgpt' as const;
  readonly displayName = 'ChatGPT';
  readonly hostPatterns = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];

  parseExportJson(rawJson: unknown): NormalizedConversationInput[] {
    if (!Array.isArray(rawJson)) return [];
    const results: NormalizedConversationInput[] = [];
    for (const item of rawJson) {
      if (!item || typeof item !== 'object') continue;
      const conv = item as ChatGptConversationExport;
      const extId = (conv.conversation_id ?? conv.id ?? '').trim();
      if (!extId) continue;
      const title = (conv.title ?? 'Untitled ChatGPT Conversation').trim() || 'Untitled ChatGPT Conversation';
      const messages = extractMessagesFromMapping(conv.mapping);
      const summary = compactMessagesToSummary(messages, title);
      results.push({
        source: 'chatgpt',
        externalId: extId,
        url: `https://chatgpt.com/c/${extId}`,
        title,
        summary,
        tags: extractTopicTags(title, summary),
        messageCount: messages.length,
        occurredAt: toIsoFromUnix(conv.create_time ?? conv.update_time),
      });
    }
    return results;
  }

  async syncFromActiveBrowserSession(
    onProgress?: (progress: SyncProgress) => void,
  ): Promise<NormalizedConversationInput[]> {
    const tabs = await chrome.tabs.query({ url: this.hostPatterns });
    const targetTab = tabs.find((t) => typeof t.id === 'number');
    if (!targetTab?.id) {
      throw new Error('Open a signed-in chatgpt.com tab first, or import your conversations.json export.');
    }

    onProgress?.({ connectorId: 'chatgpt', stage: 'discovering', processed: 0 });

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: targetTab.id },
      func: async () => {
        const sessionRes = await fetch('/api/auth/session', { credentials: 'include' });
        if (!sessionRes.ok) {
          throw new Error(`ChatGPT session unavailable (HTTP ${sessionRes.status})`);
        }
        const sessionData = (await sessionRes.json()) as { accessToken?: string };
        const token = sessionData.accessToken;
        if (!token) {
          throw new Error('Sign in to chatgpt.com before syncing.');
        }
        const headers = { Authorization: `Bearer ${token}` };

        const allItems: Array<{
          id: string;
          title?: string;
          create_time?: string | number | null;
          update_time?: string | number | null;
        }> = [];
        let offset = 0;
        const limit = 50;
        // Paginate through all conversations (bounded safety cap at 1000 for browser responsiveness)
        while (offset < 1000) {
          const listRes = await fetch(
            `/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`,
            { headers, credentials: 'include' },
          );
          if (!listRes.ok) break;
          const listJson = (await listRes.json()) as {
            items?: Array<{ id: string; title?: string; create_time?: string | number | null; update_time?: string | number | null }>;
            total?: number;
          };
          const batch = listJson.items ?? [];
          if (batch.length === 0) break;
          allItems.push(...batch);
          offset += batch.length;
          if (batch.length < limit) break;
        }

        const detailed: Array<Record<string, unknown>> = [];
        for (const item of allItems) {
          try {
            const detailRes = await fetch(`/backend-api/conversation/${item.id}`, {
              headers,
              credentials: 'include',
            });
            if (detailRes.ok) {
              const conv = (await detailRes.json()) as Record<string, unknown>;
              detailed.push({ ...conv, id: item.id });
            } else {
              detailed.push(item);
            }
          } catch {
            detailed.push(item);
          }
        }
        return detailed;
      },
    });

    const rawList = execResults?.[0]?.result;
    if (!Array.isArray(rawList)) {
      throw new Error('Could not read ChatGPT conversations from the open tab.');
    }

    onProgress?.({
      connectorId: 'chatgpt',
      stage: 'syncing',
      processed: rawList.length,
      total: rawList.length,
    });

    const normalized: NormalizedConversationInput[] = [];
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      const conv = raw as ChatGptConversationExport & { create_time?: string | number | null };
      const extId = (conv.conversation_id ?? conv.id ?? '').trim();
      if (!extId) continue;
      const title = (conv.title ?? 'Untitled ChatGPT Conversation').trim() || 'Untitled ChatGPT Conversation';
      const messages = extractMessagesFromMapping(conv.mapping);
      const summary = compactMessagesToSummary(messages, title);
      const occurredAt =
        typeof conv.create_time === 'string'
          ? new Date(conv.create_time).toISOString()
          : toIsoFromUnix(conv.create_time ?? conv.update_time);
      normalized.push({
        source: 'chatgpt',
        externalId: extId,
        url: `https://chatgpt.com/c/${extId}`,
        title,
        summary,
        tags: extractTopicTags(title, summary),
        messageCount: messages.length,
        occurredAt,
      });
    }
    return normalized;
  }
}
