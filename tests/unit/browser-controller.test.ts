import { describe, expect, it } from 'vitest';
import {
  TransportBrowserController,
  type BrowserTransport,
} from '@webbridge/browser-core';
import { WebBridgeError } from '@webbridge/shared';

function createDisconnectedTransport(): BrowserTransport {
  return {
    isConnected: () => false,
    start: async () => {},
    stop: async () => {},
    sendRequest: async () => {
      throw new Error('Should not be called when disconnected');
    },
    onEvent: () => () => {},
    onDisconnect: () => () => {},
  };
}

describe('TransportBrowserController', () => {
  it('throws VALIDATION_ERROR for invalid navigate input before touching transport', async () => {
    const controller = new TransportBrowserController(createDisconnectedTransport());
    await expect(controller.navigate({ url: 'invalid-url' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('throws TRANSPORT_DISCONNECTED when extension is not connected', async () => {
    const controller = new TransportBrowserController(createDisconnectedTransport());
    try {
      await controller.getTabs({});
      expect.fail('Expected TRANSPORT_DISCONNECTED');
    } catch (err) {
      expect(err).toBeInstanceOf(WebBridgeError);
      expect((err as WebBridgeError).code).toBe('TRANSPORT_DISCONNECTED');
    }
  });

  it('dispatches newTab, newWindow, getPage, click, type, and screenshot with schema validation', async () => {
    const mockTransport: BrowserTransport = {
      isConnected: () => true,
      start: async () => {},
      stop: async () => {},
      onEvent: () => () => {},
      onDisconnect: () => () => {},
      sendRequest: async (action, payload, options) => {
        const base = {
          type: 'response' as const,
          requestId: '11111111-1111-4111-8111-111111111111',
          correlationId: options?.correlationId ?? '22222222-2222-4222-8222-222222222222',
          ok: true,
          timestamp: new Date().toISOString(),
        };

        switch (action) {
          case 'browser_new_tab':
            return {
              ...base,
              payload: {
                tab: {
                  id: 10,
                  windowId: 1,
                  title: 'New',
                  url: String(payload.url ?? 'about:blank'),
                  active: true,
                  index: 1,
                },
              },
            };
          case 'browser_new_window':
            return {
              ...base,
              payload: {
                window: { id: 2, focused: true, type: 'normal', tabCount: 1 },
              },
            };
          case 'browser_get_page':
            return {
              ...base,
              payload: {
                tabId: 10,
                url: 'https://example.com',
                title: 'Example',
                text: 'Hello',
                elements: [
                  { elementId: 'wb-1', tag: 'button', text: 'Go', selector: '[data-webbridge-id="wb-1"]' },
                ],
                extractedAt: new Date().toISOString(),
              },
            };
          case 'browser_click':
            return { ...base, payload: { tabId: 10, selector: '#go', clicked: true } };
          case 'browser_type':
            return {
              ...base,
              payload: { tabId: 10, selector: '#name', typed: true, characterCount: 3 },
            };
          case 'browser_screenshot':
            return {
              ...base,
              payload: {
                tabId: 10,
                mimeType: 'image/jpeg',
                dataBase64: 'ZmFrZQ==',
                capturedAt: new Date().toISOString(),
              },
            };
          default:
            throw new Error(`Unexpected action: ${action}`);
        }
      },
    };

    const controller = new TransportBrowserController(mockTransport);
    expect((await controller.newTab({ url: 'https://example.com' })).tab.id).toBe(10);
    expect((await controller.newWindow({})).window.id).toBe(2);
    expect((await controller.getPage({})).elements?.[0]?.elementId).toBe('wb-1');
    expect((await controller.click({ selector: '#go' })).clicked).toBe(true);
    expect((await controller.type({ selector: '#name', text: 'abc' })).characterCount).toBe(3);
    expect((await controller.screenshot({})).mimeType).toBe('image/jpeg');
  });
});
