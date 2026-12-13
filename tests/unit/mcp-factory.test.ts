import { describe, expect, it, vi } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { BrowserController } from '@webbridge/browser-core';
import type { MemoryRepository } from '@webbridge/memory-core';
import { WebBridgeError } from '@webbridge/shared';
import { createWebBridgeMcpServer } from '../../apps/mcp-server/src/services/server.js';

describe('createWebBridgeMcpServer factory', () => {
  it('registers all 13 tools and delegates to injected dependencies', async () => {
    const samplePngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const browserController: BrowserController = {
      getTabs: vi.fn(async () => ({
        tabs: [{ id: 1, windowId: 1, title: 'T', url: 'https://example.com', active: true, index: 0 }],
      })),
      newTab: vi.fn(),
      newWindow: vi.fn(),
      navigate: vi.fn(),
      getPage: vi.fn(),
      click: vi.fn(),
      type: vi.fn(),
      screenshot: vi.fn(async (input: { format?: 'png' | 'jpeg' }) => {
        if (input.format === 'png') {
          return {
            tabId: 1,
            mimeType: 'image/png' as const,
            dataBase64: samplePngBase64,
            capturedAt: new Date().toISOString(),
          };
        }
        return {
          tabId: 1,
          mimeType: 'image/jpeg' as const,
          dataBase64: '/9j/4AAQSkZJRgABAQAAAQABAAD/',
          capturedAt: new Date().toISOString(),
        };
      }),
    } as unknown as BrowserController;

    const memoryRepository: MemoryRepository = {
      getUserProfile: vi.fn(async () => null),
      upsertUserProfile: vi.fn(),
      createMemory: vi.fn(),
      getMemoryById: vi.fn(),
      getRelevantContext: vi.fn(async () => []),
      getStyleExamples: vi.fn(async () => []),
      saveUserFeedback: vi.fn(),
      updateMemory: vi.fn(),
      deleteMemory: vi.fn(),
      listMemoryEvents: vi.fn(),
      getMemoryOverview: vi.fn(),
    } as unknown as MemoryRepository;

    const mcpServer = createWebBridgeMcpServer({ browserController, memoryRepository });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'factory-test-client', version: '0.1.0' });
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(18);

    const tabsRes = await client.callTool({ name: 'browser_get_tabs', arguments: {} });
    expect(tabsRes.isError).toBeFalsy();
    expect(browserController.getTabs).toHaveBeenCalledTimes(1);

    const profileRes = await client.callTool({ name: 'get_user_profile', arguments: {} });
    expect(profileRes.isError).toBeFalsy();
    expect(memoryRepository.getUserProfile).toHaveBeenCalledTimes(1);

    // Native MCP ImageContent for JPEG and PNG screenshots
    const jpegRes = await client.callTool({
      name: 'browser_screenshot',
      arguments: { format: 'jpeg' },
    });
    expect(jpegRes.isError).toBeFalsy();
    const jpegImg = jpegRes.content.find((b) => b.type === 'image') as
      | { type: 'image'; data: string; mimeType: string }
      | undefined;
    expect(jpegImg).toBeDefined();
    expect(jpegImg?.mimeType).toBe('image/jpeg');
    expect(jpegImg?.data).toBe('/9j/4AAQSkZJRgABAQAAAQABAAD/');

    const pngRes = await client.callTool({
      name: 'browser_screenshot',
      arguments: { format: 'png' },
    });
    expect(pngRes.isError).toBeFalsy();
    const pngImg = pngRes.content.find((b) => b.type === 'image') as
      | { type: 'image'; data: string; mimeType: string }
      | undefined;
    expect(pngImg).toBeDefined();
    expect(pngImg?.mimeType).toBe('image/png');
    expect(Buffer.from(pngImg!.data, 'base64').toString('base64')).toBe(samplePngBase64);

    // Structured error handling preserved on screenshot failure
    vi.mocked(browserController.screenshot).mockRejectedValueOnce(
      new WebBridgeError('TAB_NOT_FOUND', 'Target tab missing'),
    );
    const errRes = await client.callTool({ name: 'browser_screenshot', arguments: { tabId: 999 } });
    expect(errRes.isError).toBe(true);
    expect(JSON.parse((errRes.content[0] as { text: string }).text).code).toBe('TAB_NOT_FOUND');

    await client.close();
    await mcpServer.close();
  });
});
