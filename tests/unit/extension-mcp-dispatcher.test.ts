import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildChallengeSigningTranscript, type TunnelMcpFrameMessage, WebBridgeError } from '@webbridge/shared';
import { bytesToBase64Url } from '../../apps/extension/src/background/deviceIdentity.js';
import { autoParseConversationExport } from '../../apps/extension/src/background/connectors/registry.js';
import type { IndexedDbMemoryRepository } from '../../apps/extension/src/background/indexedDbMemory.js';
import { ExtensionMcpDispatcher } from '../../apps/extension/src/background/mcpDispatcher.js';

describe('Extension-Direct Gateway compatibility', () => {
  it('signs challenge transcripts with WebCrypto Ed25519 in a format verified by Node.js Gateway crypto', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      false,
      ['sign', 'verify'],
    )) as CryptoKeyPair;

    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    const b64 = Buffer.from(new Uint8Array(spki)).toString('base64');
    const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${(b64.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PUBLIC KEY-----`;

    const transcript = buildChallengeSigningTranscript({
      challengeId: randomUUID(),
      nonce: 'a'.repeat(32),
      deviceId: 'ext-test-1',
      userId: 'user-1',
      gatewayOrigin: 'https://mcp.webbridge.test',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 5000).toISOString(),
    });

    const sigBytes = await crypto.subtle.sign(
      { name: 'Ed25519' },
      keyPair.privateKey,
      new TextEncoder().encode(transcript),
    );
    const signature = bytesToBase64Url(new Uint8Array(sigBytes));

    const nodePub = createPublicKey(publicKeyPem);
    const ok = verify(
      null,
      Buffer.from(transcript, 'utf8'),
      nodePub,
      Buffer.from(signature, 'base64url'),
    );
    expect(ok).toBe(true);
  });

  it('dispatches initialize, tools/list, browser tools, screenshot image, memory tools, and errors over tunnel frames', async () => {
    const invokeBrowser = vi.fn(async (action: string) => {
      if (action === 'browser_get_tabs') {
        return { tabs: [{ id: 1, title: 'Example', url: 'https://example.com', active: true }] };
      }
      if (action === 'browser_screenshot') {
        return {
          tabId: 1,
          url: 'https://example.com',
          title: 'Example',
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        };
      }
      throw new WebBridgeError('TAB_NOT_FOUND', 'Target browser tab not found');
    });

    const mockMemoryRepo = {
      savePreference: vi.fn(async (input: { category: string; content: string }) => ({
        id: 'mem-1',
        ownerId: 'local-owner',
        ...input,
        approvalStatus: 'approved',
      })),
      getRelevantContext: vi.fn(async () => [{ id: 'mem-1', content: 'Concise prose.' }]),
    } as unknown as IndexedDbMemoryRepository;

    const dispatcher = new ExtensionMcpDispatcher(invokeBrowser, mockMemoryRepo);
    const sessionId = randomUUID();
    const deviceId = 'ext-dev-1';
    const sent: TunnelMcpFrameMessage[] = [];
    const sendFrame = (frame: TunnelMcpFrameMessage) => sent.push(frame);

    dispatcher.handleTunnelMessage(
      {
        type: 'session_open',
        sessionId,
        userId: 'user-1',
        deviceId,
        timestamp: new Date().toISOString(),
      },
      deviceId,
      sendFrame,
    );

    const callRpc = async (method: string, params: Record<string, unknown> = {}, id: number) => {
      const before = sent.length;
      dispatcher.handleTunnelMessage(
        {
          type: 'mcp_frame',
          sessionId,
          correlationId: randomUUID(),
          deviceId,
          payload: { jsonrpc: '2.0', id, method, params },
          timestamp: new Date().toISOString(),
        },
        deviceId,
        sendFrame,
      );
      await new Promise((r) => setTimeout(r, 10));
      return sent[before]!.payload as { result?: Record<string, unknown>; error?: Record<string, unknown> };
    };

    const init = await callRpc('initialize', {}, 1);
    expect((init.result?.serverInfo as { name: string }).name).toBe('webbridge-extension');

    const list = await callRpc('tools/list', {}, 2);
    const tools = list.result?.tools as Array<{ name: string }>;
    expect(tools).toHaveLength(21);
    expect(tools.map((t) => t.name)).toContain('browser_get_tabs');
    expect(tools.map((t) => t.name)).toContain('save_preference');
    expect(tools.map((t) => t.name)).toContain('save_context_snapshot');
    expect(tools.map((t) => t.name)).toContain('search_context');

    const tabs = await callRpc('tools/call', { name: 'browser_get_tabs', arguments: { scope: 'active' } }, 3);
    expect(tabs.result?.isError).toBeUndefined();

    const shot = await callRpc('tools/call', { name: 'browser_screenshot', arguments: {} }, 4);
    const content = shot.result?.content as Array<{ type: string; data?: string; mimeType?: string }>;
    expect(content[0]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });

    const saved = await callRpc(
      'tools/call',
      {
        name: 'save_preference',
        arguments: { category: 'writing_preference', content: 'Concise prose.' },
      },
      5,
    );
    expect(saved.result?.isError).toBeUndefined();

    const errCall = await callRpc('tools/call', { name: 'browser_get_page', arguments: { tabId: 999 } }, 6);
    expect(errCall.result?.isError).toBe(true);
    const errText = ((errCall.result?.content as Array<{ text: string }>)[0]!).text;
    expect(JSON.parse(errText)).toMatchObject({ code: 'TAB_NOT_FOUND' });
  });

  it('auto-parses ChatGPT and Claude conversation exports with original dates and compact summaries', () => {
    const chatgptExport = [
      {
        id: 'cgpt-123',
        title: 'OAuth PKCE Debug',
        create_time: 1750000000,
        mapping: {
          n1: {
            message: {
              author: { role: 'user' },
              create_time: 1750000001,
              content: { parts: ['Why is my OAuth PKCE verifier failing on Render?'] },
            },
          },
          n2: {
            message: {
              author: { role: 'assistant' },
              create_time: 1750000010,
              content: { parts: ['Check WEBBRIDGE_GATEWAY_PUBLIC_URL and base64url encoding.'] },
            },
          },
        },
      },
    ];

    const parsedGpt = autoParseConversationExport(chatgptExport);
    expect(parsedGpt.source).toBe('chatgpt');
    expect(parsedGpt.items).toHaveLength(1);
    expect(parsedGpt.items[0]).toMatchObject({
      source: 'chatgpt',
      externalId: 'cgpt-123',
      title: 'OAuth PKCE Debug',
      messageCount: 2,
      occurredAt: new Date(1750000000 * 1000).toISOString(),
    });
    expect(parsedGpt.items[0]!.summary).toContain('OAuth PKCE verifier');

    const claudeExport = [
      {
        uuid: 'cld-456',
        name: 'SQLite Migration Plan',
        created_at: '2026-06-15T10:30:00.000Z',
        chat_messages: [
          { sender: 'human', text: 'How should we store context snapshots locally in SQLite?' },
          { sender: 'assistant', text: 'Use Drizzle migrations with an externalId dedupe index.' },
        ],
      },
    ];

    const parsedClaude = autoParseConversationExport(claudeExport);
    expect(parsedClaude.source).toBe('claude');
    expect(parsedClaude.items).toHaveLength(1);
    expect(parsedClaude.items[0]).toMatchObject({
      source: 'claude',
      externalId: 'cld-456',
      title: 'SQLite Migration Plan',
      messageCount: 2,
      occurredAt: '2026-06-15T10:30:00.000Z',
    });
    expect(parsedClaude.items[0]!.tags).toContain('sqlite');
  });
});
