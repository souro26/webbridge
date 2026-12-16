import {
  buildChallengeSigningTranscript,
  parseTunnelMessage,
  type TunnelMcpFrameMessage,
} from '@webbridge/shared';
import { getOrCreateExtensionIdentity, signChallengeTranscript } from './deviceIdentity';
import type { ExtensionMcpDispatcher } from './mcpDispatcher';

export type RemoteTunnelState =
  | 'unpaired'
  | 'pairing'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface RemoteGatewayStatus {
  state: RemoteTunnelState;
  gatewayUrl: string | null;
  deviceId: string | null;
  userId: string | null;
  lastError: string | null;
}

export interface RemoteGatewayBinding {
  gatewayUrl: string;
  deviceId: string;
  userId: string;
  pairedAt: string;
}

const BINDING_STORAGE_KEY = 'remoteGatewayBinding';
const REMOTE_KEEPALIVE_ALARM = 'webbridge_remote_tunnel_keepalive';

function toTunnelWsUrl(gatewayHttpUrl: string): string {
  const url = new URL(gatewayHttpUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/tunnel';
  url.search = '';
  url.hash = '';
  return url.toString();
}

export class ExtensionRemoteGatewayClient {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1_000;
  private disposed = false;
  private pairingAbort: AbortController | null = null;
  private status: RemoteGatewayStatus = {
    state: 'unpaired',
    gatewayUrl: null,
    deviceId: null,
    userId: null,
    lastError: null,
  };

  constructor(
    private readonly dispatcher: ExtensionMcpDispatcher,
    private readonly onStatusChange: (status: RemoteGatewayStatus) => void,
    private readonly getClientVersion: () => string,
  ) {}

  getStatus(): RemoteGatewayStatus {
    return { ...this.status };
  }

  private setStatus(next: Partial<RemoteGatewayStatus>): void {
    this.status = { ...this.status, ...next };
    this.onStatusChange(this.getStatus());
  }

  async init(): Promise<void> {
    const stored = await chrome.storage.local.get([BINDING_STORAGE_KEY]);
    const binding = stored[BINDING_STORAGE_KEY] as RemoteGatewayBinding | undefined;
    if (binding?.gatewayUrl && binding?.deviceId && binding?.userId) {
      this.setStatus({
        state: 'connecting',
        gatewayUrl: binding.gatewayUrl,
        deviceId: binding.deviceId,
        userId: binding.userId,
        lastError: null,
      });
      await this.connect();
    } else {
      this.setStatus({ state: 'unpaired', gatewayUrl: null, deviceId: null, userId: null });
    }
  }

  async pairAndConnect(rawGatewayUrl: string, deviceName = 'WebBridge Chrome Extension'): Promise<RemoteGatewayBinding> {
    const gatewayUrl = rawGatewayUrl.trim().replace(/\/+$/, '');
    const parsed = new URL(gatewayUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Gateway URL must start with https:// or http://');
    }

    this.pairingAbort?.abort();
    const abort = new AbortController();
    this.pairingAbort = abort;

    const identity = await getOrCreateExtensionIdentity();
    this.setStatus({
      state: 'pairing',
      gatewayUrl,
      deviceId: identity.deviceId,
      userId: null,
      lastError: null,
    });

    const startRes = await fetch(`${gatewayUrl}/api/pairing/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: identity.deviceId,
        publicKeyPem: identity.publicKeyPem,
        deviceName,
      }),
      signal: abort.signal,
    });
    if (!startRes.ok) {
      const msg = `Pairing start failed (HTTP ${startRes.status})`;
      this.setStatus({ state: 'error', lastError: msg });
      throw new Error(msg);
    }

    const startJson = (await startRes.json()) as {
      pairingCode: string;
      verificationUri: string;
      expiresAt: string;
    };

    if (chrome.tabs?.create && startJson.verificationUri) {
      await chrome.tabs.create({ url: startJson.verificationUri });
    }

    const deadline = new Date(startJson.expiresAt).getTime();
    while (!abort.signal.aborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      if (abort.signal.aborted) break;

      const pollRes = await fetch(`${gatewayUrl}/api/pairing/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairingCode: startJson.pairingCode,
          deviceId: identity.deviceId,
        }),
        signal: abort.signal,
      });
      if (!pollRes.ok) {
        continue;
      }
      const pollJson = (await pollRes.json()) as {
        status: string;
        userId?: string;
      };
      if (pollJson.status === 'approved' && pollJson.userId) {
        const binding: RemoteGatewayBinding = {
          gatewayUrl,
          deviceId: identity.deviceId,
          userId: pollJson.userId,
          pairedAt: new Date().toISOString(),
        };
        await chrome.storage.local.set({ [BINDING_STORAGE_KEY]: binding });
        this.setStatus({
          state: 'connecting',
          gatewayUrl: binding.gatewayUrl,
          deviceId: binding.deviceId,
          userId: binding.userId,
          lastError: null,
        });
        await this.connect();
        return binding;
      }
      if (pollJson.status === 'expired') {
        throw new Error('Pairing code expired before approval');
      }
    }

    throw new Error('Pairing timed out or was cancelled');
  }

  async unpair(): Promise<void> {
    this.pairingAbort?.abort();
    this.clearTimers();
    this.closeSocket(1000, 'Unpaired by user');
    await chrome.storage.local.remove([BINDING_STORAGE_KEY]);
    void chrome.alarms?.clear(REMOTE_KEEPALIVE_ALARM);
    this.setStatus({
      state: 'unpaired',
      gatewayUrl: null,
      deviceId: null,
      userId: null,
      lastError: null,
    });
  }

  async connect(): Promise<void> {
    if (this.disposed) return;
    const stored = await chrome.storage.local.get([BINDING_STORAGE_KEY]);
    const binding = stored[BINDING_STORAGE_KEY] as RemoteGatewayBinding | undefined;
    if (!binding?.gatewayUrl || !binding?.deviceId || !binding?.userId) {
      this.setStatus({ state: 'unpaired' });
      return;
    }

    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.clearReconnectTimer();
    const identity = await getOrCreateExtensionIdentity();
    const wsUrl = toTunnelWsUrl(binding.gatewayUrl);
    this.setStatus({
      state: 'connecting',
      gatewayUrl: binding.gatewayUrl,
      deviceId: identity.deviceId,
      userId: binding.userId,
      lastError: null,
    });

    const ws = new WebSocket(wsUrl);
    this.socket = ws;

    ws.addEventListener('message', (event) => {
      void this.handleRawMessage(ws, event.data, identity.deviceId, binding.userId, identity.privateKey);
    });

    ws.addEventListener('close', (event) => {
      if (this.socket === ws) {
        this.socket = null;
      }
      if (this.disposed) return;
      if (event.code === 4003) {
        this.setStatus({
          state: 'error',
          lastError: 'Device was revoked on the Gateway; pair again to reconnect.',
        });
        return;
      }
      if (this.status.state !== 'unpaired') {
        this.scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect.
    });
  }

  onKeepaliveAlarm(alarmName: string): void {
    if (alarmName !== REMOTE_KEEPALIVE_ALARM) return;
    if (this.socket?.readyState !== WebSocket.OPEN && this.status.gatewayUrl) {
      void this.connect();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pairingAbort?.abort();
    this.clearTimers();
    this.closeSocket(1000, 'Extension suspending');
  }

  private async handleRawMessage(
    ws: WebSocket,
    data: unknown,
    deviceId: string,
    userId: string,
    privateKey: CryptoKey,
  ): Promise<void> {
    if (typeof data !== 'string' && !(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) {
      return;
    }
    const raw = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    const msg = parseTunnelMessage(raw);

    if (msg.type === 'tunnel_challenge') {
      const transcript = buildChallengeSigningTranscript({
        challengeId: msg.challengeId,
        nonce: msg.nonce,
        deviceId,
        userId,
        gatewayOrigin: msg.gatewayOrigin,
        issuedAt: msg.issuedAt,
        expiresAt: msg.expiresAt,
      });
      const signature = await signChallengeTranscript(privateKey, transcript);
      ws.send(
        JSON.stringify({
          type: 'tunnel_auth',
          challengeId: msg.challengeId,
          deviceId,
          userId,
          signature,
          clientVersion: this.getClientVersion(),
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    if (msg.type === 'tunnel_auth_ack') {
      if (msg.authenticated) {
        this.backoffMs = 1_000;
        chrome.alarms?.create(REMOTE_KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
        this.setStatus({ state: 'connected', lastError: null });
      } else {
        this.setStatus({
          state: 'error',
          lastError: msg.error?.message ?? 'Gateway authentication failed',
        });
        ws.close(4001, 'Auth failed');
      }
      return;
    }

    if (msg.type === 'tunnel_ping') {
      ws.send(
        JSON.stringify({
          type: 'tunnel_pong',
          seq: msg.seq,
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    this.dispatcher.handleTunnelMessage(msg, deviceId, (frame: TunnelMcpFrameMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(frame));
      }
    });
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.setStatus({ state: 'reconnecting' });
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearReconnectTimer();
  }

  private closeSocket(code: number, reason: string): void {
    if (this.socket) {
      try {
        this.socket.close(code, reason);
      } catch {
        // Ignore.
      }
      this.socket = null;
    }
  }
}
