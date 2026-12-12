import type {
  BridgeAction,
  BridgeEventMessage,
  BridgeResponseMessage,
} from '@webbridge/shared';

export type BridgeEventHandler = (event: BridgeEventMessage) => void;
export type ConnectionStateHandler = () => void;

/**
 * Transport-agnostic contract between the BrowserController and the
 * underlying extension communication channel (WebSocket in v0.1, Chrome
 * Native Messaging in future versions).
 */
export interface BrowserTransport {
  isConnected(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendRequest(
    action: BridgeAction,
    payload: Record<string, unknown>,
    options?: { correlationId?: string; timeoutMs?: number },
  ): Promise<BridgeResponseMessage>;
  onEvent(handler: BridgeEventHandler): () => void;
  onDisconnect(handler: ConnectionStateHandler): () => void;
}
