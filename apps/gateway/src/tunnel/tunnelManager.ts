import { createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  buildChallengeSigningTranscript,
  parseTunnelMessage,
  type TunnelMcpFrameMessage,
  type TunnelWireMessage,
  WebBridgeError,
} from '@webbridge/shared';
import type WebSocket from 'ws';
import type { GatewayLogger } from '../logger.js';
import type { ControlPlaneStore } from '../store/controlPlaneStore.js';
import type { CoordinationBroker, TunnelConnectionRegistry } from './connectionRegistry.js';

export interface TunnelManagerOptions {
  instanceId: string;
  gatewayOrigin: string;
  maxFrameBytes: number;
  authTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  store: ControlPlaneStore;
  registry: TunnelConnectionRegistry;
  broker: CoordinationBroker;
  logger: GatewayLogger;
  onInboundMcpFrame: (userId: string, deviceId: string, frame: TunnelMcpFrameMessage) => void;
  onTunnelDisconnected: (deviceId: string, reason: string) => void;
}

interface ActiveTunnel {
  socket: WebSocket;
  deviceId: string;
  userId: string;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null;
  heartbeatSeq: number;
  outstandingSeq: number | null;
}

const WS_OPEN = 1;

export class TunnelManager {
  private readonly activeTunnels = new Map<string, ActiveTunnel>();
  private readonly unsubscribeRevocation: () => void;
  private stopped = false;

  constructor(private readonly options: TunnelManagerOptions) {
    this.unsubscribeRevocation = options.broker.onDeviceRevocation((event) => {
      void this.disconnectDevice(event.deviceId, 4003, 'Device revoked');
    });
  }

  isDeviceConnected(deviceId: string): boolean {
    const entry = this.activeTunnels.get(deviceId);
    return entry !== undefined && entry.socket.readyState === WS_OPEN;
  }

  getConnectedDeviceCount(): number {
    return this.activeTunnels.size;
  }

  sendToDevice(deviceId: string, message: TunnelWireMessage): void {
    const entry = this.activeTunnels.get(deviceId);
    if (!entry || entry.socket.readyState !== WS_OPEN) {
      throw new WebBridgeError(
        'TRANSPORT_DISCONNECTED',
        `No active tunnel connection for device ${deviceId}`,
      );
    }

    const serialized = JSON.stringify(message);
    if (Buffer.byteLength(serialized, 'utf8') > this.options.maxFrameBytes) {
      throw new WebBridgeError(
        'VALIDATION_ERROR',
        `Outbound tunnel frame exceeds maxFrameBytes (${this.options.maxFrameBytes})`,
      );
    }
    entry.socket.send(serialized);
  }

  async disconnectDevice(deviceId: string, code = 1000, reason = 'Disconnected'): Promise<void> {
    const entry = this.activeTunnels.get(deviceId);
    if (!entry) return;
    this.cleanupTunnelEntry(entry, reason);
    try {
      entry.socket.close(code, reason);
    } catch {
      // Ignore close errors on already-closing sockets.
    }
  }

  handleConnection(socket: WebSocket, _req: IncomingMessage): void {
    if (this.stopped) {
      socket.close(1001, 'Gateway shutting down');
      return;
    }

    const challengeId = randomUUID();
    const nonce = randomBytes(32).toString('base64url');
    const nowMs = Date.now();
    const expiresAtMs = nowMs + this.options.authTimeoutMs;

    let authenticated = false;
    let activeEntry: ActiveTunnel | null = null;
    let authTimeoutTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!authenticated) {
        this.options.logger.warn('Tunnel client authentication timed out');
        socket.close(4001, 'Authentication timeout');
      }
    }, this.options.authTimeoutMs);

    const clearAuthTimer = () => {
      if (authTimeoutTimer) {
        clearTimeout(authTimeoutTimer);
        authTimeoutTimer = null;
      }
    };

    try {
      socket.send(
        JSON.stringify({
          type: 'tunnel_challenge',
          challengeId,
          nonce,
          gatewayOrigin: this.options.gatewayOrigin,
          issuedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(expiresAtMs).toISOString(),
        }),
      );
    } catch {
      clearAuthTimer();
      socket.close(1011, 'Failed to send challenge');
      return;
    }

    socket.on('message', (raw) => {
      void (async () => {
        let msg: TunnelWireMessage;
        try {
          const normalized =
            typeof raw === 'string' || Buffer.isBuffer(raw)
              ? raw
              : Array.isArray(raw)
                ? Buffer.concat(raw)
                : Buffer.from(raw);
          msg = parseTunnelMessage(normalized, this.options.maxFrameBytes);
        } catch (err) {
          this.options.logger.warn('Rejected invalid tunnel frame', {
            message: err instanceof Error ? err.message : String(err),
          });
          if (!authenticated) {
            clearAuthTimer();
            socket.close(4002, 'Invalid handshake frame');
          }
          return;
        }

        if (!authenticated) {
          if (msg.type !== 'tunnel_auth') {
            clearAuthTimer();
            socket.close(4001, 'Authentication required');
            return;
          }

          clearAuthTimer();
          if (msg.challengeId !== challengeId || Date.now() >= expiresAtMs) {
            this.sendAuthAck(socket, msg.challengeId, msg.deviceId, false, 'TIMEOUT', 'Challenge invalid or expired');
            socket.close(4001, 'Challenge invalid or expired');
            return;
          }

          const device = await this.options.store.getDevice(msg.deviceId);
          if (!device || device.userId !== msg.userId || device.revokedAt !== null) {
            this.sendAuthAck(socket, msg.challengeId, msg.deviceId, false, 'AUTH_FAILED', 'Device not paired or revoked');
            socket.close(4001, 'Device not paired or revoked');
            return;
          }

          const transcript = buildChallengeSigningTranscript({
            challengeId,
            nonce,
            deviceId: msg.deviceId,
            userId: msg.userId,
            gatewayOrigin: this.options.gatewayOrigin,
            issuedAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(expiresAtMs).toISOString(),
          });

          let signatureValid = false;
          try {
            const pubKey = createPublicKey(device.publicKeyPem);
            const sigBuf = Buffer.from(msg.signature, 'base64url');
            signatureValid = verify(null, Buffer.from(transcript, 'utf8'), pubKey, sigBuf);
          } catch {
            signatureValid = false;
          }

          if (!signatureValid) {
            this.sendAuthAck(socket, msg.challengeId, msg.deviceId, false, 'AUTH_FAILED', 'Invalid Ed25519 signature');
            socket.close(4001, 'Invalid signature');
            return;
          }

          if (this.stopped || socket.readyState !== WS_OPEN) {
            socket.close(1001, 'Gateway shutting down');
            return;
          }

          // Supersede any older authenticated tunnel for the same deviceId only after new auth succeeds.
          const previous = this.activeTunnels.get(msg.deviceId);
          if (previous) {
            this.cleanupTunnelEntry(previous, 'Superseded by newer authenticated connection');
            try {
              previous.socket.close(4004, 'Superseded by newer connection');
            } catch {
              // Ignore close errors.
            }
          }

          authenticated = true;
          activeEntry = {
            socket,
            deviceId: msg.deviceId,
            userId: msg.userId,
            heartbeatTimer: null,
            heartbeatTimeoutTimer: null,
            heartbeatSeq: 0,
            outstandingSeq: null,
          };
          this.activeTunnels.set(msg.deviceId, activeEntry);

          const connectedIso = new Date().toISOString();
          await this.options.registry.register({
            deviceId: msg.deviceId,
            userId: msg.userId,
            instanceId: this.options.instanceId,
            connectedAt: connectedIso,
            lastHeartbeatAt: connectedIso,
          });

          this.sendAuthAck(socket, msg.challengeId, msg.deviceId, true);
          this.startHeartbeat(activeEntry);
          this.options.logger.info('Companion tunnel authenticated', {
            deviceId: msg.deviceId,
            userId: msg.userId,
          });
          return;
        }

        if (!activeEntry) return;

        switch (msg.type) {
          case 'tunnel_ping':
            try {
              this.sendToDevice(activeEntry.deviceId, {
                type: 'tunnel_pong',
                seq: msg.seq,
                timestamp: new Date().toISOString(),
              });
              await this.options.registry.touchHeartbeat(
                activeEntry.deviceId,
                this.options.instanceId,
                new Date().toISOString(),
              );
            } catch {
              // Ignore send failure; close handler will clean up.
            }
            return;

          case 'tunnel_pong':
            if (activeEntry.outstandingSeq !== null && msg.seq === activeEntry.outstandingSeq) {
              activeEntry.outstandingSeq = null;
              if (activeEntry.heartbeatTimeoutTimer) {
                clearTimeout(activeEntry.heartbeatTimeoutTimer);
                activeEntry.heartbeatTimeoutTimer = null;
              }
              await this.options.registry.touchHeartbeat(
                activeEntry.deviceId,
                this.options.instanceId,
                new Date().toISOString(),
              );
            }
            return;

          case 'mcp_frame':
            if (msg.deviceId !== activeEntry.deviceId) {
              this.options.logger.warn('Dropped mcp_frame with mismatched deviceId', {
                expectedDeviceId: activeEntry.deviceId,
                sessionId: msg.sessionId,
              });
              return;
            }
            this.options.onInboundMcpFrame(activeEntry.userId, activeEntry.deviceId, msg);
            return;

          default:
            this.options.logger.warn('Ignored unexpected tunnel frame type', {
              type: msg.type,
              deviceId: activeEntry.deviceId,
            });
        }
      })();
    });

    socket.on('close', () => {
      clearAuthTimer();
      if (activeEntry && this.activeTunnels.get(activeEntry.deviceId) === activeEntry) {
        this.cleanupTunnelEntry(activeEntry, 'Tunnel socket closed');
      }
    });

    socket.on('error', () => {
      clearAuthTimer();
      if (activeEntry && this.activeTunnels.get(activeEntry.deviceId) === activeEntry) {
        this.cleanupTunnelEntry(activeEntry, 'Tunnel socket error');
      }
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeRevocation();
    const entries = Array.from(this.activeTunnels.values());
    for (const entry of entries) {
      this.cleanupTunnelEntry(entry, 'Gateway shutting down');
      try {
        entry.socket.close(1001, 'Gateway shutting down');
      } catch {
        // Ignore close errors.
      }
    }
  }

  private sendAuthAck(
    socket: WebSocket,
    challengeId: string,
    deviceId: string,
    authenticated: boolean,
    errorCode?: string,
    errorMessage?: string,
  ): void {
    try {
      socket.send(
        JSON.stringify({
          type: 'tunnel_auth_ack',
          challengeId,
          authenticated,
          deviceId,
          ...(authenticated
            ? {}
            : {
                error: {
                  code: errorCode ?? 'AUTH_FAILED',
                  message: errorMessage ?? 'Authentication failed',
                },
              }),
          timestamp: new Date().toISOString(),
        }),
      );
    } catch {
      // Ignore send failure on closing socket.
    }
  }

  private startHeartbeat(entry: ActiveTunnel): void {
    entry.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.activeTunnels.get(entry.deviceId) !== entry) return;
      if (entry.outstandingSeq !== null) return;
      const seq = ++entry.heartbeatSeq;
      entry.outstandingSeq = seq;
      try {
        this.sendToDevice(entry.deviceId, {
          type: 'tunnel_ping',
          seq,
          timestamp: new Date().toISOString(),
        });
      } catch {
        void this.disconnectDevice(entry.deviceId, 4000, 'Heartbeat send failed');
        return;
      }

      entry.heartbeatTimeoutTimer = setTimeout(() => {
        if (this.activeTunnels.get(entry.deviceId) !== entry || entry.outstandingSeq !== seq) {
          return;
        }
        this.options.logger.warn('Companion tunnel heartbeat timed out', {
          deviceId: entry.deviceId,
        });
        void this.disconnectDevice(entry.deviceId, 4000, 'Heartbeat timeout');
      }, this.options.heartbeatTimeoutMs);
    }, this.options.heartbeatIntervalMs);
  }

  private cleanupTunnelEntry(entry: ActiveTunnel, reason: string): void {
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    if (entry.heartbeatTimeoutTimer) {
      clearTimeout(entry.heartbeatTimeoutTimer);
      entry.heartbeatTimeoutTimer = null;
    }
    if (this.activeTunnels.get(entry.deviceId) === entry) {
      this.activeTunnels.delete(entry.deviceId);
      void this.options.registry.unregister(entry.deviceId, this.options.instanceId);
      this.options.onTunnelDisconnected(entry.deviceId, reason);
    }
  }
}
