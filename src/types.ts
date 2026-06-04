export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";
export type SpeedTier = "standard" | "fast";
export type PermissionMode = "review" | "readonly" | "workspace" | "danger";

export interface GatewayConfig {
  version: number;
  baseUrl: string;
  endpointPrefix: string;
  botAgent: string;
  routeTag?: string;
  codex: CodexSettings;
}

export interface CodexSettings {
  codexHome: string;
  workspaceName: string;
  workspacePath: string;
  runner: "app-server" | "exec";
  modelMode: "auto" | "manual";
  model?: string;
  reasoningEffort?: ReasoningEffort;
  speedTier: SpeedTier;
  permissionMode: PermissionMode;
  disableCodexMemories: boolean;
}

export interface AccountRecord {
  accountId: string;
  token: string;
  label: string;
  baseUrl?: string;
  enabled: boolean;
  authStatus?: "ok" | "expired";
  expiredAt?: string;
  reauthReason?: string;
  getUpdatesBuf?: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt?: string;
}

export interface SessionRecord {
  accountId: string;
  sessionId?: string;
  threadId?: string;
  replacedThreadIds?: string[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode?: PermissionMode;
  inFlightSince?: string;
  pendingNotes?: string[];
  updatedAt: string;
}

export interface ContextTokenRecord {
  key: string;
  accountId: string;
  peerId: string;
  contextToken: string;
  updatedAt: string;
}

export interface DeliveredTurnRecord {
  turnId: string;
  sessionId: string;
  deliveredAt: string;
}

export interface HandledAutomationRunRecord {
  automationId: string;
  runAtMs: number;
  handledAt: string;
  sessionId?: string;
  turnId?: string;
}

export interface PendingAutomationDeliveryRecord {
  automationId: string;
  message: string;
  runAtMs?: number;
  sessionId?: string;
  turnId?: string;
  reason?: string;
  deferredAt: string;
  updatedAt: string;
  claimId?: string;
  claimedAt?: string;
}

export interface AccountDeliveryState {
  accountId: string;
  sessionId?: string;
  initializedAt?: string;
  monitorCursorTimestamp?: string;
  deliveredTurnIds: Record<string, DeliveredTurnRecord>;
  handledAutomationRuns?: Record<string, HandledAutomationRunRecord>;
  pendingAutomationDeliveries?: Record<string, PendingAutomationDeliveryRecord>;
}

export interface DeliveryState {
  version: 1;
  accounts: Record<string, AccountDeliveryState>;
}

export interface ModelChoice {
  model: string;
  reasoningEffort?: ReasoningEffort;
  source: "auto" | "config" | "fallback";
}

export interface WeixinMessageItem {
  type?: number;
  text_item?: { text?: string };
  voice_item?: { text?: string };
}

export interface WeixinMessage {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  group_id?: string;
  session_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: WeixinMessageItem[];
  context_token?: string;
}

export interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export interface QRCodeResponse {
  qrcode?: string;
  qrcode_img_content?: string;
}

export interface QRStatusResponse {
  status?: string;
  bot_token?: string;
  ilink_bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  account_id?: string;
  baseurl?: string;
  base_url?: string;
  errmsg?: string;
  errcode?: number;
}
