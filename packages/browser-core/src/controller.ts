import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  BrowserClickInputSchema,
  BrowserClickOutputSchema,
  BrowserGetPageInputSchema,
  BrowserGetPageOutputSchema,
  BrowserGetTabsInputSchema,
  BrowserGetTabsOutputSchema,
  BrowserNavigateInputSchema,
  BrowserNavigateOutputSchema,
  BrowserNewTabInputSchema,
  BrowserNewTabOutputSchema,
  BrowserNewWindowInputSchema,
  BrowserNewWindowOutputSchema,
  BrowserScreenshotInputSchema,
  BrowserScreenshotOutputSchema,
  BrowserTypeInputSchema,
  BrowserTypeOutputSchema,
  WebBridgeError,
  type BridgeAction,
} from '@webbridge/shared';
import type { BrowserTransport } from './transport.js';

export interface BrowserController {
  getTabs(input: z.input<typeof BrowserGetTabsInputSchema>): Promise<z.output<typeof BrowserGetTabsOutputSchema>>;
  newTab(input: z.input<typeof BrowserNewTabInputSchema>): Promise<z.output<typeof BrowserNewTabOutputSchema>>;
  newWindow(input: z.input<typeof BrowserNewWindowInputSchema>): Promise<z.output<typeof BrowserNewWindowOutputSchema>>;
  navigate(input: z.input<typeof BrowserNavigateInputSchema>): Promise<z.output<typeof BrowserNavigateOutputSchema>>;
  getPage(input: z.input<typeof BrowserGetPageInputSchema>): Promise<z.output<typeof BrowserGetPageOutputSchema>>;
  click(input: z.input<typeof BrowserClickInputSchema>): Promise<z.output<typeof BrowserClickOutputSchema>>;
  type(input: z.input<typeof BrowserTypeInputSchema>): Promise<z.output<typeof BrowserTypeOutputSchema>>;
  screenshot(input: z.input<typeof BrowserScreenshotInputSchema>): Promise<z.output<typeof BrowserScreenshotOutputSchema>>;
}

export class TransportBrowserController implements BrowserController {
  constructor(
    private readonly transport: BrowserTransport,
    private readonly defaultTimeoutMs = 15_000,
  ) {}

  private async dispatch<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
    action: BridgeAction,
    rawInput: unknown,
    inputSchema: TInput,
    outputSchema: TOutput,
  ): Promise<z.output<TOutput>> {
    const correlationId = randomUUID();
    const parsedInput = inputSchema.safeParse(rawInput ?? {});
    if (!parsedInput.success) {
      throw new WebBridgeError('VALIDATION_ERROR', `Invalid input for ${action}`, {
        correlationId,
        details: { issues: parsedInput.error.issues },
      });
    }

    if (!this.transport.isConnected()) {
      throw new WebBridgeError(
        'TRANSPORT_DISCONNECTED',
        'Chrome extension is not connected to the WebBridge bridge',
        { correlationId },
      );
    }

    const response = await this.transport.sendRequest(
      action,
      parsedInput.data as Record<string, unknown>,
      { correlationId, timeoutMs: this.defaultTimeoutMs },
    );

    if (!response.ok) {
      const err = response.error;
      throw new WebBridgeError(
        err?.code ?? 'EXTENSION_ERROR',
        err?.message ?? `Bridge action ${action} failed`,
        {
          correlationId: response.correlationId ?? correlationId,
          details: err?.details,
        },
      );
    }

    const parsedOutput = outputSchema.safeParse(response.payload);
    if (!parsedOutput.success) {
      throw new WebBridgeError('VALIDATION_ERROR', `Invalid response payload for ${action}`, {
        correlationId: response.correlationId ?? correlationId,
        details: { issues: parsedOutput.error.issues },
      });
    }

    return parsedOutput.data;
  }

  getTabs(input: z.input<typeof BrowserGetTabsInputSchema>) {
    return this.dispatch('browser_get_tabs', input, BrowserGetTabsInputSchema, BrowserGetTabsOutputSchema);
  }

  newTab(input: z.input<typeof BrowserNewTabInputSchema>) {
    return this.dispatch('browser_new_tab', input, BrowserNewTabInputSchema, BrowserNewTabOutputSchema);
  }

  newWindow(input: z.input<typeof BrowserNewWindowInputSchema>) {
    return this.dispatch('browser_new_window', input, BrowserNewWindowInputSchema, BrowserNewWindowOutputSchema);
  }

  navigate(input: z.input<typeof BrowserNavigateInputSchema>) {
    return this.dispatch('browser_navigate', input, BrowserNavigateInputSchema, BrowserNavigateOutputSchema);
  }

  getPage(input: z.input<typeof BrowserGetPageInputSchema>) {
    return this.dispatch('browser_get_page', input, BrowserGetPageInputSchema, BrowserGetPageOutputSchema);
  }

  click(input: z.input<typeof BrowserClickInputSchema>) {
    return this.dispatch('browser_click', input, BrowserClickInputSchema, BrowserClickOutputSchema);
  }

  type(input: z.input<typeof BrowserTypeInputSchema>) {
    return this.dispatch('browser_type', input, BrowserTypeInputSchema, BrowserTypeOutputSchema);
  }

  screenshot(input: z.input<typeof BrowserScreenshotInputSchema>) {
    return this.dispatch('browser_screenshot', input, BrowserScreenshotInputSchema, BrowserScreenshotOutputSchema);
  }
}
