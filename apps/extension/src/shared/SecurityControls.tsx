import { useCallback, useEffect, useState } from 'react';
import type {
  PendingApprovalSummary,
  SitePermissionConfig,
  SitePermissionDecision,
} from '@webbridge/shared';

export function SecurityControls() {
  const [approvals, setApprovals] = useState<PendingApprovalSummary[]>([]);
  const [siteConfig, setSiteConfig] = useState<SitePermissionConfig>({
    defaultPolicy: 'allow_explicit_only',
    rules: [],
  });
  const [patternInput, setPatternInput] = useState('');
  const [decisionInput, setDecisionInput] = useState<SitePermissionDecision>('allow');
  const [siteError, setSiteError] = useState<string | null>(null);

  const loadApprovals = useCallback(() => {
    chrome.runtime.sendMessage(
      { type: 'get_pending_approvals' },
      (reply?: { ok: boolean; approvals?: PendingApprovalSummary[] }) => {
        if (reply?.ok && Array.isArray(reply.approvals)) {
          setApprovals(reply.approvals);
        }
      },
    );
  }, []);

  const loadSitePermissions = useCallback(() => {
    chrome.runtime.sendMessage(
      { type: 'get_site_permissions' },
      (reply?: { ok: boolean; config?: SitePermissionConfig }) => {
        if (reply?.ok && reply.config) {
          setSiteConfig(reply.config);
        }
      },
    );
  }, []);

  useEffect(() => {
    loadApprovals();
    loadSitePermissions();
    const listener = (message: { type?: string; approvals?: PendingApprovalSummary[] }) => {
      if (message?.type === 'approvals_changed' && Array.isArray(message.approvals)) {
        setApprovals(message.approvals);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [loadApprovals, loadSitePermissions]);

  const handleDecideApproval = (id: string, decision: 'approved' | 'rejected') => {
    chrome.runtime.sendMessage({ type: 'decide_pending_approval', id, decision }, () => {
      loadApprovals();
    });
  };

  const handleAddRule = () => {
    setSiteError(null);
    chrome.runtime.sendMessage(
      { type: 'set_site_permission', pattern: patternInput, decision: decisionInput },
      (reply?: { ok: boolean; config?: SitePermissionConfig; error?: string }) => {
        if (!reply?.ok) {
          setSiteError(reply?.error ?? 'Failed to save site rule');
          return;
        }
        if (reply.config) setSiteConfig(reply.config);
        setPatternInput('');
      },
    );
  };

  const handleRemoveRule = (pattern: string) => {
    chrome.runtime.sendMessage(
      { type: 'remove_site_permission', pattern },
      (reply?: { ok: boolean; config?: SitePermissionConfig }) => {
        if (reply?.ok && reply.config) setSiteConfig(reply.config);
      },
    );
  };

  const handleDefaultPolicyChange = (policy: SitePermissionConfig['defaultPolicy']) => {
    chrome.runtime.sendMessage(
      { type: 'set_site_default_policy', defaultPolicy: policy },
      (reply?: { ok: boolean; config?: SitePermissionConfig }) => {
        if (reply?.ok && reply.config) setSiteConfig(reply.config);
      },
    );
  };

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <section
        aria-label="Pending Action Approvals"
        style={{
          border: pendingApprovals.length > 0 ? '1px solid #d97706' : '1px solid #e5e7eb',
          borderRadius: 6,
          padding: 10,
          background: pendingApprovals.length > 0 ? '#fffbeb' : '#fafafa',
        }}
      >
        <h2 style={{ fontSize: 13, margin: '0 0 6px' }}>
          Action Approvals ({pendingApprovals.length} pending)
        </h2>
        {approvals.length === 0 ? (
          <p style={{ margin: 0, fontSize: 12, color: '#6b7280' }}>No pending sensitive actions.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
            {approvals.map((item) => (
              <li
                key={item.id}
                data-testid={`approval-item-${item.id}`}
                style={{ border: '1px solid #fcd34d', borderRadius: 4, padding: 8, background: '#fff' }}
              >
                <div style={{ fontSize: 12, fontWeight: 600 }}>
                  {item.action} on {item.origin}
                </div>
                <div style={{ fontSize: 11, color: '#374151', marginTop: 2 }}>
                  Target: <code>{item.targetDescription}</code> ({item.elementSelector})
                </div>
                <div style={{ fontSize: 11, color: '#92400e', marginTop: 2 }}>
                  Consequences: {item.consequences.join('; ')}
                </div>
                <div style={{ fontSize: 11, color: '#6b7280', marginTop: 2 }}>
                  Tab #{item.tabId} • Status: {item.status}
                </div>
                {item.status === 'pending' && (
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <button
                      type="button"
                      onClick={() => handleDecideApproval(item.id, 'approved')}
                    >
                      Approve Once
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDecideApproval(item.id, 'rejected')}
                    >
                      Reject
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        aria-label="Website Access Permissions"
        style={{ border: '1px solid #e5e7eb', borderRadius: 6, padding: 10 }}
      >
        <h2 style={{ fontSize: 13, margin: '0 0 6px' }}>Website Access Permissions</h2>
        <label style={{ display: 'grid', gap: 4, fontSize: 12, marginBottom: 8 }}>
          <span>Unconfigured Sites Policy</span>
          <select
            aria-label="Unconfigured Sites Policy"
            value={siteConfig.defaultPolicy}
            onChange={(e) =>
              handleDefaultPolicyChange(e.target.value as SitePermissionConfig['defaultPolicy'])
            }
            style={{ padding: '4px 6px' }}
          >
            <option value="allow_explicit_only">Deny unconfigured sites (recommended)</option>
            <option value="prompt_or_block">Allow non-sensitive sites</option>
          </select>
        </label>

        <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
          <input
            type="text"
            aria-label="Site Pattern"
            placeholder="example.com or 127.0.0.1:3000"
            value={patternInput}
            onChange={(e) => setPatternInput(e.target.value)}
            style={{ flex: 1, padding: '4px 6px', fontSize: 12 }}
          />
          <select
            aria-label="Site Decision"
            value={decisionInput}
            onChange={(e) => setDecisionInput(e.target.value as SitePermissionDecision)}
            style={{ padding: '4px 6px', fontSize: 12 }}
          >
            <option value="allow">Allow</option>
            <option value="block">Block</option>
          </select>
          <button type="button" onClick={handleAddRule}>
            Add Rule
          </button>
        </div>

        {siteError && (
          <p role="alert" style={{ margin: '0 0 6px', fontSize: 11, color: '#b91c1c' }}>
            {siteError}
          </p>
        )}

        {siteConfig.rules.length === 0 ? (
          <p style={{ margin: 0, fontSize: 12, color: '#6b7280' }}>No site rules configured.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 4 }}>
            {siteConfig.rules.map((rule) => (
              <li
                key={rule.pattern}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: 12,
                  padding: '4px 6px',
                  background: '#f9fafb',
                  borderRadius: 4,
                }}
              >
                <span>
                  <strong style={{ color: rule.decision === 'allow' ? '#047857' : '#b91c1c' }}>
                    {rule.decision.toUpperCase()}
                  </strong>{' '}
                  <code>{rule.pattern}</code>
                </span>
                <button type="button" onClick={() => handleRemoveRule(rule.pattern)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
