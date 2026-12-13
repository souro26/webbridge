import { z } from 'zod';

export const TabInfoSchema = z.object({
  id: z.number().int(),
  windowId: z.number().int(),
  title: z.string(),
  url: z.string().optional(),
  active: z.boolean(),
  index: z.number().int().nonnegative(),
});

export const WindowInfoSchema = z.object({
  id: z.number().int(),
  focused: z.boolean(),
  type: z.enum(['normal', 'popup', 'panel', 'app', 'devtools']),
  tabCount: z.number().int().nonnegative(),
});

export const BrowserGetTabsScopeSchema = z.enum(['active', 'query', 'window', 'all']);

export const BrowserGetTabsInputSchema = z.object({
  scope: BrowserGetTabsScopeSchema.optional()
    .default('active')
    .describe('Disclosure scope: "active" (default, active tab only), "query" (match query locally), "window" (tabs in windowId), or "all" (explicitly request all permitted tabs)'),
  query: z.string().min(1).max(200).optional().describe('Search query matched locally against tab title and host when scope is "query"'),
  windowId: z.number().int().optional().describe('Target window ID when scope is "window"'),
  includeUrl: z.boolean().optional().default(false).describe('Opt-in URL disclosure; omitted by default when tab ID and title suffice'),
  limit: z.number().int().positive().max(50).optional().default(10).describe('Maximum number of matching tabs to return'),
});

export const BrowserGetTabsOutputSchema = z.object({
  tabs: z.array(TabInfoSchema),
});

export const BrowserNewTabInputSchema = z.object({
  url: z.string().url().optional().describe('Optional URL to open in the new tab'),
  windowId: z.number().int().optional().describe('Optional window ID for the new tab'),
  active: z.boolean().optional().default(true).describe('Whether to focus the new tab'),
});

export const BrowserNewTabOutputSchema = z.object({
  tab: TabInfoSchema,
});

export const BrowserNewWindowInputSchema = z.object({
  url: z.string().url().optional().describe('Optional initial URL for the new window'),
  focused: z.boolean().optional().default(true).describe('Whether to focus the new window'),
});

export const BrowserNewWindowOutputSchema = z.object({
  window: WindowInfoSchema,
  tab: TabInfoSchema.optional(),
});

export const BrowserNavigateInputSchema = z.object({
  tabId: z.number().int().optional().describe('Target tab ID; defaults to active tab'),
  url: z.string().url().describe('Destination URL to navigate to'),
});

export const BrowserNavigateOutputSchema = z.object({
  tabId: z.number().int(),
  url: z.string(),
  title: z.string(),
});

export const SemanticElementSchema = z.object({
  elementId: z.string(),
  tag: z.string(),
  role: z.string().optional(),
  text: z.string().optional(),
  label: z.string().optional(),
  type: z.string().optional(),
  selector: z.string(),
  disabled: z.boolean().optional(),
});

export const BrowserGetPageInputSchema = z.object({
  tabId: z.number().int().optional().describe('Target tab ID; defaults to active tab'),
  selector: z.string().min(1).optional().describe('Optional CSS selector to scope extraction to a specific page region'),
  includeHtml: z.boolean().optional().default(false).describe('Include sanitized HTML of the target subtree (strips scripts, styles, hidden inputs, and hidden nodes)'),
  includeElements: z.boolean().optional().default(true).describe('Include visible semantic interactive elements within the target scope'),
  maxLength: z.number().int().positive().max(200_000).optional().default(50_000),
});

export const BrowserGetPageOutputSchema = z.object({
  tabId: z.number().int(),
  url: z.string(),
  title: z.string(),
  text: z.string(),
  html: z.string().optional(),
  elements: z.array(SemanticElementSchema).optional(),
  extractedAt: z.string().datetime(),
  contentTrust: z.literal('untrusted_webpage_content').optional(),
  securityNotice: z.string().optional(),
});

export const BrowserClickInputSchema = z.object({
  tabId: z.number().int().optional().describe('Target tab ID; defaults to active tab'),
  selector: z.string().min(1).optional().describe('CSS selector of the element to click'),
  elementId: z.string().min(1).optional().describe('Semantic elementId returned by browser_get_page'),
  text: z.string().min(1).optional().describe('Visible text or accessible label of the element to click'),
});

export const BrowserClickOutputSchema = z.object({
  tabId: z.number().int(),
  selector: z.string(),
  elementId: z.string().optional(),
  clicked: z.boolean(),
});

export const BrowserTypeInputSchema = z.object({
  tabId: z.number().int().optional().describe('Target tab ID; defaults to active tab'),
  selector: z.string().min(1).optional().describe('CSS selector of the input or editable element'),
  elementId: z.string().min(1).optional().describe('Semantic elementId returned by browser_get_page'),
  label: z.string().min(1).optional().describe('Accessible label or placeholder of the input field'),
  text: z.string().describe('Text to type into the target element'),
  clearFirst: z.boolean().optional().default(false).describe('Clear existing field value before typing'),
});

export const BrowserTypeOutputSchema = z.object({
  tabId: z.number().int(),
  selector: z.string(),
  elementId: z.string().optional(),
  typed: z.boolean(),
  characterCount: z.number().int().nonnegative(),
});

export const ScreenshotClipSchema = z.object({
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
  width: z.number().positive(),
  height: z.number().positive(),
});

export const BrowserScreenshotInputSchema = z.object({
  tabId: z.number().int().optional().describe('Target tab ID; defaults to active tab'),
  format: z.enum(['png', 'jpeg']).optional().default('jpeg'),
  selector: z.string().min(1).optional().describe('Optional CSS selector of an element to crop the screenshot to locally'),
  elementId: z.string().min(1).optional().describe('Optional semantic elementId to crop the screenshot to locally'),
  clip: ScreenshotClipSchema.optional().describe('Optional viewport-relative pixel region to crop locally'),
});

export const BrowserScreenshotOutputSchema = z.object({
  tabId: z.number().int(),
  mimeType: z.enum(['image/png', 'image/jpeg']),
  dataBase64: z.string(),
  capturedAt: z.string().datetime(),
  cropped: z.boolean().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
