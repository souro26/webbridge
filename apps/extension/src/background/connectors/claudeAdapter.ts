import {
  compactMessagesToSummary,
  extractTopicTags,
  type ContextConnectorAdapter,
  type NormalizedConversationInput,
  type SyncProgress,
} from './types';

interface ClaudeExportMessage {
  sender?: string;
  text?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface ClaudeConversationExport {
  uuid?: string;
  id?: string;
  name?: string;
  summary?: string;
  created_at?: string;
  updated_at?: string;
  chat_messages?: ClaudeExportMessage[];
}

function extractClaudeMessages(conv: ClaudeConversationExport): Array<{ role: string; text: string }> {
  const raw = Array.isArray(conv.chat_messages) ? conv.chat_messages : [];
  const out: Array<{ role: string; text: string }> = [];
  for (const msg of raw) {
    const role = msg.sender === 'assistant' ? 'assistant' : 'user';
    let text = typeof msg.text === 'string' ? msg.text : '';
    if (!text && Array.isArray(msg.content)) {
      text = msg.content
        .map((c) => (typeof c.text === 'string' ? c.text : ''))
        .join(' ')
        .trim();
    }
    if (text.trim()) {
      out.push({ role, text: text.trim() });
    }
  }
  return out;
}

export class ClaudeConnectorAdapter implements ContextConnectorAdapter {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude';
  readonly hostPatterns = ['https://claude.ai/*'];

  parseExportJson(rawJson: unknown): NormalizedConversationInput[] {
    if (!Array.isArray(rawJson)) return [];
    const results: NormalizedConversationInput[] = [];
    for (const item of rawJson) {
      if (!item || typeof item !== 'object') continue;
      const conv = item as ClaudeConversationExport;
      const extId = (conv.uuid ?? conv.id ?? '').trim();
      if (!extId) continue;
      const title = (conv.name ?? 'Untitled Claude Conversation').trim() || 'Untitled Claude Conversation';
      const messages = extractClaudeMessages(conv);
      const summary =
        typeof conv.summary === 'string' && conv.summary.trim()
          ? conv.summary.trim()
          : compactMessagesToSummary(messages, title);
      const occurredAt =
        conv.created_at && !Number.isNaN(Date.parse(conv.created_at))
          ? new Date(conv.created_at).toISOString()
          : conv.updated_at && !Number.isNaN(Date.parse(conv.updated_at))
            ? new Date(conv.updated_at).toISOString()
            : new Date().toISOString();

      results.push({
        source: 'claude',
        externalId: extId,
        url: `https://claude.ai/chat/${extId}`,
        title,
        summary,
        tags: extractTopicTags(title, summary),
        messageCount: messages.length,
        occurredAt,
      });
    }
    return results;
  }

  async syncFromActiveBrowserSession(
    onProgress?: (progress: SyncProgress) => void,
    sinceIso?: string,
  ): Promise<NormalizedConversationInput[]> {
    const tabs = await chrome.tabs.query({ url: this.hostPatterns });
    const targetTab = tabs.find((t) => typeof t.id === 'number');
    if (!targetTab?.id) {
      throw new Error('Open a signed-in claude.ai tab first, or import your conversations.json export.');
    }

    onProgress?.({ connectorId: 'claude', stage: 'discovering', processed: 0 });

    const sinceMs = sinceIso && !Number.isNaN(Date.parse(sinceIso)) ? Date.parse(sinceIso) - 60_000 : 0;

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: targetTab.id },
      args: [sinceMs],
      func: async (cutoffMs: number) => {
        const orgsRes = await fetch('/api/organizations', {
          credentials: 'include',
          signal: AbortSignal.timeout(8000),
        });
        if (!orgsRes.ok) {
          throw new Error(`Claude session unavailable (HTTP ${orgsRes.status})`);
        }
        const orgs = (await orgsRes.json()) as Array<{ uuid?: string }>;
        const orgId = orgs?.[0]?.uuid;
        if (!orgId) {
          throw new Error('Sign in to claude.ai before syncing.');
        }

        const listRes = await fetch(`/api/organizations/${orgId}/chat_conversations`, {
          credentials: 'include',
          signal: AbortSignal.timeout(8000),
        });
        if (!listRes.ok) {
          throw new Error(`Failed to list Claude conversations (HTTP ${listRes.status})`);
        }
        const rawList = (await listRes.json()) as Array<{
          uuid: string;
          name?: string;
          created_at?: string;
          updated_at?: string;
        }>;

        const sorted = [...rawList].sort((a, b) => {
          const am = Date.parse(a.updated_at ?? a.created_at ?? '') || 0;
          const bm = Date.parse(b.updated_at ?? b.created_at ?? '') || 0;
          return bm - am;
        });

        const changed = cutoffMs > 0
          ? sorted.filter((item) => {
              const m = Date.parse(item.updated_at ?? item.created_at ?? '');
              return Number.isNaN(m) || m >= cutoffMs;
            })
          : sorted;

        const detailTargets = changed.slice(0, 40);
        const remainder = changed.slice(40);
        const detailed: Array<Record<string, unknown>> = [];
        const batchSize = 6;
        for (let i = 0; i < detailTargets.length; i += batchSize) {
          const chunk = detailTargets.slice(i, i + batchSize);
          const settled = await Promise.all(
            chunk.map(async (item) => {
              try {
                const detailRes = await fetch(
                  `/api/organizations/${orgId}/chat_conversations/${item.uuid}`,
                  { credentials: 'include', signal: AbortSignal.timeout(6000) },
                );
                if (detailRes.ok) {
                  return (await detailRes.json()) as Record<string, unknown>;
                }
              } catch {
                // Fall back to list metadata on timeout
              }
              return item as Record<string, unknown>;
            }),
          );
          detailed.push(...settled);
        }
        for (const item of remainder) {
          detailed.push(item as Record<string, unknown>);
        }
        return detailed;
      },
    });

    const rawList = execResults?.[0]?.result;
    if (!Array.isArray(rawList)) {
      throw new Error('Could not read Claude conversations from the open tab.');
    }

    onProgress?.({
      connectorId: 'claude',
      stage: 'syncing',
      processed: rawList.length,
      total: rawList.length,
    });

    return this.parseExportJson(rawList);
  }
}
