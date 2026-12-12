import { useEffect, useState } from 'react';

interface BridgeStatus {
  connected: boolean;
  authenticated: boolean;
  missingToken: boolean;
  port: number;
}

export function App() {
  const [status, setStatus] = useState<BridgeStatus>({
    connected: false,
    authenticated: false,
    missingToken: true,
    port: 37412,
  });
  const [portInput, setPortInput] = useState('37412');
  const [tokenInput, setTokenInput] = useState('');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const refreshStatus = () => {
    chrome.runtime.sendMessage({ type: 'get_bridge_status' }, (reply?: BridgeStatus) => {
      if (reply) {
        setStatus(reply);
        setPortInput(String(reply.port));
      }
    });
  };

  useEffect(() => {
    refreshStatus();
  }, []);

  const handleSaveSettings = () => {
    const port = Number(portInput) || 37412;
    chrome.runtime.sendMessage(
      { type: 'save_bridge_settings', port, token: tokenInput },
      () => {
        setSavedNotice('Settings saved. Reconnecting...');
        setTimeout(refreshStatus, 400);
      },
    );
  };

  const handleReconnect = () => {
    chrome.runtime.sendMessage({ type: 'reconnect_bridge' }, () => {
      setTimeout(refreshStatus, 400);
    });
  };

  return (
    <main style={{ width: 300, padding: 16, fontFamily: 'system-ui, sans-serif', fontSize: 13 }}>
      <h1 style={{ fontSize: 16, margin: '0 0 8px' }}>WebBridge</h1>
      <p style={{ margin: '0 0 12px', color: '#333' }}>
        Bridge:{' '}
        <strong>
          {status.missingToken
            ? 'Token Required'
            : status.authenticated
              ? 'Connected (Authenticated)'
              : status.connected
                ? 'Connected (Pending Auth)'
                : 'Disconnected'}
        </strong>
      </p>

      <div style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
        <label style={{ display: 'grid', gap: 4 }}>
          <span>Port</span>
          <input
            type="number"
            value={portInput}
            onChange={(e) => setPortInput(e.target.value)}
            style={{ padding: '4px 6px' }}
          />
        </label>
        <label style={{ display: 'grid', gap: 4 }}>
          <span>Bridge Token (~/.webbridge/bridge-token)</span>
          <input
            type="password"
            placeholder={status.missingToken ? 'Paste bridge token' : '••••••••'}
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            style={{ padding: '4px 6px' }}
          />
        </label>
      </div>

      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" onClick={handleSaveSettings}>
          Save & Connect
        </button>
        <button type="button" onClick={handleReconnect}>
          Reconnect
        </button>
      </div>

      {savedNotice && <p style={{ margin: '8px 0 0', color: '#0a6' }}>{savedNotice}</p>}
    </main>
  );
}
