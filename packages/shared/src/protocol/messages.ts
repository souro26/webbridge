import { z } from 'zod';

export const BridgeActionSchema = z.enum([
  'ping',
  'browser_get_tabs',
  'browser_new_tab',
  'browser_new_window',
  'browser_navigate',
  'browser_get_page',
  'browser_click',
  'browser_type',
  'browser_screenshot',
]);

export type BridgeAction = z.infer<typeof BridgeActionSchema>;

export const StructuredErrorSchema = z.object({
  code: z.enum([
    'VALIDATION_ERROR',
    'AUTH_FAILED',
    'TRANSPORT_DISCONNECTED',
    'TRANSPORT_ERROR',
    'TIMEOUT',
    'EXTENSION_ERROR',
    'TAB_NOT_FOUND',
    'ELEMENT_NOT_FOUND',
    'SENSITIVE_FIELD_BLOCKED',
    'PERMISSION_DENIED',
    'DATABASE_ERROR',
    'NOT_FOUND',
    'NOT_IMPLEMENTED',
    'INTERNAL_ERROR',
  ]),
  message: z.string(),
  correlationId: z.string().optional(),
  details: z.record(z.unknown()).optional(),
});

export const AuthHelloMessageSchema = z.object({
  type: z.literal('auth_hello'),
  requestId: z.string().uuid(),
  token: z.string().min(1),
  clientVersion: z.string().min(1),
  timestamp: z.string().datetime(),
});

export const AuthAckMessageSchema = z.object({
  type: z.literal('auth_ack'),
  requestId: z.string().uuid(),
  authenticated: z.boolean(),
  error: StructuredErrorSchema.optional(),
  serverInfo: z
    .object({
      serverEntryPath: z.string().optional(),
      tokenFilePath: z.string().optional(),
      dbPath: z.string().optional(),
      requestTimeoutMs: z.number().int().positive().optional(),
      env: z.record(z.string()).optional(),
    })
    .optional(),
  timestamp: z.string().datetime(),
});

export const BridgeRequestMessageSchema = z.object({
  type: z.literal('request'),
  requestId: z.string().uuid(),
  correlationId: z.string().uuid(),
  action: BridgeActionSchema,
  payload: z.record(z.unknown()).default({}),
  timestamp: z.string().datetime(),
});

export const BridgeResponseMessageSchema = z.object({
  type: z.literal('response'),
  requestId: z.string().uuid(),
  correlationId: z.string().uuid(),
  ok: z.boolean(),
  payload: z.unknown().optional(),
  error: StructuredErrorSchema.optional(),
  timestamp: z.string().datetime(),
});

export const BridgeEventMessageSchema = z.object({
  type: z.literal('event'),
  event: z.enum(['extension_ready', 'tab_updated', 'heartbeat']),
  payload: z.record(z.unknown()).default({}),
  timestamp: z.string().datetime(),
});

export const ClientMemoryActionSchema = z.enum([
  'memory_overview',
  'memory_save_feedback',
  'memory_update',
  'memory_delete',
  'example_update',
  'example_delete',
  'profile_upsert',
  'profile_delete',
  'context_list',
  'context_save',
  'context_import',
  'context_delete',
]);

export const ClientRequestMessageSchema = z.object({
  type: z.literal('client_request'),
  requestId: z.string().uuid(),
  action: ClientMemoryActionSchema,
  payload: z.record(z.unknown()).default({}),
  timestamp: z.string().datetime(),
});

export const ClientResponseMessageSchema = z.object({
  type: z.literal('client_response'),
  requestId: z.string().uuid(),
  ok: z.boolean(),
  payload: z.unknown().optional(),
  error: StructuredErrorSchema.optional(),
  timestamp: z.string().datetime(),
});

export const BridgeWireMessageSchema = z.discriminatedUnion('type', [
  AuthHelloMessageSchema,
  AuthAckMessageSchema,
  BridgeRequestMessageSchema,
  BridgeResponseMessageSchema,
  BridgeEventMessageSchema,
  ClientRequestMessageSchema,
  ClientResponseMessageSchema,
]);

export type AuthHelloMessage = z.infer<typeof AuthHelloMessageSchema>;
export type AuthAckMessage = z.infer<typeof AuthAckMessageSchema>;
export type BridgeRequestMessage = z.infer<typeof BridgeRequestMessageSchema>;
export type BridgeResponseMessage = z.infer<typeof BridgeResponseMessageSchema>;
export type BridgeEventMessage = z.infer<typeof BridgeEventMessageSchema>;
export type ClientMemoryAction = z.infer<typeof ClientMemoryActionSchema>;
export type ClientRequestMessage = z.infer<typeof ClientRequestMessageSchema>;
export type ClientResponseMessage = z.infer<typeof ClientResponseMessageSchema>;
export type BridgeWireMessage = z.infer<typeof BridgeWireMessageSchema>;
