import { useCallback, useEffect, useState } from 'react';
import type {
  BridgeStatus,
  ClientMemoryAction,
  ContextSnapshot,
  ContextSource,
  MemoryEntry,
  StyleExample,
  UserProfile,
} from '@webbridge/shared';
import {
  CONNECTION_STATE_COLORS,
  CONNECTION_STATE_LABELS,
  DEFAULT_BRIDGE_STATUS,
  getConnectionGuidance,
} from '../shared/bridgeStatus';
import { SecurityControls } from '../shared/SecurityControls';

interface MemoryOverview {
  profile: UserProfile | null;
  approvedMemories: MemoryEntry[];
  pendingMemories: MemoryEntry[];
  examples: StyleExample[];
}

function sendMemoryRequest<T>(
  action: ClientMemoryAction,
  payload: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { type: 'bridge_memory_request', action, payload },
      (reply?: { ok: boolean; payload?: T; error?: { message: string } }) => {
        if (!reply?.ok) {
          reject(new Error(reply?.error?.message ?? 'Bridge request failed'));
          return;
        }
        resolve(reply.payload as T);
      },
    );
  });
}

export function App() {
  const [status, setStatus] = useState<BridgeStatus>(DEFAULT_BRIDGE_STATUS);
  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');

  const [taskCategory, setTaskCategory] = useState('cover_letter');
  const [originalContent, setOriginalContent] = useState('');
  const [revisedContent, setRevisedContent] = useState('');

  const [displayNameInput, setDisplayNameInput] = useState('');
  const [backgroundInput, setBackgroundInput] = useState('');
  const [writingStyleInput, setWritingStyleInput] = useState('');
  const [toneInput, setToneInput] = useState('');
  const [formattingInput, setFormattingInput] = useState('');
  const [profileNotice, setProfileNotice] = useState<string | null>(null);

  const [snapshots, setSnapshots] = useState<ContextSnapshot[]>([]);
  const [contextSearch, setContextSearch] = useState('');
  const [contextSourceFilter, setContextSourceFilter] = useState<string>('all');
  const [contextAfterDate, setContextAfterDate] = useState('');
  const [ctxProject, setCtxProject] = useState('');
  const [ctxTitle, setCtxTitle] = useState('');
  const [ctxSummary, setCtxSummary] = useState('');
  const [ctxSource, setCtxSource] = useState<ContextSource>('manual');
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncingConnector, setSyncingConnector] = useState<'claude' | 'chatgpt' | null>(null);
  const [connectorStats, setConnectorStats] = useState<
    Record<string, { lastSyncedAt?: string; totalSynced?: number; hasMore?: boolean; nextOffset?: number }>
  >({});
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);

  const loadVaultData = useCallback(
    async (
      searchQuery = contextSearch,
      sourceFilter = contextSourceFilter,
      afterDate = contextAfterDate,
    ) => {
      const [data, ctxRes] = await Promise.all([
        sendMemoryRequest<MemoryOverview>('memory_overview'),
        sendMemoryRequest<{ snapshots: ContextSnapshot[] }>('context_list', {
          ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
          ...(sourceFilter !== 'all' ? { source: sourceFilter } : {}),
          ...(afterDate ? { after: afterDate } : {}),
        }).catch(() => ({ snapshots: [] })),
      ]);
      setOverview(data);
      setSnapshots(ctxRes.snapshots ?? []);
      setDisplayNameInput(data.profile?.displayName ?? '');
      setBackgroundInput(data.profile?.professionalBackground ?? '');
      setWritingStyleInput(data.profile?.writingStyle ?? '');
      setToneInput(data.profile?.tone ?? '');
      setFormattingInput(data.profile?.formattingPreferences ?? '');
      setError(null);
      chrome.runtime.sendMessage(
        { type: 'get_connector_sync_status' },
        (reply?: {
          ok: boolean;
          status?: Record<string, { lastSyncedAt?: string; totalSynced?: number }>;
          autoSyncEnabled?: boolean;
        }) => {
          if (reply?.ok && reply.status) setConnectorStats(reply.status);
          if (typeof reply?.autoSyncEnabled === 'boolean') setAutoSyncEnabled(reply.autoSyncEnabled);
        },
      );
    },
    [contextSearch, contextSourceFilter, contextAfterDate],
  );

  const loadAll = useCallback(async () => {
    chrome.runtime.sendMessage({ type: 'get_bridge_status' }, async (reply?: BridgeStatus) => {
      if (reply) setStatus(reply);
      if (!reply?.authenticated) {
        // Also allow local IndexedDB Style Memory when running in Extension-Direct mode
        chrome.runtime.sendMessage(
          { type: 'remote_gateway_status' },
          async (remote?: { state?: string }) => {
            if (remote?.state === 'connected' || remote?.state === 'connecting' || remote?.state === 'reconnecting') {
              try {
                await loadVaultData();
              } catch {
                setOverview(null);
                setSnapshots([]);
              }
            } else {
              setOverview(null);
              setSnapshots([]);
            }
          },
        );
        return;
      }
      try {
        await loadVaultData();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load memory');
      }
    });
  }, [loadVaultData]);

  useEffect(() => {
    void loadAll();
    const listener = (message: { type?: string; status?: BridgeStatus }) => {
      if (message?.type === 'bridge_status_changed' && message.status) {
        setStatus(message.status);
        if (message.status.authenticated) {
          void loadAll();
        } else {
          setOverview(null);
        }
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [loadAll]);

  const handleUpdateStatus = async (id: string, approvalStatus: 'approved' | 'rejected') => {
    try {
      await sendMemoryRequest('memory_update', { id, approvalStatus });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    }
  };

  const handleSaveEdit = async (id: string) => {
    if (!editingText.trim()) return;
    try {
      await sendMemoryRequest('memory_update', { id, content: editingText.trim() });
      setEditingId(null);
      setEditingText('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Edit failed');
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await sendMemoryRequest('memory_delete', { id });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleUpdateExampleStatus = async (
    id: string,
    approvalStatus: 'approved' | 'rejected',
  ) => {
    try {
      await sendMemoryRequest('example_update', { id, approvalStatus });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update example');
    }
  };

  const handleDeleteExample = async (id: string) => {
    try {
      await sendMemoryRequest('example_delete', { id });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete example');
    }
  };

  const handleSaveProfile = async () => {
    setProfileNotice(null);
    try {
      await sendMemoryRequest('profile_upsert', {
        displayName: displayNameInput.trim() || null,
        professionalBackground: backgroundInput.trim() || null,
        writingStyle: writingStyleInput.trim() || null,
        tone: toneInput.trim() || null,
        formattingPreferences: formattingInput.trim() || null,
      });
      setProfileNotice('Profile saved.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile');
    }
  };

  const handleDeleteProfile = async () => {
    setProfileNotice(null);
    try {
      await sendMemoryRequest('profile_delete', {});
      setProfileNotice('Profile deleted.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete profile');
    }
  };

  const handleSaveExample = async () => {
    if (!originalContent.trim() || !revisedContent.trim()) return;
    try {
      await sendMemoryRequest('memory_save_feedback', {
        taskCategory,
        originalContent,
        revisedContent,
      });
      setOriginalContent('');
      setRevisedContent('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save example');
    }
  };

  const handleSaveContextSnapshot = async () => {
    if (!ctxTitle.trim() || !ctxSummary.trim()) return;
    try {
      await sendMemoryRequest('context_save', {
        source: ctxSource,
        ...(ctxProject.trim() ? { project: ctxProject.trim() } : {}),
        title: ctxTitle.trim(),
        summary: ctxSummary.trim(),
      });
      setCtxTitle('');
      setCtxSummary('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save context snapshot');
    }
  };

  const handleDeleteContextSnapshot = async (id: string) => {
    try {
      await sendMemoryRequest('context_delete', { id });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete context snapshot');
    }
  };

  const handleSyncConnector = (connectorId: 'claude' | 'chatgpt', offset = 0) => {
    setSyncingConnector(connectorId);
    setSyncNotice(
      offset > 0
        ? `Loading next 30 ${connectorId === 'claude' ? 'Claude' : 'ChatGPT'} chats...`
        : `Syncing latest 30 ${connectorId === 'claude' ? 'Claude' : 'ChatGPT'} chats locally...`,
    );
    let settled = false;
    const safetyTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      setSyncingConnector(null);
      setSyncNotice('Sync timed out. Make sure a signed-in tab is open and try again.');
    }, 30_000);

    chrome.runtime.sendMessage(
      { type: 'sync_context_connector', connectorId, offset },
      (reply?: {
        ok: boolean;
        total?: number;
        imported?: number;
        updated?: number;
        hasMore?: boolean;
        error?: string;
      }) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(safetyTimer);
        setSyncingConnector(null);
        const lastErr = chrome.runtime.lastError?.message;
        if (lastErr) {
          setSyncNotice(lastErr);
          return;
        }
        if (reply?.ok) {
          setSyncNotice(
            `Synced ${reply.total ?? 0} chats (${reply.imported ?? 0} new, ${reply.updated ?? 0} updated).${
              reply.hasMore ? ' Click Sync again or load older chats anytime.' : ''
            }`,
          );
          void loadAll();
        } else {
          setSyncNotice(reply?.error ?? 'Sync failed');
        }
      },
    );
  };

  const handleImportExportFile = async (file: File | undefined) => {
    if (!file) return;
    setSyncNotice(`Importing ${file.name} locally...`);
    try {
      const rawText = await file.text();
      chrome.runtime.sendMessage(
        { type: 'import_context_export', rawText },
        (reply?: { ok: boolean; source?: string; total?: number; imported?: number; updated?: number; error?: string }) => {
          if (reply?.ok) {
            setSyncNotice(
              `Imported ${reply.total ?? 0} ${reply.source ?? ''} chats (${reply.imported ?? 0} new, ${reply.updated ?? 0} updated).`,
            );
            void loadAll();
          } else {
            setSyncNotice(reply?.error ?? 'Import failed');
          }
        },
      );
    } catch (err) {
      setSyncNotice(err instanceof Error ? err.message : 'Could not read export file');
    }
  };

  const renderMemoryRow = (mem: MemoryEntry, isPending: boolean) => (
    <li
      key={mem.id}
      style={{ border: '1px solid #ddd', borderRadius: 6, padding: 8, marginBottom: 8 }}
    >
      <div style={{ fontSize: 11, color: '#666', marginBottom: 4 }}>
        {mem.category} · {mem.approvalStatus} · {mem.provenance}
      </div>
      {editingId === mem.id ? (
        <div style={{ display: 'grid', gap: 6 }}>
          <textarea
            rows={2}
            value={editingText}
            onChange={(e) => setEditingText(e.target.value)}
            style={{ width: '100%' }}
          />
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" onClick={() => void handleSaveEdit(mem.id)}>
              Save
            </button>
            <button type="button" onClick={() => setEditingId(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <p style={{ margin: '0 0 8px', fontSize: 13 }}>{mem.content}</p>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {isPending && (
              <>
                <button type="button" onClick={() => void handleUpdateStatus(mem.id, 'approved')}>
                  Approve
                </button>
                <button type="button" onClick={() => void handleUpdateStatus(mem.id, 'rejected')}>
                  Reject
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setEditingId(mem.id);
                setEditingText(mem.content);
              }}
            >
              Edit
            </button>
            <button type="button" onClick={() => void handleDelete(mem.id)}>
              Delete
            </button>
          </div>
        </>
      )}
    </li>
  );

  return (
    <main
      style={{
        padding: 16,
        background: '#FAF6F0',
        minHeight: '100vh',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
        fontSize: 13,
        color: '#1B2A4A',
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ fontSize: 17, margin: 0, color: '#1B2A4A' }}>Tether Context Vault</h1>
        <button
          type="button"
          onClick={() => void loadAll()}
          style={{
            padding: '5px 10px',
            borderRadius: 6,
            border: '1px solid #DDD1C2',
            background: '#F4EDE3',
            color: '#5C4738',
            fontWeight: 600,
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          Refresh
        </button>
      </header>

      <section
        style={{
          marginTop: 12,
          padding: 12,
          background: '#FFFDF9',
          border: '1px solid #E6DDD0',
          borderRadius: 10,
        }}
      >
        <div>
          <strong>Browser Extension:</strong> Ready
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
          <div>
            <strong>MCP Bridge:</strong>{' '}
            <span style={{ color: CONNECTION_STATE_COLORS[status.state], fontWeight: 600 }}>
              {CONNECTION_STATE_LABELS[status.state]}
            </span>{' '}
            <span style={{ fontSize: 11, color: '#6E5A4F' }}>(port {status.port})</span>
          </div>
          <button
            type="button"
            onClick={() => chrome.runtime.sendMessage({ type: 'reconnect_bridge' })}
            style={{
              fontSize: 11,
              padding: '4px 8px',
              borderRadius: 6,
              border: '1px solid #DDD1C2',
              background: '#F4EDE3',
              color: '#5C4738',
              cursor: 'pointer',
            }}
          >
            Reconnect
          </button>
        </div>
        <p style={{ margin: '6px 0 0', fontSize: 12, color: '#6E5A4F' }}>
          {getConnectionGuidance(status)}
        </p>
        <p style={{ margin: '4px 0 0', fontSize: 11, color: '#7A6355' }}>
          Local-first privacy: Context Snapshots and Style Memories stay on your machine and are never stored on the Gateway.
        </p>
      </section>

      {error && (
        <p style={{ color: '#b00', marginTop: 10 }} role="alert">
          {error}
        </p>
      )}

      <div style={{ marginTop: 12 }}>
        <SecurityControls />
      </div>

      {overview && (
        <>
          <section style={{ marginTop: 14 }}>
            <h2 style={{ fontSize: 14, margin: '0 0 6px' }}>Overview</h2>
            <div style={{ fontSize: 12, color: '#444' }}>
              Approved: <strong>{overview.approvedMemories.length}</strong> · Pending:{' '}
              <strong>{overview.pendingMemories.length}</strong> · Context Snapshots:{' '}
              <strong>{snapshots.length}</strong> · Examples:{' '}
              <strong>{overview.examples.length}</strong>
            </div>
          </section>

          <section
            style={{
              marginTop: 14,
              border: '1px solid #E6DDD0',
              background: '#FFFDF9',
              borderRadius: 10,
              padding: 12,
            }}
          >
            <h2 style={{ fontSize: 14, margin: '0 0 4px', color: '#1B2A4A' }}>
              Context Vault (Cross-Tool Memory)
            </h2>
            <p style={{ fontSize: 11, color: '#6E5A4F', margin: '0 0 8px' }}>
              All chats and decisions are stored 100% locally on your machine and searchable by date across Claude, ChatGPT, Claude Code, and Cursor.
            </p>

            <div
              style={{
                padding: 8,
                borderRadius: 8,
                background: '#FAF6F0',
                border: '1px solid #E6DDD0',
                marginBottom: 10,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: '#1B2A4A' }}>
                  Connected Sources (Local Sync)
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#5C4A3E', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={autoSyncEnabled}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoSyncEnabled(next);
                      chrome.runtime.sendMessage({ type: 'set_auto_sync', enabled: next });
                    }}
                  />
                  Auto-sync
                </label>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                <button
                  type="button"
                  disabled={syncingConnector !== null}
                  onClick={() => handleSyncConnector('claude')}
                  style={{
                    flex: 1,
                    padding: '5px 8px',
                    borderRadius: 6,
                    border: '1px solid #DDD1C2',
                    background: '#F4EDE3',
                    color: '#5C4738',
                    fontWeight: 600,
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                >
                  {syncingConnector === 'claude'
                    ? 'Syncing Claude...'
                    : `Sync Claude${connectorStats.claude?.totalSynced ? ` (${connectorStats.claude.totalSynced})` : ''}`}
                </button>
                <button
                  type="button"
                  disabled={syncingConnector !== null}
                  onClick={() => handleSyncConnector('chatgpt')}
                  style={{
                    flex: 1,
                    padding: '5px 8px',
                    borderRadius: 6,
                    border: '1px solid #DDD1C2',
                    background: '#F4EDE3',
                    color: '#5C4738',
                    fontWeight: 600,
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                >
                  {syncingConnector === 'chatgpt'
                    ? 'Syncing ChatGPT...'
                    : `Sync ChatGPT${connectorStats.chatgpt?.totalSynced ? ` (${connectorStats.chatgpt.totalSynced})` : ''}`}
                </button>
              </div>
              {(connectorStats.claude?.hasMore || connectorStats.chatgpt?.hasMore) && (
                <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                  {connectorStats.claude?.hasMore && (
                    <button
                      type="button"
                      disabled={syncingConnector !== null}
                      onClick={() => handleSyncConnector('claude', connectorStats.claude?.nextOffset ?? 30)}
                      style={{
                        flex: 1,
                        padding: '4px 6px',
                        borderRadius: 6,
                        border: '1px solid #E6DDD0',
                        background: '#FFFDF9',
                        color: '#6E5A4F',
                        fontSize: 10,
                        cursor: 'pointer',
                      }}
                    >
                      Load 30 older Claude
                    </button>
                  )}
                  {connectorStats.chatgpt?.hasMore && (
                    <button
                      type="button"
                      disabled={syncingConnector !== null}
                      onClick={() => handleSyncConnector('chatgpt', connectorStats.chatgpt?.nextOffset ?? 30)}
                      style={{
                        flex: 1,
                        padding: '4px 6px',
                        borderRadius: 6,
                        border: '1px solid #E6DDD0',
                        background: '#FFFDF9',
                        color: '#6E5A4F',
                        fontSize: 10,
                        cursor: 'pointer',
                      }}
                    >
                      Load 30 older ChatGPT
                    </button>
                  )}
                </div>
              )}
              <label
                style={{
                  display: 'inline-block',
                  fontSize: 11,
                  color: '#1E3A5F',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textDecoration: 'underline',
                }}
              >
                Import conversations.json export
                <input
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleImportExportFile(e.target.files?.[0])}
                />
              </label>
              {syncNotice && (
                <div style={{ fontSize: 11, color: '#5C4738', marginTop: 4 }}>{syncNotice}</div>
              )}
            </div>

            <div style={{ display: 'grid', gap: 6, marginBottom: 8 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="search"
                  value={contextSearch}
                  onChange={(e) => setContextSearch(e.target.value)}
                  placeholder="Search context by project or keyword..."
                  style={{
                    flex: 1,
                    padding: '5px 7px',
                    borderRadius: 6,
                    border: '1px solid #DDD1C2',
                    background: '#FAF6F0',
                    color: '#1B2A4A',
                  }}
                />
                <button
                  type="button"
                  onClick={() => void loadVaultData(contextSearch, contextSourceFilter, contextAfterDate)}
                  style={{
                    padding: '5px 10px',
                    borderRadius: 6,
                    border: 'none',
                    background: '#1E3A5F',
                    color: '#FAF6F0',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Search
                </button>
              </div>
              <div style={{ display: 'flex', gap: 6, fontSize: 11 }}>
                <select
                  aria-label="Filter by source"
                  value={contextSourceFilter}
                  onChange={(e) => setContextSourceFilter(e.target.value)}
                  style={{
                    padding: '4px 6px',
                    borderRadius: 6,
                    border: '1px solid #DDD1C2',
                    background: '#FAF6F0',
                    color: '#1B2A4A',
                  }}
                >
                  <option value="all">All sources</option>
                  <option value="claude">Claude</option>
                  <option value="chatgpt">ChatGPT</option>
                  <option value="cursor">Cursor</option>
                  <option value="claude_code">Claude Code</option>
                  <option value="browser">Browser</option>
                  <option value="manual">Manual</option>
                </select>
                <input
                  type="date"
                  aria-label="From date"
                  value={contextAfterDate}
                  onChange={(e) => setContextAfterDate(e.target.value)}
                  style={{
                    flex: 1,
                    padding: '4px 6px',
                    borderRadius: 6,
                    border: '1px solid #DDD1C2',
                    background: '#FAF6F0',
                    color: '#1B2A4A',
                  }}
                />
              </div>
            </div>
            {snapshots.length === 0 ? (
              <p style={{ color: '#6E5A4F', fontSize: 12, margin: '0 0 8px' }}>
                No context snapshots yet. Sync Claude/ChatGPT above, import an export file, or save one below.
              </p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 8px' }}>
                {snapshots.map((snap) => (
                  <li
                    key={snap.id}
                    style={{ background: '#FAF6F0', border: '1px solid #E6DDD0', borderRadius: 8, padding: 8, marginBottom: 6 }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: '#6E5A4F' }}>
                      <span>
                        <strong>{snap.source}</strong>
                        {snap.project ? ` · ${snap.project}` : ''}
                        {' · '}
                        {new Date(snap.occurredAt || snap.createdAt).toLocaleDateString()}
                        {snap.messageCount ? ` · ${snap.messageCount} msgs` : ''}
                      </span>
                      <button type="button" onClick={() => void handleDeleteContextSnapshot(snap.id)}>
                        Delete
                      </button>
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 12, marginTop: 2, color: '#1B2A4A' }}>
                      {snap.title}
                    </div>
                    <div style={{ fontSize: 12, color: '#5C4A3E', marginTop: 2 }}>{snap.summary}</div>
                  </li>
                ))}
              </ul>
            )}
            <details>
              <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                + Save Context Snapshot
              </summary>
              <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    value={ctxSource}
                    onChange={(e) => setCtxSource(e.target.value as ContextSource)}
                    style={{ padding: '4px 6px' }}
                  >
                    <option value="manual">manual</option>
                    <option value="claude">claude</option>
                    <option value="chatgpt">chatgpt</option>
                    <option value="cursor">cursor</option>
                    <option value="claude_code">claude_code</option>
                    <option value="browser">browser</option>
                  </select>
                  <input
                    type="text"
                    value={ctxProject}
                    onChange={(e) => setCtxProject(e.target.value)}
                    placeholder="Project (optional)"
                    style={{ flex: 1, padding: '4px 6px' }}
                  />
                </div>
                <input
                  type="text"
                  value={ctxTitle}
                  onChange={(e) => setCtxTitle(e.target.value)}
                  placeholder="Title (e.g. Auth architecture decision)"
                  style={{ padding: '4px 6px' }}
                />
                <textarea
                  rows={2}
                  value={ctxSummary}
                  onChange={(e) => setCtxSummary(e.target.value)}
                  placeholder="Compact summary of key decisions or takeaways..."
                  style={{ padding: '4px 6px' }}
                />
                <button type="button" onClick={() => void handleSaveContextSnapshot()}>
                  Save Context
                </button>
              </div>
            </details>
          </section>

          <section style={{ marginTop: 14, border: '1px solid #e5e7eb', borderRadius: 6, padding: 10 }}>
            <h2 style={{ fontSize: 14, margin: '0 0 6px' }}>Local Profile (Optional)</h2>
            <p style={{ fontSize: 11, color: '#6b7280', margin: '0 0 8px' }}>
              All fields are optional. Browser automation works without filling this out.
            </p>
            <div style={{ display: 'grid', gap: 6 }}>
              <input
                type="text"
                aria-label="Profile Display Name"
                value={displayNameInput}
                onChange={(e) => setDisplayNameInput(e.target.value)}
                placeholder="Display name (optional)"
              />
              <textarea
                rows={2}
                aria-label="Profile Professional Background"
                value={backgroundInput}
                onChange={(e) => setBackgroundInput(e.target.value)}
                placeholder="Professional background (optional)"
              />
              <input
                type="text"
                aria-label="Profile Writing Style"
                value={writingStyleInput}
                onChange={(e) => setWritingStyleInput(e.target.value)}
                placeholder="Writing style (e.g. direct, concise)"
              />
              <input
                type="text"
                aria-label="Profile Tone"
                value={toneInput}
                onChange={(e) => setToneInput(e.target.value)}
                placeholder="Tone (e.g. professional, warm)"
              />
              <input
                type="text"
                aria-label="Profile Formatting Preferences"
                value={formattingInput}
                onChange={(e) => setFormattingInput(e.target.value)}
                placeholder="Formatting preferences (e.g. bullet points)"
              />
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" onClick={() => void handleSaveProfile()}>
                  Save Profile
                </button>
                {overview.profile && (
                  <button type="button" onClick={() => void handleDeleteProfile()}>
                    Delete Profile
                  </button>
                )}
              </div>
              {profileNotice && (
                <div style={{ fontSize: 11, color: '#047857' }}>{profileNotice}</div>
              )}
            </div>
          </section>

          <section style={{ marginTop: 14 }}>
            <h2 style={{ fontSize: 14, margin: '0 0 6px' }}>Pending Preferences</h2>
            {overview.pendingMemories.length === 0 ? (
              <p style={{ color: '#666', margin: 0 }}>No pending preferences.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {overview.pendingMemories.map((m) => renderMemoryRow(m, true))}
              </ul>
            )}
          </section>

          <section style={{ marginTop: 14 }}>
            <h2 style={{ fontSize: 14, margin: '0 0 6px' }}>Approved Preferences</h2>
            {overview.approvedMemories.length === 0 ? (
              <p style={{ color: '#666', margin: 0 }}>No approved preferences yet.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {overview.approvedMemories.map((m) => renderMemoryRow(m, false))}
              </ul>
            )}
          </section>

          <section style={{ marginTop: 14 }}>
            <h2 style={{ fontSize: 14, margin: '0 0 6px' }}>Save Writing Example</h2>
            <div style={{ display: 'grid', gap: 6 }}>
              <input
                type="text"
                value={taskCategory}
                onChange={(e) => setTaskCategory(e.target.value)}
                placeholder="Task category (e.g. cover_letter)"
              />
              <textarea
                rows={2}
                value={originalContent}
                onChange={(e) => setOriginalContent(e.target.value)}
                placeholder="Original AI draft"
              />
              <textarea
                rows={2}
                value={revisedContent}
                onChange={(e) => setRevisedContent(e.target.value)}
                placeholder="Your revised version"
              />
              <button type="button" onClick={() => void handleSaveExample()}>
                Save Example
              </button>
            </div>
          </section>

          <section style={{ marginTop: 14 }}>
            <h2 style={{ fontSize: 14, margin: '0 0 6px' }}>Saved Examples</h2>
            {overview.examples.length === 0 ? (
              <p style={{ color: '#666', margin: 0 }}>No saved examples yet.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {overview.examples.map((ex) => (
                  <li
                    key={ex.id}
                    style={{ border: '1px solid #eee', borderRadius: 6, padding: 8, marginBottom: 6 }}
                  >
                    <div style={{ fontSize: 11, color: '#666' }}>
                      {ex.taskCategory} · {ex.approvalStatus}
                    </div>
                    <div style={{ fontSize: 12, marginTop: 4 }}>
                      <strong>Revised:</strong> {ex.revisedContent}
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                      {ex.approvalStatus !== 'approved' && (
                        <button
                          type="button"
                          onClick={() => void handleUpdateExampleStatus(ex.id, 'approved')}
                        >
                          Approve Example
                        </button>
                      )}
                      {ex.approvalStatus !== 'rejected' && (
                        <button
                          type="button"
                          onClick={() => void handleUpdateExampleStatus(ex.id, 'rejected')}
                        >
                          Reject Example
                        </button>
                      )}
                      <button type="button" onClick={() => void handleDeleteExample(ex.id)}>
                        Delete Example
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}
