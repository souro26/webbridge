import { useEffect, useState } from 'react';
import type { BridgeStatus } from '@webbridge/shared';
import {
  buildMcpClientConfigSnippet,
  CONNECTION_STATE_COLORS,
  CONNECTION_STATE_LABELS,
  DEFAULT_BRIDGE_STATUS,
  getConnectionGuidance,
} from '../shared/bridgeStatus';
import { SecurityControls } from '../shared/SecurityControls';

export function App() {
  const [status, setStatus] = useState<BridgeStatus>(DEFAULT_BRIDGE_STATUS);
  const [portInput, setPortInput] = useState('37412');
  const [tokenInput, setTokenInput] = useState('');
  const [serverPathInput, setServerPathInput] = useState(
    'C:/path/to/webbridge/apps/mcp-server/dist/index.js',
  );
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState(false);

  const applyStatus = (next: BridgeStatus) => {
    setStatus(next);
    setPortInput(String(next.port));
    if (next.serverInfo?.serverEntryPath) {
      setServerPathInput(next.serverInfo.serverEntryPath.replace(/\\/g, '/'));
    }
  };

  const refreshStatus = () => {
    chrome.runtime.sendMessage({ type: 'get_bridge_status' }, (reply?: BridgeStatus) => {
      if (reply) applyStatus(reply);
    });
  };

  useEffect(() => {
    refreshStatus();
    const listener = (message: { type?: string; status?: BridgeStatus }) => {
      if (message?.type === 'bridge_status_changed' && message.status) {
        applyStatus(message.status);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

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

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(mcpSnippet);
      setCopiedNotice(true);
      setTimeout(() => setCopiedNotice(false), 2000);
    } catch {
      setCopiedNotice(false);
    }
  };

  return (
    <main style={{ width: 340, padding: 14, fontFamily: 'system-ui, sans-serif', fontSize: 13 }}>
      <h1 style={{ fontSize: 16, margin: '0 0 8px' }}>WebBridge</h1>

      <section
        style={{
          padding: 10,
          borderRadius: 6,
          background: '#f5f5f5',
          marginBottom: 12,
        }}
      >
        <div>
          Status:{' '}
          <strong style={{ color: CONNECTION_STATE_COLORS[status.state] }}>
            {CONNECTION_STATE_LABELS[status.state]}
          </strong>
        </div>
        <p style={{ margin: '6px 0 0', fontSize: 12, color: '#444' }}>
          {getConnectionGuidance(status)}
        </p>
        {status.lastError && status.state === 'authentication_failed' && (
          <p style={{ margin: '4px 0 0', fontSize: 12, color: '#b91c1c' }} role="alert">
            {status.lastError}
          </p>
        )}
      </section>

      <div style={{ display: 'grid', gap: 8, marginBottom: 10 }}>
        <label style={{ display: 'grid', gap: 4 }}>
          <span>Bridge Port</span>
          <input
            type="number"
            value={portInput}
            onChange={(e) => setPortInput(e.target.value)}
            style={{ padding: '4px 6px' }}
          />
        </label>
        <label style={{ display: 'grid', gap: 4 }}>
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
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <button type="button" onClick={handleSaveSettings}>
          Save & Connect
        </button>
        <button type="button" onClick={handleReconnect}>
          Reconnect
        </button>
      </div>

      {savedNotice && <p style={{ margin: '0 0 10px', color: '#047857', fontSize: 12 }}>{savedNotice}</p>}

      <details open={status.state === 'not_configured' || status.state === 'server_unavailable'}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: 6 }}>
          MCP Client Setup
        </summary>
        <p style={{ margin: '0 0 6px', fontSize: 12, color: '#444' }}>
          1. Run <code>node &lt;repo&gt;/apps/mcp-server/dist/index.js --setup</code> or paste the
          server path below.
          <br />
          2. Add this snippet to your MCP client (e.g. Claude Desktop or Cursor):
        </p>
        <label style={{ display: 'grid', gap: 4, marginBottom: 6, fontSize: 12 }}>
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
            margin: '0 0 6px',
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
        <button type="button" onClick={() => void handleCopySnippet()}>
          {copiedNotice ? 'Copied!' : 'Copy MCP Config'}
        </button>
      </details>
      <div style={{ marginTop: 12 }}>
        <SecurityControls />
      </div>
    </main>
  );
}
