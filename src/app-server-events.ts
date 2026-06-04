type JsonObject = Record<string, unknown>;

export interface RpcMessage extends JsonObject {
  id?: number | string;
  method?: string;
  params?: JsonObject;
}

export interface TurnRecord {
  id: string;
  status?: string;
  error?: JsonObject | null;
  items?: ThreadItem[];
}

export type ThreadItem =
  | { type: "agentMessage"; id: string; text: string; phase?: "commentary" | "final_answer" | null }
  | { type: string; id?: string; [key: string]: unknown };

export type TurnLifecycleStatus = "running" | "completed" | "aborted";
type ItemLifecyclePhase = "started" | "completed";

export interface TurnSnapshot {
  threadId?: string;
  turnId: string;
  status: TurnLifecycleStatus;
  items: ThreadItem[];
  error?: JsonObject | null;
}

export interface McpStartupStatus {
  serverName: string;
  status: string;
  message?: string;
}

export interface AgentMessageEvent {
  threadId: string;
  turnId: string;
  item: Extract<ThreadItem, { type: "agentMessage" }>;
}

export type NormalizedAppServerEvent =
  | { kind: "turnStarted"; threadId?: string; turnId: string }
  | { kind: "agentMessage"; threadId: string; turnId: string; item: Extract<ThreadItem, { type: "agentMessage" }> }
  | { kind: "item"; threadId: string; turnId: string; item: ThreadItem }
  | { kind: "mcpToolCall"; threadId: string; turnId: string; item: ThreadItem }
  | { kind: "itemDelta"; threadId: string; turnId: string; itemId?: string; itemType: string; delta?: string; method: string }
  | { kind: "mcpToolProgress"; threadId: string; turnId: string; itemId?: string; progress?: JsonObject; method: string }
  | { kind: "turnCompleted"; threadId?: string; turn: TurnRecord }
  | { kind: "turnAborted"; threadId?: string; turn: TurnRecord }
  | { kind: "threadStatus"; threadId?: string; status?: string }
  | { kind: "mcpStartupStatus"; serverName: string; status: string; message?: string }
  | { kind: "approval"; threadId?: string; turnId?: string; itemId?: string; method: string };

type ApprovalMethod =
  | "mcpServer/elicitation/request"
  | "item/commandExecution/requestApproval"
  | "item/fileChange/requestApproval"
  | "applyPatchApproval"
  | "execCommandApproval";

export interface AppServerEventApplyResult {
  agentMessages: AgentMessageEvent[];
  completedTurn?: TurnRecord;
  normalized?: NormalizedAppServerEvent;
}

export interface AppServerEventStateOptions {
  synthesizeIdleCompletion?: boolean;
}

export function appServerEventStateOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): AppServerEventStateOptions {
  return env.CLAWGW_APP_SERVER_SYNTHESIZE_IDLE_COMPLETION === "0" ? { synthesizeIdleCompletion: false } : {};
}

export class AppServerEventState {
  private readonly completedTurns = new Map<string, TurnRecord>();
  private readonly completedTurnsById = new Map<string, TurnRecord>();
  private readonly completedItems = new Map<string, ThreadItem[]>();
  private readonly seenItems = new Set<string>();
  private readonly activeTurnByThreadId = new Map<string, string>();
  private readonly turnSnapshots = new Map<string, TurnSnapshot>();
  private readonly turnSnapshotsById = new Map<string, TurnSnapshot>();
  private readonly mcpStartupStatuses = new Map<string, McpStartupStatus>();

  constructor(private readonly options: AppServerEventStateOptions = {}) {}

  applyNotification(message: RpcMessage): AppServerEventApplyResult {
    const normalized = normalizeAppServerNotification(message);
    if (!normalized) return { agentMessages: [] };
    if (normalized.kind === "turnStarted") {
      this.recordTurnSnapshot(normalized.threadId, normalized.turnId, "running");
      if (normalized.threadId) this.activeTurnByThreadId.set(normalized.threadId, normalized.turnId);
      return { agentMessages: [], normalized };
    }
    if (normalized.kind === "agentMessage" || normalized.kind === "item" || normalized.kind === "mcpToolCall") {
      const stored = this.storeItem(normalized.threadId, normalized.turnId, normalized.item);
      return {
        agentMessages: stored && isAgentMessage(normalized.item)
          ? [{ threadId: normalized.threadId, turnId: normalized.turnId, item: normalized.item }]
          : [],
        normalized,
      };
    }
    if (normalized.kind === "turnCompleted" || normalized.kind === "turnAborted") {
      const turn = normalized.threadId ? this.withBufferedItems(normalized.threadId, normalized.turn) : normalized.turn;
      if (normalized.threadId) this.completedTurns.set(turnKey(normalized.threadId, turn.id), turn);
      else this.completedTurnsById.set(turn.id, turn);
      this.recordTurnSnapshot(
        normalized.threadId,
        turn.id,
        normalized.kind === "turnAborted" ? "aborted" : "completed",
        turn.error,
      );
      if (normalized.threadId) this.activeTurnByThreadId.delete(normalized.threadId);
      return { agentMessages: [], completedTurn: turn, normalized };
    }
    if (normalized.kind === "threadStatus") {
      const completedTurn = this.completedTurnFromIdleStatus(normalized.threadId, normalized.status);
      return { agentMessages: [], completedTurn, normalized };
    }
    if (normalized.kind === "mcpStartupStatus") {
      this.mcpStartupStatuses.set(normalized.serverName, {
        serverName: normalized.serverName,
        status: normalized.status,
        ...(normalized.message ? { message: normalized.message } : {}),
      });
      return { agentMessages: [], normalized };
    }
    return { agentMessages: [], normalized };
  }

  completedTurn(threadId: string, turnId: string): TurnRecord | undefined {
    return this.completedTurns.get(turnKey(threadId, turnId)) ?? this.completedTurnsById.get(turnId);
  }

  itemsForTurn(threadId: string, turnId: string): ThreadItem[] {
    return [...(this.completedItems.get(turnKey(threadId, turnId)) ?? [])];
  }

  turnSnapshot(threadId: string, turnId: string): TurnSnapshot {
    return this.turnSnapshots.get(turnKey(threadId, turnId)) ?? this.turnSnapshotsById.get(turnId) ?? {
      threadId,
      turnId,
      status: "running",
      items: [],
    };
  }

  mcpServerStatus(serverName: string): McpStartupStatus | undefined {
    return this.mcpStartupStatuses.get(serverName);
  }

  withBufferedItems(threadId: string, turn: TurnRecord): TurnRecord {
    const buffered = this.completedItems.get(turnKey(threadId, turn.id)) ?? [];
    if ((turn.items?.length ?? 0) > 0 || buffered.length === 0) return turn;
    return { ...turn, items: buffered };
  }

  private completedTurnFromIdleStatus(threadId: string | undefined, status: string | undefined): TurnRecord | undefined {
    if (this.options.synthesizeIdleCompletion === false) return undefined;
    if (!threadId || status !== "idle") return undefined;
    const turnId = this.activeTurnByThreadId.get(threadId);
    if (!turnId) return undefined;
    const items = this.itemsForTurn(threadId, turnId);
    if (items.length === 0) return undefined;
    const turn = { id: turnId, status: "completed", items };
    this.completedTurns.set(turnKey(threadId, turnId), turn);
    this.recordTurnSnapshot(threadId, turnId, "completed");
    this.activeTurnByThreadId.delete(threadId);
    return turn;
  }

  private storeItem(threadId: string, turnId: string, item: ThreadItem): boolean {
    const itemId = item.id ?? syntheticItemId(item);
    const phase = isAgentMessage(item) ? item.phase ?? itemLifecyclePhase(item) : itemLifecyclePhase(item);
    const key = `${turnKey(threadId, turnId)}:${itemId}:${phase}`;
    if (this.seenItems.has(key)) return false;
    this.seenItems.add(key);
    const mapKey = turnKey(threadId, turnId);
    this.completedItems.set(mapKey, [...(this.completedItems.get(mapKey) ?? []), { ...item, id: itemId } as ThreadItem]);
    const snapshot = this.turnSnapshot(threadId, turnId);
    this.writeTurnSnapshot({
      ...snapshot,
      threadId,
      turnId,
      items: [...this.completedItems.get(mapKey)!],
    });
    return true;
  }

  private recordTurnSnapshot(
    threadId: string | undefined,
    turnId: string,
    status: TurnLifecycleStatus,
    error?: JsonObject | null,
  ): void {
    const items = threadId ? this.itemsForTurn(threadId, turnId) : (this.turnSnapshotsById.get(turnId)?.items ?? []);
    this.writeTurnSnapshot({ threadId, turnId, status, items, ...(error !== undefined ? { error } : {}) });
  }

  private writeTurnSnapshot(snapshot: TurnSnapshot): void {
    if (snapshot.threadId) this.turnSnapshots.set(turnKey(snapshot.threadId, snapshot.turnId), snapshot);
    else this.turnSnapshotsById.set(snapshot.turnId, snapshot);
  }
}

export function normalizeAppServerNotification(message: RpcMessage): NormalizedAppServerEvent | undefined {
  const method = message.method;
  if (isApprovalMethod(method)) {
    const params = isRecord(message.params) ? message.params : {};
    return {
      kind: "approval",
      method,
      threadId: fieldString(params, "threadId", "thread_id"),
      turnId: fieldString(params, "turnId", "turn_id"),
      itemId: fieldString(params, "itemId", "item_id"),
    };
  }

  if (typeof method === "string" && (method === "codex/event" || method.startsWith("codex/event/"))) {
    return normalizeLegacyCodexEvent(message.params);
  }
  if (method === "turn/started") return normalizeStartedTurn(message.params);
  if (method === "item/started") return normalizeItem(message.params, "started");
  if (method === "item/completed") return normalizeItem(message.params, "completed");
  if (method === "item/agentMessage/delta") return normalizeItemDelta(message.params, "agentMessage", method);
  if (method === "item/plan/delta") return normalizeItemDelta(message.params, "plan", method);
  if (method === "item/mcpToolCall/progress") return normalizeMcpToolProgress(message.params, method);
  if (method === "turn/completed") return normalizeCompletedTurn(message.params);
  if (method === "thread/status/changed") return normalizeThreadStatus(message.params);
  if (method === "mcpServer/startupStatus/updated") return normalizeMcpStartupStatus(message.params);
  return undefined;
}

function normalizeStartedTurn(params: unknown): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const turn = isRecord(params.turn) ? params.turn : {};
  const turnId = stringValue(turn.id) ?? fieldString(params, "turnId", "turn_id");
  if (!turnId) return undefined;
  return { kind: "turnStarted", threadId, turnId };
}

function normalizeItem(params: unknown, lifecyclePhase: ItemLifecyclePhase): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const turnId = fieldString(params, "turnId", "turn_id");
  const item = isRecord(params.item) ? (params.item as unknown as ThreadItem) : undefined;
  if (!threadId || !turnId || !item) return undefined;
  const itemWithLifecycle = { ...item, lifecyclePhase } as ThreadItem;
  if (lifecyclePhase === "completed" && itemWithLifecycle.type === "agentMessage" && isAgentMessage(itemWithLifecycle)) {
    return { kind: "agentMessage", threadId, turnId, item: itemWithLifecycle };
  }
  if (itemWithLifecycle.type === "mcpToolCall") return { kind: "mcpToolCall", threadId, turnId, item: itemWithLifecycle };
  return { kind: "item", threadId, turnId, item: itemWithLifecycle };
}

function normalizeItemDelta(
  params: unknown,
  itemType: string,
  method: string,
): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const turnId = fieldString(params, "turnId", "turn_id");
  if (!threadId || !turnId) return undefined;
  const delta = stringValue(params.delta) ?? stringValue(params.text) ?? stringValue(params.message);
  return {
    kind: "itemDelta",
    threadId,
    turnId,
    itemId: fieldString(params, "itemId", "item_id"),
    itemType,
    ...(delta !== undefined ? { delta } : {}),
    method,
  };
}

function normalizeMcpToolProgress(params: unknown, method: string): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const turnId = fieldString(params, "turnId", "turn_id");
  if (!threadId || !turnId) return undefined;
  const progress = isRecord(params.progress) ? params.progress : undefined;
  return {
    kind: "mcpToolProgress",
    threadId,
    turnId,
    itemId: fieldString(params, "itemId", "item_id"),
    ...(progress ? { progress } : {}),
    method,
  };
}

function normalizeCompletedTurn(params: unknown): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const turn = isRecord(params.turn) ? (params.turn as unknown as TurnRecord) : undefined;
  if (!turn?.id) return undefined;
  return { kind: isAbortedStatus(turn.status) ? "turnAborted" : "turnCompleted", threadId, turn };
}

function normalizeThreadStatus(params: unknown): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const status = isRecord(params.status) ? stringValue(params.status.type) : stringValue(params.status);
  return { kind: "threadStatus", threadId, status };
}

function normalizeMcpStartupStatus(params: unknown): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const serverName = fieldString(params, "serverName", "server_name") ?? fieldString(params, "server", "server");
  const status = isRecord(params.status) ? stringValue(params.status.type) : stringValue(params.status);
  if (!serverName || !status) return undefined;
  const message = stringValue(params.message) ?? (isRecord(params.status) ? stringValue(params.status.message) : undefined);
  return { kind: "mcpStartupStatus", serverName, status, ...(message ? { message } : {}) };
}

function normalizeLegacyCodexEvent(params: unknown): NormalizedAppServerEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = fieldString(params, "threadId", "thread_id");
  const msg = isRecord(params.msg) ? params.msg : undefined;
  if (msg) return normalizeLegacyPayload(params, threadId, msg);
  const event = isRecord(params.event) ? params.event : params;
  const payload = isRecord(event.payload) ? event.payload : {};
  if (event.type !== "event_msg") return undefined;

  return normalizeLegacyPayload(params, threadId, payload);
}

function normalizeLegacyPayload(
  params: JsonObject,
  threadId: string | undefined,
  payload: JsonObject,
): NormalizedAppServerEvent | undefined {
  if (payload.type === "agent_message") {
    if (!threadId) return undefined;
    const turnId = fieldString(params, "turnId", "turn_id") ?? stringValue(payload.turn_id);
    const text = stringValue(payload.message);
    if (!turnId || !text) return undefined;
    const phase = normalizePhase(stringValue(payload.phase));
    return {
      kind: "agentMessage",
      threadId,
      turnId,
      item: {
        type: "agentMessage",
        id: stringValue(payload.item_id) ?? `legacy-agent-${turnId}-${phase ?? "unknown"}-${hashText(text)}`,
        text,
        phase,
      },
    };
  }

  if (payload.type === "task_complete") {
    const turnId = stringValue(payload.turn_id) ?? fieldString(params, "turnId", "turn_id");
    const text = stringValue(payload.last_agent_message);
    if (!turnId || !text) return undefined;
    return {
      kind: "turnCompleted",
      threadId,
      turn: {
        id: turnId,
        status: "completed",
        items: [
          {
            type: "agentMessage",
            id: `legacy-final-${turnId}`,
            text,
            phase: "final_answer",
          },
        ],
      },
    };
  }

  if (payload.type === "turn_aborted") {
    const turnId = stringValue(payload.turn_id) ?? fieldString(params, "turnId", "turn_id");
    if (!turnId) return undefined;
    return {
      kind: "turnAborted",
      threadId,
      turn: {
        id: turnId,
        status: "aborted",
        error: { message: stringValue(payload.reason) ?? "aborted" },
      },
    };
  }

  return undefined;
}

function isApprovalMethod(method: unknown): method is ApprovalMethod {
  return (
    method === "mcpServer/elicitation/request" ||
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval" ||
    method === "applyPatchApproval" ||
    method === "execCommandApproval"
  );
}

function isAgentMessage(item: ThreadItem | undefined): item is Extract<ThreadItem, { type: "agentMessage" }> {
  return item?.type === "agentMessage" && typeof (item as { text?: unknown }).text === "string";
}

function normalizePhase(value: string | undefined): "commentary" | "final_answer" | null {
  if (value === "commentary" || value === "final_answer") return value;
  return null;
}

function isAbortedStatus(status: string | undefined): boolean {
  return status === "cancelled" || status === "canceled" || status === "aborted" || status === "interrupted";
}

function syntheticItemId(item: ThreadItem): string {
  return `${item.type || "item"}-${hashText(JSON.stringify(item))}`;
}

function itemLifecyclePhase(item: ThreadItem): string {
  const phase = (item as { lifecyclePhase?: unknown }).lifecyclePhase;
  return typeof phase === "string" ? phase : "";
}

function hashText(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

function turnKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function fieldString(record: JsonObject, camelName: string, snakeName: string): string | undefined {
  return stringValue(record[camelName]) ?? stringValue(record[snakeName]);
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}
