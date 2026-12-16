import { useEffect, useState } from 'react';
import type { BridgeStatus, SitePermissionConfig } from '@webbridge/shared';
import {
  buildMcpClientConfigSnippet,
  CONNECTION_STATE_COLORS,
  CONNECTION_STATE_LABELS,
  DEFAULT_BRIDGE_STATUS,
  getConnectionGuidance,
} from '../shared/bridgeStatus';
import { SecurityControls } from '../shared/SecurityControls';

const DEFAULT_PUBLIC_GATEWAY_URL = 'https://tether-kxlm.onrender.com';

interface RemoteGatewayStatusView {
  state: 'unpaired' | 'pairing' | 'connecting' | 'connected' | 'reconnecting' | 'error';
  gatewayUrl: string | null;
  deviceId: string | null;
  userId: string | null;
  lastError: string | null;
}

export function App() {
  const [status, setStatus] = useState<BridgeStatus>(DEFAULT_BRIDGE_STATUS);
  const [portInput, setPortInput] = useState('37412');
  const [tokenInput, setTokenInput] = useState('');
  const [serverPathInput, setServerPathInput] = useState(
    'C:/path/to/webbridge/apps/mcp-server/dist/index.js',
  );
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<'url' | 'claude' | 'snippet' | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteGatewayStatusView>({
    state: 'unpaired',
    gatewayUrl: null,
    deviceId: null,
    userId: null,
    lastError: null,
  });
  const [gatewayUrlInput, setGatewayUrlInput] = useState(DEFAULT_PUBLIC_GATEWAY_URL);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const [activeSite, setActiveSite] = useState<{ origin: string; hostname: string; allowed: boolean } | null>(
    null,
  );

  const applyStatus = (next: BridgeStatus) => {
    setStatus(next);
    setPortInput(String(next.port));
    if (next.serverInfo?.serverEntryPath) {
      setServerPathInput(next.serverInfo.serverEntryPath.replace(/\\/g, '/'));
    }
  };

  const refreshActiveTabSite = () => {
    if (!chrome.tabs?.query) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const rawUrl = tabs?.[0]?.url;
      if (!rawUrl || (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))) {
        setActiveSite(null);
        return;
      }
      try {
        const parsed = new URL(rawUrl);
        const origin = parsed.origin;
        const hostname = parsed.hostname;
        chrome.runtime.sendMessage(
          { type: 'get_site_permissions' },
          (reply?: { ok: boolean; config?: SitePermissionConfig }) => {
            if (!reply?.ok || !reply.config) return;
            const rule = reply.config.rules.find(
              (r) => r.pattern === origin || r.pattern === hostname || r.pattern === `${hostname}/*`,
            );
            setActiveSite({
              origin,
              hostname,
              allowed: rule?.decision === 'allow',
            });
          },
        );
      } catch {
        setActiveSite(null);
      }
    });
  };

  const refreshStatus = () => {
    chrome.runtime.sendMessage({ type: 'get_bridge_status' }, (reply?: BridgeStatus) => {
      if (reply) applyStatus(reply);
    });
    chrome.runtime.sendMessage({ type: 'remote_gateway_status' }, (reply?: RemoteGatewayStatusView) => {
      if (reply) {
        setRemoteStatus(reply);
        if (reply.gatewayUrl) setGatewayUrlInput(reply.gatewayUrl);
      }
    });
    refreshActiveTabSite();
  };

  useEffect(() => {
    refreshStatus();
    const listener = (message: {
      type?: string;
      status?: BridgeStatus | RemoteGatewayStatusView;
    }) => {
      if (message?.type === 'bridge_status_changed' && message.status) {
        applyStatus(message.status as BridgeStatus);
      }
      if (message?.type === 'remote_gateway_status_changed' && message.status) {
        setRemoteStatus(message.status as RemoteGatewayStatusView);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  const handlePairRemoteGateway = () => {
    setRemoteNotice('Opening sign-in tab...');
    chrome.runtime.sendMessage(
      { type: 'remote_gateway_pair', gatewayUrl: gatewayUrlInput || DEFAULT_PUBLIC_GATEWAY_URL },
      (reply?: { ok: boolean; error?: string }) => {
        if (reply?.ok) {
          setRemoteNotice('Connected! Copy the MCP link below into your AI.');
        } else {
          setRemoteNotice(reply?.error ?? 'Sign-in / pairing failed');
        }
        refreshStatus();
      },
    );
  };

  const handleUnpairRemoteGateway = () => {
    chrome.runtime.sendMessage({ type: 'remote_gateway_unpair' }, () => {
      setRemoteNotice('Disconnected.');
      refreshStatus();
    });
  };

  const handleToggleCurrentSite = () => {
    if (!activeSite) return;
    if (activeSite.allowed) {
      chrome.runtime.sendMessage(
        { type: 'remove_site_permission', pattern: activeSite.hostname },
        () => refreshActiveTabSite(),
      );
    } else {
      chrome.runtime.sendMessage(
        { type: 'set_site_permission', pattern: activeSite.hostname, decision: 'allow' },
        () => refreshActiveTabSite(),
      );
    }
  };

  const handleOpenSidepanel = async () => {
    try {
      if (chrome.sidePanel?.open && chrome.windows?.getCurrent) {
        const win = await chrome.windows.getCurrent();
        if (win.id !== undefined) {
          await chrome.sidePanel.open({ windowId: win.id });
        }
      }
    } catch {
      // Ignore if sidePanel API is unavailable.
    }
  };

  const handleSaveSettings = () => {
    const port = Number(portInput) || 37412;
    chrome.runtime.sendMessage(
      { type: 'save_bridge_settings', port, token: tokenInput },
      () => {
        setSavedNotice('Settings saved. Connecting...');
        setTimeout(refreshStatus, 300);
      },
    );
  };

  const handleReconnect = () => {
    chrome.runtime.sendMessage({ type: 'reconnect_bridge' }, () => {
      setTimeout(refreshStatus, 300);
    });
  };

  const effectiveServerPath = status.serverInfo?.serverEntryPath ?? serverPathInput;
  const mcpSnippet = buildMcpClientConfigSnippet(
    effectiveServerPath,
    status.port,
    status.serverInfo?.env,
  );

  const activeGatewayBase = (remoteStatus.gatewayUrl || gatewayUrlInput || DEFAULT_PUBLIC_GATEWAY_URL).replace(/\/+$/, '');
  const remoteMcpUrl = `${activeGatewayBase}/mcp`;
  const claudeCodeCmd = `claude mcp add --transport http tether ${remoteMcpUrl}`;

  const copyText = async (value: string, key: 'url' | 'claude' | 'snippet') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setCopiedKey(null);
    }
  };

  const isCloudConnected = remoteStatus.state === 'connected';
  const isLocalConnected = status.authenticated;
  const isAnyConnected = isCloudConnected || isLocalConnected;

  return (
    <main style={{ width: 350, padding: 14, fontFamily: 'system-ui, -apple-system, sans-serif', fontSize: 13, color: '#111827' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <div>
          <h1 style={{ fontSize: 16, fontWeight: 700, margin: 0 }}>Tether</h1>
          <div style={{ fontSize: 11, color: '#6b7280' }}>Your Browser + Local Context for any AI</div>
        </div>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            padding: '3px 8px',
            borderRadius: 999,
            background: isAnyConnected ? '#dcfce7' : '#fef3c7',
            color: isAnyConnected ? '#166534' : '#92400e',
          }}
        >
          {isCloudConnected ? 'Cloud Ready' : isLocalConnected ? 'Local Ready' : 'Setup'}
        </span>
      </header>

      <section style={{ padding: 12, borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0', marginBottom: 10 }}>
        {!isCloudConnected ? (
          <>
            <p style={{ margin: '0 0 8px', fontSize: 12, color: '#334155' }}>
              Sign in once to connect Claude.ai, ChatGPT, Claude Code, or Cursor to your browser and local memory.
            </p>
            <button
              type="button"
              onClick={handlePairRemoteGateway}
              disabled={remoteStatus.state === 'pairing'}
              style={{
                width: '100%',
                padding: '8px 12px',
                borderRadius: 6,
                border: 'none',
                background: '#2563eb',
                color: '#fff',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {remoteStatus.state === 'pairing' ? 'Waiting for browser approval...' : 'Sign in & Connect'}
            </button>
          </>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                onClick={() => void copyText(remoteMcpUrl, 'url')}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  borderRadius: 6,
                  border: '1px solid #cbd5e1',
                  background: '#fff',
                  fontWeight: 600,
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                {copiedKey === 'url' ? 'Copied MCP URL!' : 'Copy MCP URL'}
              </button>
              <button
                type="button"
                onClick={() => void copyText(claudeCodeCmd, 'claude')}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  borderRadius: 6,
                  border: '1px solid #cbd5e1',
                  background: '#fff',
                  fontWeight: 600,
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                {copiedKey === 'claude' ? 'Copied CLI!' : 'Copy Claude Code'}
              </button>
            </div>
            <button
              type="button"
              onClick={() => void handleOpenSidepanel()}
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: 6,
                border: 'none',
                background: '#0f172a',
                color: '#fff',
                fontWeight: 600,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Open Context Vault (Sidebar)
            </button>
          </div>
        )}

        {remoteStatus.lastError && (
          <p style={{ margin: '6px 0 0', fontSize: 11, color: '#b91c1c' }} role="alert">
            {remoteStatus.lastError}
          </p>
        )}
        {remoteNotice && (
          <p style={{ margin: '6px 0 0', fontSize: 11, color: '#334155' }}>{remoteNotice}</p>
        )}
      </section>

      {activeSite && (
        <section
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '8px 10px',
            borderRadius: 8,
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            marginBottom: 10,
          }}
        >
          <div style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <strong>{activeSite.hostname}</strong>
            <div style={{ fontSize: 11, color: '#64748b' }}>
              {activeSite.allowed ? 'AI access allowed' : 'Blocked by default'}
            </div>
          </div>
          <button
            type="button"
            onClick={handleToggleCurrentSite}
            style={{
              padding: '5px 10px',
              borderRadius: 6,
              border: 'none',
              background: activeSite.allowed ? '#e2e8f0' : '#16a34a',
              color: activeSite.allowed ? '#1e293b' : '#fff',
              fontWeight: 600,
              fontSize: 11,
              cursor: 'pointer',
            }}
          >
            {activeSite.allowed ? 'Block' : 'Allow Site'}
          </button>
        </section>
      )}

      <details style={{ marginBottom: 10 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
          Site Permissions
        </summary>
        <div style={{ marginTop: 8 }}>
          <SecurityControls />
        </div>
      </details>

      <details open={!isCloudConnected}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
          Advanced &amp; Local CLI Bridge
        </summary>
        <div style={{ marginTop: 8, display: 'grid', gap: 8 }}>
          <label style={{ display: 'grid', gap: 3, fontSize: 12 }}>
            <span>Gateway URL</span>
            <input
              type="url"
              value={gatewayUrlInput}
              onChange={(e) => setGatewayUrlInput(e.target.value)}
              placeholder={DEFAULT_PUBLIC_GATEWAY_URL}
              style={{ padding: '4px 6px' }}
            />
          </label>
          {remoteStatus.state !== 'unpaired' && (
            <button type="button" onClick={handleUnpairRemoteGateway} style={{ fontSize: 11 }}>
              Disconnect Cloud Gateway
            </button>
          )}

          <div style={{ padding: 8, borderRadius: 6, background: '#f5f5f5', fontSize: 12 }}>
            <div>
              Local Bridge:{' '}
              <strong style={{ color: CONNECTION_STATE_COLORS[status.state] }}>
                {CONNECTION_STATE_LABELS[status.state]}
              </strong>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 11, color: '#444' }}>
              {getConnectionGuidance(status)}
            </p>
            {status.lastError && status.state === 'authentication_failed' && (
              <p style={{ margin: '4px 0 0', fontSize: 11, color: '#b91c1c' }} role="alert">
                {status.lastError}
              </p>
            )}
          </div>

          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span>Bridge Port</span>
            <input
              type="number"
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              style={{ padding: '4px 6px' }}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span>
              Bridge Token ({status.serverInfo?.tokenFilePath ?? '~/.webbridge/bridge-token'})
            </span>
            <input
              type="password"
              placeholder={status.missingToken ? 'Paste token from ~/.webbridge/bridge-token' : '••••••••'}
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              style={{ padding: '4px 6px' }}
            />
          </label>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={handleSaveSettings}>
              Save &amp; Connect
            </button>
            <button type="button" onClick={handleReconnect}>
              Reconnect
            </button>
          </div>
          {savedNotice && <p style={{ margin: 0, color: '#047857', fontSize: 12 }}>{savedNotice}</p>}

          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span>MCP Server Entry Path</span>
            <input
              type="text"
              aria-label="MCP Server Entry Path"
              value={serverPathInput}
              onChange={(e) => setServerPathInput(e.target.value)}
              style={{ padding: '4px 6px', fontSize: 11 }}
            />
          </label>
          <pre
            data-testid="mcp-config-snippet"
            style={{
              margin: 0,
              padding: 8,
              background: '#1e1e1e',
              color: '#e5e5e5',
              borderRadius: 4,
              fontSize: 11,
              overflowX: 'auto',
            }}
          >
            {mcpSnippet}
          </pre>
          <button type="button" onClick={() => void copyText(mcpSnippet, 'snippet')}>
            {copiedKey === 'snippet' ? 'Copied!' : 'Copy MCP Config'}
          </button>
        </div>
      </details>
    </main>
  );
}
