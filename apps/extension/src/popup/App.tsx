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
    <main
      style={{
        width: 356,
        padding: 16,
        background: '#FAF6F0',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
        fontSize: 13,
        color: '#1B2A4A',
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <div>
          <h1 style={{ fontSize: 17, fontWeight: 700, margin: 0, color: '#1B2A4A', letterSpacing: '-0.01em' }}>
            Tether
          </h1>
          <div style={{ fontSize: 11, color: '#6E5A4F', marginTop: 1 }}>
            Your Browser + Local Context for any AI
          </div>
        </div>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            padding: '4px 10px',
            borderRadius: 999,
            background: isAnyConnected ? '#E4EDE6' : '#F3E9DC',
            color: isAnyConnected ? '#264D36' : '#7A5438',
            border: `1px solid ${isAnyConnected ? '#C6DACB' : '#E2D0BA'}`,
          }}
        >
          {isAnyConnected ? 'Ready' : 'Setup'}
        </span>
      </header>

      <section
        style={{
          padding: 14,
          borderRadius: 12,
          background: '#FFFDF9',
          border: '1px solid #E6DDD0',
          boxShadow: '0 2px 8px rgba(45, 34, 24, 0.04)',
          marginBottom: 10,
        }}
      >
        {!isCloudConnected ? (
          <>
            <p style={{ margin: '0 0 10px', fontSize: 12, lineHeight: 1.45, color: '#5C4A3E' }}>
              Sign in once to connect Claude.ai, ChatGPT, Claude Code, or Cursor to your browser and local memory.
            </p>
            <button
              type="button"
              onClick={handlePairRemoteGateway}
              disabled={remoteStatus.state === 'pairing'}
              style={{
                width: '100%',
                padding: '9px 12px',
                borderRadius: 8,
                border: 'none',
                background: '#1E3A5F',
                color: '#FAF6F0',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              {remoteStatus.state === 'pairing' ? 'Waiting for browser approval...' : 'Sign in & Connect'}
            </button>
          </>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                onClick={() => void copyText(remoteMcpUrl, 'url')}
                style={{
                  flex: 1,
                  padding: '7px 8px',
                  borderRadius: 8,
                  border: '1px solid #DDD1C2',
                  background: '#F4EDE3',
                  color: '#5C4738',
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
                  padding: '7px 8px',
                  borderRadius: 8,
                  border: '1px solid #DDD1C2',
                  background: '#F4EDE3',
                  color: '#5C4738',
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
                padding: '8px 10px',
                borderRadius: 8,
                border: 'none',
                background: '#1E3A5F',
                color: '#FAF6F0',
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
          <p
            style={{
              margin: '8px 0 0',
              padding: '6px 8px',
              borderRadius: 6,
              background: '#FDF2F0',
              fontSize: 11,
              color: '#9B3B3B',
            }}
            role="alert"
          >
            {remoteStatus.lastError}
          </p>
        )}
        {remoteNotice && (
          <p style={{ margin: '8px 0 0', fontSize: 11, color: '#6E5A4F' }}>{remoteNotice}</p>
        )}
      </section>

      {activeSite && (
        <section
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '10px 12px',
            borderRadius: 10,
            background: '#FFFDF9',
            border: '1px solid #E6DDD0',
            marginBottom: 10,
          }}
        >
          <div style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <strong style={{ color: '#1B2A4A' }}>{activeSite.hostname}</strong>
            <div style={{ fontSize: 11, color: '#6E5A4F' }}>
              {activeSite.allowed ? 'AI access allowed' : 'Blocked by default'}
            </div>
          </div>
          <button
            type="button"
            onClick={handleToggleCurrentSite}
            style={{
              padding: '6px 11px',
              borderRadius: 8,
              border: activeSite.allowed ? '1px solid #DDD1C2' : 'none',
              background: activeSite.allowed ? '#F4EDE3' : '#1E3A5F',
              color: activeSite.allowed ? '#5C4738' : '#FAF6F0',
              fontWeight: 600,
              fontSize: 11,
              cursor: 'pointer',
            }}
          >
            {activeSite.allowed ? 'Block' : 'Allow Site'}
          </button>
        </section>
      )}

      <details
        style={{
          marginBottom: 10,
          padding: '8px 10px',
          borderRadius: 10,
          background: '#FFFDF9',
          border: '1px solid #E6DDD0',
        }}
      >
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12, color: '#1B2A4A' }}>
          Site Permissions
        </summary>
        <div style={{ marginTop: 8 }}>
          <SecurityControls />
        </div>
      </details>

      <details
        open={!isCloudConnected}
        style={{
          padding: '8px 10px',
          borderRadius: 10,
          background: '#FFFDF9',
          border: '1px solid #E6DDD0',
        }}
      >
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12, color: '#1B2A4A' }}>
          Advanced &amp; Local CLI Bridge
        </summary>
        <div style={{ marginTop: 8, display: 'grid', gap: 8 }}>
          <label style={{ display: 'grid', gap: 3, fontSize: 12, color: '#5C4A3E' }}>
            <span>Gateway URL</span>
            <input
              type="url"
              value={gatewayUrlInput}
              onChange={(e) => setGatewayUrlInput(e.target.value)}
              placeholder={DEFAULT_PUBLIC_GATEWAY_URL}
              style={{ padding: '5px 7px', borderRadius: 6, border: '1px solid #DDD1C2', background: '#FAF6F0', color: '#1B2A4A' }}
            />
          </label>
          {remoteStatus.state !== 'unpaired' && (
            <button
              type="button"
              onClick={handleUnpairRemoteGateway}
              style={{
                fontSize: 11,
                padding: '5px 8px',
                borderRadius: 6,
                border: '1px solid #DDD1C2',
                background: '#F4EDE3',
                color: '#5C4738',
                cursor: 'pointer',
              }}
            >
              Disconnect Cloud Gateway
            </button>
          )}

          <div style={{ padding: 8, borderRadius: 8, background: '#FAF6F0', border: '1px solid #E6DDD0', fontSize: 12 }}>
            <div>
              Local Bridge:{' '}
              <strong style={{ color: CONNECTION_STATE_COLORS[status.state] }}>
                {CONNECTION_STATE_LABELS[status.state]}
              </strong>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 11, color: '#6E5A4F' }}>
              {getConnectionGuidance(status)}
            </p>
            {status.lastError && status.state === 'authentication_failed' && (
              <p style={{ margin: '4px 0 0', fontSize: 11, color: '#9B3B3B' }} role="alert">
                {status.lastError}
              </p>
            )}
          </div>

          <label style={{ display: 'grid', gap: 4, fontSize: 12, color: '#5C4A3E' }}>
            <span>Bridge Port</span>
            <input
              type="number"
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              style={{ padding: '5px 7px', borderRadius: 6, border: '1px solid #DDD1C2', background: '#FAF6F0', color: '#1B2A4A' }}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 12, color: '#5C4A3E' }}>
            <span>
              Bridge Token ({status.serverInfo?.tokenFilePath ?? '~/.webbridge/bridge-token'})
            </span>
            <input
              type="password"
              placeholder={status.missingToken ? 'Paste token from ~/.webbridge/bridge-token' : '••••••••'}
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              style={{ padding: '5px 7px', borderRadius: 6, border: '1px solid #DDD1C2', background: '#FAF6F0', color: '#1B2A4A' }}
            />
          </label>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={handleSaveSettings}
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                border: 'none',
                background: '#1E3A5F',
                color: '#FAF6F0',
                fontWeight: 600,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Save &amp; Connect
            </button>
            <button
              type="button"
              onClick={handleReconnect}
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                border: '1px solid #DDD1C2',
                background: '#F4EDE3',
                color: '#5C4738',
                fontWeight: 600,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Reconnect
            </button>
          </div>
          {savedNotice && <p style={{ margin: 0, color: '#264D36', fontSize: 12 }}>{savedNotice}</p>}

          <label style={{ display: 'grid', gap: 4, fontSize: 12, color: '#5C4A3E' }}>
            <span>MCP Server Entry Path</span>
            <input
              type="text"
              aria-label="MCP Server Entry Path"
              value={serverPathInput}
              onChange={(e) => setServerPathInput(e.target.value)}
              style={{ padding: '5px 7px', borderRadius: 6, border: '1px solid #DDD1C2', background: '#FAF6F0', color: '#1B2A4A', fontSize: 11 }}
            />
          </label>
          <pre
            data-testid="mcp-config-snippet"
            style={{
              margin: 0,
              padding: 8,
              background: '#1B2A4A',
              color: '#FAF6F0',
              borderRadius: 6,
              fontSize: 11,
              overflowX: 'auto',
            }}
          >
            {mcpSnippet}
          </pre>
          <button
            type="button"
            onClick={() => void copyText(mcpSnippet, 'snippet')}
            style={{
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid #DDD1C2',
              background: '#F4EDE3',
              color: '#5C4738',
              fontWeight: 600,
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            {copiedKey === 'snippet' ? 'Copied!' : 'Copy MCP Config'}
          </button>
        </div>
      </details>
    </main>
  );
}
