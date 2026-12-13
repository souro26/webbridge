import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MemoryRepository } from '@webbridge/memory-core';
import {
  DeleteMemoryInputSchema,
  DeleteStyleExampleInputSchema,
  DeleteUserProfileInputSchema,
  GetRelevantContextInputSchema,
  GetStyleExamplesInputSchema,
  GetUserProfileInputSchema,
  SavePreferenceInputSchema,
  SaveUserFeedbackInputSchema,
  UpdateMemoryInputSchema,
  UpsertUserProfileInputSchema,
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
    'Retrieve the user profile containing optional identity and writing, tone, and formatting preferences',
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
    'upsert_user_profile',
    'Create or update the local user profile (personal identity fields are optional; pass null to clear a field)',
    UpsertUserProfileInputSchema.shape,
    async (args) => {
      try {
        const profile = await repository.upsertUserProfile(args);
        return formatToolSuccess({ profile });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'delete_user_profile',
    'Delete the local user profile and all stored personal profile fields',
    DeleteUserProfileInputSchema.shape,
    async () => {
      try {
        await repository.deleteUserProfile();
        return formatToolSuccess({ deleted: true });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'get_relevant_context',
    'Retrieve structured user memories filtered by category or keyword, with source and ownership provenance',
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
    'Retrieve before/after style examples showing how the user edits AI output',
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
    'save_preference',
    'Store a directly stated explicit user preference without fabricating a before/after draft',
    SavePreferenceInputSchema.shape,
    async (args) => {
      try {
        const memory = await repository.savePreference(args);
        return formatToolSuccess({ memory });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'save_user_feedback',
    'Store a user-revised before/after example (if originalContent is provided) and optional pending preference for explicit approval',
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

  server.tool(
    'delete_memory',
    'Delete a stored memory entry by ID',
    DeleteMemoryInputSchema.shape,
    async (args) => {
      try {
        await repository.deleteMemory(args.id);
        return formatToolSuccess({ deleted: true, id: args.id });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.tool(
    'delete_style_example',
    'Delete a stored before/after style example by ID',
    DeleteStyleExampleInputSchema.shape,
    async (args) => {
      try {
        await repository.deleteStyleExample(args.id);
        return formatToolSuccess({ deleted: true, id: args.id });
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
