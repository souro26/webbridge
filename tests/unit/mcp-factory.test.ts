import { describe, expect, it, vi } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { BrowserController } from '@webbridge/browser-core';
import type { MemoryRepository } from '@webbridge/memory-core';
import { createWebBridgeMcpServer } from '../../apps/mcp-server/src/services/server.js';

describe('createWebBridgeMcpServer factory', () => {
  it('registers all 13 tools and delegates to injected dependencies', async () => {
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
      screenshot: vi.fn(),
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
    expect(tools).toHaveLength(13);

    const tabsRes = await client.callTool({ name: 'browser_get_tabs', arguments: {} });
    expect(tabsRes.isError).toBeFalsy();
    expect(browserController.getTabs).toHaveBeenCalledTimes(1);

    const profileRes = await client.callTool({ name: 'get_user_profile', arguments: {} });
    expect(profileRes.isError).toBeFalsy();
    expect(memoryRepository.getUserProfile).toHaveBeenCalledTimes(1);

    await client.close();
    await mcpServer.close();
  });
});
