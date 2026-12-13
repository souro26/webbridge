export type BridgeConnectionState =
  | 'not_configured'
  | 'server_unavailable'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'authentication_failed'
  | 'reconnecting';

export interface BridgeServerInfo {
  serverEntryPath?: string;
  tokenFilePath?: string;
  dbPath?: string;
  requestTimeoutMs?: number;
  env?: Record<string, string>;
}

export interface BridgeStatus {
  state: BridgeConnectionState;
  connected: boolean;
  authenticated: boolean;
  missingToken: boolean;
  port: number;
  reconnectAttempt: number;
  nextRetryInMs?: number;
  lastError?: string;
  serverInfo?: BridgeServerInfo;
}

export interface TabInfo {
  id: number;
  windowId: number;
  title: string;
  url?: string;
  active: boolean;
  index: number;
}

export interface WindowInfo {
  id: number;
  focused: boolean;
  type: 'normal' | 'popup' | 'panel' | 'app' | 'devtools';
  tabCount: number;
}

export interface SemanticElement {
  elementId: string;
  tag: string;
  role?: string;
  text?: string;
  label?: string;
  type?: string;
  selector: string;
  disabled?: boolean;
}

export interface PageContent {
  tabId: number;
  url: string;
  title: string;
  text: string;
  html?: string;
  elements?: SemanticElement[];
  extractedAt: string;
}

export interface ScreenshotResult {
  tabId: number;
  mimeType: 'image/png' | 'image/jpeg';
  dataBase64: string;
  capturedAt: string;
  cropped?: boolean;
  width?: number;
  height?: number;
}

export interface ClickResult {
  tabId: number;
  selector: string;
  elementId?: string;
  clicked: boolean;
}

export interface TypeResult {
  tabId: number;
  selector: string;
  elementId?: string;
  typed: boolean;
  characterCount: number;
}

export interface NavigateResult {
  tabId: number;
  url: string;
  title: string;
}

export type ApprovalDecision = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';

export interface PendingApprovalSummary {
  id: string;
  action: 'browser_click';
  tabId: number;
  url: string;
  origin: string;
  targetDescription: string;
  elementTag: string;
  elementSelector: string;
  elementText?: string;
  consequences: string[];
  status: ApprovalDecision;
  createdAt: string;
  expiresAt: string;
}

export type SitePermissionDecision = 'allow' | 'block';

export interface SitePermissionRule {
  pattern: string;
  decision: SitePermissionDecision;
  updatedAt: string;
}

export interface SitePermissionConfig {
  defaultPolicy: 'prompt_or_block' | 'allow_explicit_only';
  rules: SitePermissionRule[];
}
