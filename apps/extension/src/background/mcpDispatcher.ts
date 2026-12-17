import {
  BrowserClickInputSchema,
  BrowserGetPageInputSchema,
  BrowserGetTabsInputSchema,
  BrowserNavigateInputSchema,
  BrowserNewTabInputSchema,
  BrowserNewWindowInputSchema,
  BrowserScreenshotInputSchema,
  BrowserTypeInputSchema,
  DeleteContextSnapshotInputSchema,
  DeleteMemoryInputSchema,
  DeleteStyleExampleInputSchema,
  DeleteUserProfileInputSchema,
  GetRelevantContextInputSchema,
  GetStyleExamplesInputSchema,
  GetUserProfileInputSchema,
  SaveContextSnapshotInputSchema,
  SavePreferenceInputSchema,
  SaveUserFeedbackInputSchema,
  SearchContextInputSchema,
  UpdateMemoryInputSchema,
  UpsertUserProfileInputSchema,
  WebBridgeError,
  type BridgeRequestMessage,
  type TunnelMcpFrameMessage,
  type TunnelWireMessage,
} from '@webbridge/shared';
import type { IndexedDbMemoryRepository } from './indexedDbMemory';

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_SPECS: McpToolSpec[] = [
  {
    name: 'browser_get_tabs',
    description: 'List open browser tabs (active or all) permitted by WebBridge site permissions.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['active', 'all'], default: 'active' },
        includeUrl: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: 'browser_new_tab',
    description: 'Open a new browser tab at a permitted http/https URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        active: { type: 'boolean', default: true },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_new_window',
    description: 'Open a new browser window at a permitted http/https URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        focused: { type: 'boolean', default: true },
        incognito: { type: 'boolean', default: false },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate a permitted browser tab to a new http/https URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        tabId: { type: 'integer' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_get_page',
    description: 'Extract sanitized page text and interactive elements from a permitted browser tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'integer' },
        includeElements: { type: 'boolean', default: true },
        maxLength: { type: 'integer', default: 50000 },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an interactive element on a permitted browser tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'integer' },
        elementId: { type: 'string' },
        selector: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input or editable element on a permitted browser tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'integer' },
        elementId: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        clearFirst: { type: 'boolean', default: false },
      },
      required: ['text'],
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a screenshot of a permitted browser tab and return it as an image.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'integer' },
        format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
        quality: { type: 'integer', minimum: 10, maximum: 100, default: 80 },
      },
    },
  },
  {
    name: 'save_preference',
    description: 'Explicitly save a user writing, communication, technical, or working preference to local Style Memory.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [
            'writing_preference',
            'communication_preference',
            'technical_preference',
            'working_habit',
            'tone_formatting',
            'technical_description',
            'professional_background',
            'repeated_correction',
            'approved_example',
          ],
        },
        content: { type: 'string', minLength: 1 },
        requireApproval: { type: 'boolean', default: false },
      },
      required: ['category', 'content'],
    },
  },
  {
    name: 'save_user_feedback',
    description: 'Save a user edit or style correction to local Style Memory for review.',
    inputSchema: {
      type: 'object',
      properties: {
        taskCategory: { type: 'string', minLength: 1 },
        originalContent: { type: 'string' },
        revisedContent: { type: 'string', minLength: 1 },
        extractedPreference: {
          type: 'object',
          properties: {
            category: { type: 'string' },
            content: { type: 'string', minLength: 1 },
          },
          required: ['category', 'content'],
        },
      },
      required: ['taskCategory', 'revisedContent'],
    },
  },
  {
    name: 'get_relevant_context',
    description: 'Retrieve task-scoped approved memories from local Style Memory.',
    inputSchema: {
      type: 'object',
      properties: {
        taskCategory: { type: 'string' },
        categories: { type: 'array', items: { type: 'string' } },
        query: { type: 'string' },
        approvedOnly: { type: 'boolean', default: true },
        includeIdentity: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: 'update_memory',
    description: 'Update or approve/reject an existing Style Memory entry.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 },
        content: { type: 'string', minLength: 1 },
        category: { type: 'string' },
        approvalStatus: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_memory',
    description: 'Permanently delete a Style Memory entry by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'get_style_examples',
    description: 'Retrieve stored before/after writing style examples for a task category.',
    inputSchema: {
      type: 'object',
      properties: {
        taskCategory: { type: 'string' },
        approvedOnly: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 3 },
      },
    },
  },
  {
    name: 'delete_style_example',
    description: 'Delete a stored style example by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'get_user_profile',
    description: 'Retrieve the local user profile (identity fields omitted unless includeIdentity is true).',
    inputSchema: {
      type: 'object',
      properties: { includeIdentity: { type: 'boolean', default: false } },
    },
  },
  {
    name: 'upsert_user_profile',
    description: 'Create or update the local user profile.',
    inputSchema: {
      type: 'object',
      properties: {
        displayName: { type: ['string', 'null'] },
        professionalBackground: { type: ['string', 'null'] },
        writingStyle: { type: ['string', 'null'] },
        tone: { type: ['string', 'null'] },
        formattingPreferences: { type: ['string', 'null'] },
      },
    },
  },
  {
    name: 'delete_user_profile',
    description: 'Delete the local user profile.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'save_context_snapshot',
    description: 'Save a compact structured summary of decisions, debugging context, or session takeaways locally for cross-tool retrieval.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['claude', 'chatgpt', 'cursor', 'claude_code', 'browser', 'manual'], default: 'manual' },
        project: { type: 'string' },
        title: { type: 'string', minLength: 1 },
        summary: { type: 'string', minLength: 1 },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'summary'],
    },
  },
  {
    name: 'search_context',
    description: 'Search locally stored compact context snapshots across coding agents, web chats, and browser sessions by keyword, project, source, or date range.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        project: { type: 'string' },
        source: { type: 'string', enum: ['claude', 'chatgpt', 'cursor', 'claude_code', 'browser', 'manual'] },
        after: { type: 'string', description: 'ISO date/timestamp lower bound (e.g. 2026-06-01)' },
        before: { type: 'string', description: 'ISO date/timestamp upper bound (e.g. 2026-12-31)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      },
    },
  },
  {
    name: 'delete_context_snapshot',
    description: 'Delete a locally stored context snapshot by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
];

export type BrowserActionInvoker = (
  action: BridgeRequestMessage['action'],
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export class ExtensionMcpDispatcher {
  private readonly activeSessions = new Set<string>();

  constructor(
    private readonly invokeBrowser: BrowserActionInvoker,
    private readonly memoryRepo: IndexedDbMemoryRepository,
  ) {}

  handleTunnelMessage(
    msg: TunnelWireMessage,
    deviceId: string,
    sendFrame: (frame: TunnelMcpFrameMessage) => void,
  ): void {
    if (msg.type === 'session_open') {
      this.activeSessions.add(msg.sessionId);
      return;
    }
    if (msg.type === 'session_close') {
      this.activeSessions.delete(msg.sessionId);
      return;
    }
    if (msg.type !== 'mcp_frame') {
      return;
    }
    if (!this.activeSessions.has(msg.sessionId)) {
      this.activeSessions.add(msg.sessionId);
    }

    const payload = msg.payload as Record<string, unknown>;
    const method = typeof payload.method === 'string' ? payload.method : '';
    const hasId = 'id' in payload && payload.id !== undefined && payload.id !== null;
    if (!hasId) {
      // Notification (e.g. notifications/initialized) — no response frame.
      return;
    }
    const id = payload.id as string | number;
    const params = (payload.params && typeof payload.params === 'object'
      ? payload.params
      : {}) as Record<string, unknown>;

    void this.dispatchRequest(method, params)
      .then((result) => {
        sendFrame({
          type: 'mcp_frame',
          sessionId: msg.sessionId,
          correlationId: msg.correlationId,
          deviceId,
          payload: { jsonrpc: '2.0', id, result },
          timestamp: new Date().toISOString(),
        });
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : 'MCP dispatch failed';
        const code = err instanceof WebBridgeError && err.code === 'VALIDATION_ERROR' ? -32602 : -32603;
        sendFrame({
          type: 'mcp_frame',
          sessionId: msg.sessionId,
          correlationId: msg.correlationId,
          deviceId,
          payload: { jsonrpc: '2.0', id, error: { code, message } },
          timestamp: new Date().toISOString(),
        });
      });
  }

  private async dispatchRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'webbridge-extension', version: '0.2.0' },
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: TOOL_SPECS };
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = (params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}) as Record<string, unknown>;
        return this.executeTool(name, args);
      }
      default:
        throw new WebBridgeError('VALIDATION_ERROR', `Unsupported MCP method: ${method}`);
    }
  }

  private async executeTool(
    name: string,
    rawArgs: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      switch (name) {
        case 'browser_get_tabs': {
          const parsed = BrowserGetTabsInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_get_tabs', parsed);
          return textResult(result);
        }
        case 'browser_new_tab': {
          const parsed = BrowserNewTabInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_new_tab', parsed);
          return textResult(result);
        }
        case 'browser_new_window': {
          const parsed = BrowserNewWindowInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_new_window', parsed);
          return textResult(result);
        }
        case 'browser_navigate': {
          const parsed = BrowserNavigateInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_navigate', parsed);
          return textResult(result);
        }
        case 'browser_get_page': {
          const parsed = BrowserGetPageInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_get_page', parsed);
          return textResult(result);
        }
        case 'browser_click': {
          const parsed = BrowserClickInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_click', parsed);
          return textResult(result);
        }
        case 'browser_type': {
          const parsed = BrowserTypeInputSchema.parse(rawArgs);
          const result = await this.invokeBrowser('browser_type', parsed);
          return textResult(result);
        }
        case 'browser_screenshot': {
          const parsed = BrowserScreenshotInputSchema.parse(rawArgs);
          const result = (await this.invokeBrowser('browser_screenshot', parsed)) as {
            dataUrl?: string;
            mimeType?: string;
            tabId?: number;
            url?: string;
            title?: string;
          };
          const dataUrl = result.dataUrl ?? '';
          const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
          if (match) {
            return {
              content: [
                { type: 'image', data: match[2], mimeType: match[1] },
                {
                  type: 'text',
                  text: JSON.stringify({
                    tabId: result.tabId,
                    url: result.url,
                    title: result.title,
                    mimeType: match[1],
                  }),
                },
              ],
            };
          }
          return textResult(result);
        }
        case 'save_preference': {
          const parsed = SavePreferenceInputSchema.parse(rawArgs);
          const memory = await this.memoryRepo.savePreference(parsed);
          return textResult({ memory });
        }
        case 'save_user_feedback': {
          const parsed = SaveUserFeedbackInputSchema.parse(rawArgs);
          const result = await this.memoryRepo.saveUserFeedback(parsed);
          return textResult(result);
        }
        case 'get_relevant_context': {
          const parsed = GetRelevantContextInputSchema.parse(rawArgs);
          const memories = await this.memoryRepo.getRelevantContext(parsed);
          return textResult({ memories });
        }
        case 'update_memory': {
          const parsed = UpdateMemoryInputSchema.parse(rawArgs);
          const memory = await this.memoryRepo.updateMemory(parsed);
          return textResult({ memory });
        }
        case 'delete_memory': {
          const parsed = DeleteMemoryInputSchema.parse(rawArgs);
          await this.memoryRepo.deleteMemory(parsed.id);
          return textResult({ deleted: true, id: parsed.id });
        }
        case 'get_style_examples': {
          const parsed = GetStyleExamplesInputSchema.parse(rawArgs);
          const examples = await this.memoryRepo.getStyleExamples(parsed);
          return textResult({ examples });
        }
        case 'delete_style_example': {
          const parsed = DeleteStyleExampleInputSchema.parse(rawArgs);
          await this.memoryRepo.deleteStyleExample(parsed.id);
          return textResult({ deleted: true, id: parsed.id });
        }
        case 'get_user_profile': {
          const parsed = GetUserProfileInputSchema.parse(rawArgs);
          const profile = await this.memoryRepo.getUserProfile(undefined, {
            includeIdentity: parsed.includeIdentity,
          });
          return textResult({ profile });
        }
        case 'upsert_user_profile': {
          const parsed = UpsertUserProfileInputSchema.parse(rawArgs);
          const profile = await this.memoryRepo.upsertUserProfile(parsed);
          return textResult({ profile });
        }
        case 'delete_user_profile': {
          DeleteUserProfileInputSchema.parse(rawArgs);
          await this.memoryRepo.deleteUserProfile();
          return textResult({ deleted: true });
        }
        case 'save_context_snapshot': {
          const parsed = SaveContextSnapshotInputSchema.parse(rawArgs);
          const snapshot = await this.memoryRepo.saveContextSnapshot(parsed);
          return textResult({ snapshot });
        }
        case 'search_context': {
          const parsed = SearchContextInputSchema.parse(rawArgs);
          const snapshots = await this.memoryRepo.searchContextSnapshots(parsed);
          return textResult({ snapshots });
        }
        case 'delete_context_snapshot': {
          const parsed = DeleteContextSnapshotInputSchema.parse(rawArgs);
          await this.memoryRepo.deleteContextSnapshot(parsed.id);
          return textResult({ deleted: true, id: parsed.id });
        }
        default:
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ code: 'VALIDATION_ERROR', message: `Unknown tool: ${name}` }) }],
          };
      }
    } catch (err) {
      const payload =
        err instanceof WebBridgeError
          ? err.toJSON()
          : { code: 'EXTENSION_ERROR', message: err instanceof Error ? err.message : 'Tool error' };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      };
    }
  }
}

function textResult(data: unknown): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}
