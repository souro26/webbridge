export interface TunnelOwnerRecord {
  deviceId: string;
  userId: string;
  instanceId: string;
  connectedAt: string;
  lastHeartbeatAt: string;
}

/**
 * Tracks which Gateway instance currently owns an active Companion WSS tunnel.
 * In single-instance local dev, LocalTunnelConnectionRegistry stores this in memory.
 * In multi-instance production deployments, back this with a shared store (e.g., Redis)
 * so any Gateway instance can discover the owning instance and relay requests to it.
 *
 * PRIVACY INVARIANT: Stores only routing metadata (deviceId, userId, instanceId, timestamps).
 */
export interface TunnelConnectionRegistry {
  register(record: TunnelOwnerRecord): Promise<void>;
  unregister(deviceId: string, instanceId: string): Promise<void>;
  touchHeartbeat(deviceId: string, instanceId: string, timestamp: string): Promise<void>;
  getOwner(deviceId: string): Promise<TunnelOwnerRecord | null>;
}

export class LocalTunnelConnectionRegistry implements TunnelConnectionRegistry {
  private readonly owners = new Map<string, TunnelOwnerRecord>();

  async register(record: TunnelOwnerRecord): Promise<void> {
    this.owners.set(record.deviceId, { ...record });
  }

  async unregister(deviceId: string, instanceId: string): Promise<void> {
    const existing = this.owners.get(deviceId);
    if (existing && existing.instanceId === instanceId) {
      this.owners.delete(deviceId);
    }
  }

  async touchHeartbeat(deviceId: string, instanceId: string, timestamp: string): Promise<void> {
    const existing = this.owners.get(deviceId);
    if (existing && existing.instanceId === instanceId) {
      this.owners.set(deviceId, { ...existing, lastHeartbeatAt: timestamp });
    }
  }

  async getOwner(deviceId: string): Promise<TunnelOwnerRecord | null> {
    const existing = this.owners.get(deviceId);
    return existing ? { ...existing } : null;
  }
}

export interface DeviceRevocationEvent {
  deviceId: string;
  userId: string;
  revokedAt: string;
}

export interface CrossInstanceRelayRequest {
  targetInstanceId: string;
  deviceId: string;
  userId: string;
  sessionId: string;
  payload: unknown;
}

/**
 * Coordination broker for multi-instance Gateway deployments (e.g., Redis Pub/Sub).
 * Broadcasts device revocations and relays MCP requests to the instance owning
 * a device's active WSS tunnel.
 */
export interface CoordinationBroker {
  publishDeviceRevocation(event: DeviceRevocationEvent): Promise<void>;
  onDeviceRevocation(handler: (event: DeviceRevocationEvent) => void): () => void;
  relayToOwner?(request: CrossInstanceRelayRequest): Promise<void>;
}

export class LocalInProcessBroker implements CoordinationBroker {
  private readonly revocationListeners = new Set<(event: DeviceRevocationEvent) => void>();

  async publishDeviceRevocation(event: DeviceRevocationEvent): Promise<void> {
    for (const listener of this.revocationListeners) {
      listener(event);
    }
  }

  onDeviceRevocation(handler: (event: DeviceRevocationEvent) => void): () => void {
    this.revocationListeners.add(handler);
    return () => {
      this.revocationListeners.delete(handler);
    };
  }
}
