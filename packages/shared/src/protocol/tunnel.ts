import { type JSONRPCMessage, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { WebBridgeError } from '../types/errors.js';

export const DEFAULT_TUNNEL_MAX_FRAME_BYTES = 10 * 1024 * 1024;

const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:-]+$/, 'Identifier must contain only alphanumeric, ., _, :, or - characters');

export const TunnelChallengeMessageSchema = z
  .object({
    type: z.literal('tunnel_challenge'),
    challengeId: z.string().uuid(),
    nonce: z.string().min(32).max(256),
    gatewayOrigin: z.string().min(1).max(256),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();

export const TunnelAuthMessageSchema = z
  .object({
    type: z.literal('tunnel_auth'),
    challengeId: z.string().uuid(),
    deviceId: IdentifierSchema,
    userId: IdentifierSchema,
    signature: z.string().min(32).max(512),
    clientVersion: z.string().min(1).max(64),
    timestamp: z.string().datetime(),
  })
  .strict();

export const TunnelAuthErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(512),
  })
  .strict();

export const TunnelAuthAckMessageSchema = z
  .object({
    type: z.literal('tunnel_auth_ack'),
    challengeId: z.string().uuid(),
    authenticated: z.boolean(),
    deviceId: IdentifierSchema,
    error: TunnelAuthErrorSchema.optional(),
    timestamp: z.string().datetime(),
  })
  .strict();

export const TunnelSessionOpenMessageSchema = z
  .object({
    type: z.literal('session_open'),
    sessionId: z.string().uuid(),
    userId: IdentifierSchema,
    deviceId: IdentifierSchema,
    timestamp: z.string().datetime(),
  })
  .strict();

export const TunnelSessionCloseMessageSchema = z
  .object({
    type: z.literal('session_close'),
    sessionId: z.string().uuid(),
    reason: z.string().min(1).max(256).optional(),
    timestamp: z.string().datetime(),
  })
  .strict();

const McpJsonRpcPayloadSchema = z.custom<JSONRPCMessage>(
  (val) => JSONRPCMessageSchema.safeParse(val).success,
  { message: 'Invalid MCP JSON-RPC message' },
);

export const TunnelMcpFrameMessageSchema = z
  .object({
    type: z.literal('mcp_frame'),
    sessionId: z.string().uuid(),
    correlationId: z.string().uuid(),
    deviceId: IdentifierSchema,
    payload: McpJsonRpcPayloadSchema,
    timestamp: z.string().datetime(),
  })
  .strict();

export const TunnelPingMessageSchema = z
  .object({
    type: z.literal('tunnel_ping'),
    seq: z.number().int().nonnegative(),
    timestamp: z.string().datetime(),
  })
  .strict();

export const TunnelPongMessageSchema = z
  .object({
    type: z.literal('tunnel_pong'),
    seq: z.number().int().nonnegative(),
    timestamp: z.string().datetime(),
  })
  .strict();

export const TunnelWireMessageSchema = z.discriminatedUnion('type', [
  TunnelChallengeMessageSchema,
  TunnelAuthMessageSchema,
  TunnelAuthAckMessageSchema,
  TunnelSessionOpenMessageSchema,
  TunnelSessionCloseMessageSchema,
  TunnelMcpFrameMessageSchema,
  TunnelPingMessageSchema,
  TunnelPongMessageSchema,
]);

export type TunnelChallengeMessage = z.infer<typeof TunnelChallengeMessageSchema>;
export type TunnelAuthMessage = z.infer<typeof TunnelAuthMessageSchema>;
export type TunnelAuthAckMessage = z.infer<typeof TunnelAuthAckMessageSchema>;
export type TunnelSessionOpenMessage = z.infer<typeof TunnelSessionOpenMessageSchema>;
export type TunnelSessionCloseMessage = z.infer<typeof TunnelSessionCloseMessageSchema>;
export type TunnelMcpFrameMessage = z.infer<typeof TunnelMcpFrameMessageSchema>;
export type TunnelPingMessage = z.infer<typeof TunnelPingMessageSchema>;
export type TunnelPongMessage = z.infer<typeof TunnelPongMessageSchema>;
export type TunnelWireMessage = z.infer<typeof TunnelWireMessageSchema>;

export function buildChallengeSigningTranscript(params: {
  challengeId: string;
  nonce: string;
  deviceId: string;
  userId: string;
  gatewayOrigin: string;
  issuedAt: string;
  expiresAt: string;
}): string {
  return JSON.stringify([
    'webbridge-tunnel-auth-v1',
    params.challengeId,
    params.nonce,
    params.deviceId,
    params.userId,
    params.gatewayOrigin,
    params.issuedAt,
    params.expiresAt,
  ]);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function parseTunnelMessage(
  raw: string | Uint8Array,
  maxFrameBytes = DEFAULT_TUNNEL_MAX_FRAME_BYTES,
): TunnelWireMessage {
  const byteLength = typeof raw === 'string' ? textEncoder.encode(raw).byteLength : raw.byteLength;
  if (byteLength > maxFrameBytes) {
    throw new WebBridgeError(
      'VALIDATION_ERROR',
      `Tunnel frame (${byteLength} bytes) exceeds maximum allowed size (${maxFrameBytes} bytes)`,
    );
  }

  let parsedJson: unknown;
  try {
    const text = typeof raw === 'string' ? raw : textDecoder.decode(raw);
    parsedJson = JSON.parse(text);
  } catch {
    throw new WebBridgeError('VALIDATION_ERROR', 'Tunnel frame is not valid JSON');
  }

  const result = TunnelWireMessageSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new WebBridgeError('VALIDATION_ERROR', 'Malformed or unknown tunnel message', {
      details: { issues: result.error.issues },
    });
  }

  return result.data;
}
