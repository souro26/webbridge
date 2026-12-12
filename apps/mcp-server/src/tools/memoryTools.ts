import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MemoryRepository } from '@webbridge/memory-core';
import {
  GetRelevantContextInputSchema,
  GetStyleExamplesInputSchema,
  GetUserProfileInputSchema,
  SaveUserFeedbackInputSchema,
  UpdateMemoryInputSchema,
  WebBridgeError,
} from '@webbridge/shared';

function formatToolSuccess(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function formatToolError(err: unknown) {
  const structured =
    err instanceof WebBridgeError
      ? err.toJSON()
      : {
          code: 'INTERNAL_ERROR' as const,
          message: err instanceof Error ? err.message : 'Unknown error',
        };

  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(structured, null, 2) }],
  };
}

export function registerMemoryTools(server: McpServer, repository: MemoryRepository): void {
  server.tool(
    'get_user_profile',
    'Retrieve the user profile containing general writing, tone, and formatting preferences',
    GetUserProfileInputSchema.shape,
    async () => {
      try {
        const profile = await repository.getUserProfile();
        return formatToolSuccess({ profile });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'get_relevant_context',
    'Retrieve structured user memories filtered by category or keyword',
    GetRelevantContextInputSchema.shape,
    async (args) => {
      try {
        const memories = await repository.getRelevantContext(args);
        return formatToolSuccess({ memories });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'get_style_examples',
    'Retrieve approved before/after style examples showing how the user edits AI output',
    GetStyleExamplesInputSchema.shape,
    async (args) => {
      try {
        const examples = await repository.getStyleExamples(args);
        return formatToolSuccess({ examples });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'save_user_feedback',
    'Store a user-revised example and optional pending preference for explicit approval',
    SaveUserFeedbackInputSchema.shape,
    async (args) => {
      try {
        const result = await repository.saveUserFeedback(args);
        return formatToolSuccess(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'update_memory',
    'Update memory content, category, or approval status',
    UpdateMemoryInputSchema.shape,
    async (args) => {
      try {
        const memory = await repository.updateMemory(args);
        return formatToolSuccess({ memory });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
