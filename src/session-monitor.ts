import fs from "node:fs/promises";
import path from "node:path";
import type { ContextTokenRecord, DeliveryState } from "./types.js";

export interface CompletedTurn {
  turnId: string;
  message: string;
  automationId?: string;
  timestamp?: string;
}

export interface DeliveryStore {
  loadDeliveryState(): Promise<DeliveryState>;
  saveDeliveryState(state: DeliveryState): Promise<void>;
  updateDeliveryState?<T>(update: (state: DeliveryState) => Promise<T> | T): Promise<T>;
  loadContextTokens(): Promise<Record<string, ContextTokenRecord>>;
  log(event: string, data?: Record<string, unknown>): Promise<void>;
}

export function extractCompletedTurns(jsonl: string): CompletedTurn[] {
  const turns: CompletedTurn[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type !== "event_msg" || !isRecord(event.payload)) continue;
    const payload = event.payload;
    if (payload.type !== "task_complete") continue;
    if (typeof payload.turn_id !== "string" || typeof payload.last_agent_message !== "string") continue;
    const parsedMessage = parseCompletedTurnMessage(payload.last_agent_message);
    if (!parsedMessage.message) continue;
    turns.push({
      turnId: payload.turn_id,
      message: parsedMessage.message,
      ...(parsedMessage.automationId ? { automationId: parsedMessage.automationId } : {}),
      timestamp: typeof event.timestamp === "string" ? event.timestamp : undefined,
    });
  }
  return turns;
}

export function displayMessageFromCompletedTurn(message: string): string {
  return parseCompletedTurnMessage(message).message;
}

function parseCompletedTurnMessage(message: string): { message: string; automationId?: string } {
  const trimmed = message.trim();
  if (!trimmed) return { message: "" };
  const heartbeat = parseHeartbeatBlock(trimmed);
  if (heartbeat && isHeartbeatBlock(trimmed)) {
    if (heartbeat.decision?.toUpperCase() !== "NOTIFY" || heartbeat.message === undefined) {
      return { message: "", ...(heartbeat.automationId ? { automationId: heartbeat.automationId } : {}) };
    }
    return { message: heartbeat.message.trim(), ...(heartbeat.automationId ? { automationId: heartbeat.automationId } : {}) };
  }
  if (!hasHeartbeatBlock(trimmed)) return { message: trimmed };
  return replaceHeartbeatBlocks(trimmed);
}

export async function deliverCompletedTurnIfNeeded(input: {
  store: DeliveryStore;
  accountId: string;
  sessionId: string;
  turn: CompletedTurn;
  sendText(peerId: string, text: string, contextToken?: string): Promise<void>;
}): Promise<boolean> {
  if (input.turn.automationId) {
    return markCompletedTurn(input, "session_monitor_heartbeat_suppressed", {
      automationId: input.turn.automationId,
    });
  }

  const target = latestContextToken(await input.store.loadContextTokens(), input.accountId);
  if (!target) {
    return markCompletedTurn(input, "session_monitor_no_target_dropped", {
      reason: "missing_context_token",
    });
  }

  let sendError: unknown;
  const delivered = await markCompletedTurn(input, "session_monitor_delivered", undefined, async () => {
    try {
      await input.sendText(target.peerId, input.turn.message, target.contextToken);
    } catch (error) {
      sendError = error;
      return {
        event: "session_monitor_send_failed_dropped",
        extraLogData: {
          error: (error as Error).message,
        },
      };
    }
  });
  if (sendError) throw sendError;
  return delivered;
}

interface MarkOverride {
  event?: string;
  extraLogData?: Record<string, unknown>;
}

async function markCompletedTurn(
  input: {
    store: DeliveryStore;
    accountId: string;
    sessionId: string;
    turn: CompletedTurn;
  },
  event: string,
  extraLogData?: Record<string, unknown>,
  beforeMark?: () => Promise<MarkOverride | void>,
): Promise<boolean> {
  const update = async (state: DeliveryState): Promise<boolean> => {
    const normalized = normalizeDeliveryState(state);
    const accountState = normalized.accounts[input.accountId] ?? {
      accountId: input.accountId,
      deliveredTurnIds: {},
    };
    if (accountState.deliveredTurnIds[input.turn.turnId]) return false;
    if (isAtOrBeforeCursor(input.turn.timestamp, accountState.monitorCursorTimestamp)) return false;

    const markOverride = await beforeMark?.();
    accountState.sessionId = input.sessionId;
    accountState.initializedAt ??= new Date().toISOString();
    const nextCursor = latestIsoTimestamp(accountState.monitorCursorTimestamp, input.turn.timestamp);
    if (nextCursor) accountState.monitorCursorTimestamp = nextCursor;
    accountState.deliveredTurnIds[input.turn.turnId] = {
      turnId: input.turn.turnId,
      sessionId: input.sessionId,
      deliveredAt: new Date().toISOString(),
    };
    normalized.accounts[input.accountId] = accountState;
    state.version = normalized.version;
    state.accounts = normalized.accounts;
    await input.store.log(markOverride?.event ?? event, {
      accountId: input.accountId,
      sessionId: input.sessionId,
      turnId: input.turn.turnId,
      ...extraLogData,
      ...markOverride?.extraLogData,
    });
    return true;
  };

  if (input.store.updateDeliveryState) return input.store.updateDeliveryState(update);
  const state = normalizeDeliveryState(await input.store.loadDeliveryState());
  const changed = await update(state);
  if (changed) await input.store.saveDeliveryState(state);
  return changed;
}

export async function findSessionFile(codexHome: string, sessionId: string): Promise<string | undefined> {
  const sessionsDir = path.join(codexHome, "sessions");
  const files = await listJsonlFiles(sessionsDir);
  const lowerId = sessionId.toLowerCase();
  return files.find((file) => path.basename(file).toLowerCase().includes(lowerId));
}

export async function findLatestCompletedTurn(
  codexHome: string,
  sessionId: string,
  expectedMessage?: string,
): Promise<CompletedTurn | undefined> {
  const sessionFile = await findSessionFile(codexHome, sessionId);
  if (!sessionFile) return undefined;
  const turns = extractCompletedTurns(await fs.readFile(sessionFile, "utf8"));
  const normalizedExpected = expectedMessage?.trim();
  if (normalizedExpected) {
    const matching = [...turns].reverse().find((turn) => turn.message.trim() === normalizedExpected);
    if (matching) return matching;
  }
  return turns.at(-1);
}

export async function findCompletedTurnById(
  codexHome: string,
  sessionId: string,
  turnId: string,
): Promise<CompletedTurn | undefined> {
  const sessionFile = await findSessionFile(codexHome, sessionId);
  if (!sessionFile) return undefined;
  return extractCompletedTurns(await fs.readFile(sessionFile, "utf8")).find((turn) => turn.turnId === turnId);
}

async function listJsonlFiles(dir: string): Promise<string[]> {
  let entries: Array<import("node:fs").Dirent>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listJsonlFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
  }
  return files;
}

function latestContextToken(records: Record<string, ContextTokenRecord>, accountId: string): ContextTokenRecord | undefined {
  return Object.values(records)
    .filter((record) => record.accountId === accountId)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
}

function normalizeDeliveryState(state: DeliveryState): DeliveryState {
  return {
    version: 1,
    accounts: state.accounts ?? {},
  };
}

function isAtOrBeforeCursor(timestamp?: string, cursor?: string): boolean {
  const timestampMs = Date.parse(timestamp ?? "");
  const cursorMs = Date.parse(cursor ?? "");
  return Number.isFinite(timestampMs) && Number.isFinite(cursorMs) && timestampMs <= cursorMs;
}

function latestIsoTimestamp(a?: string, b?: string): string | undefined {
  const aMs = Date.parse(a ?? "");
  const bMs = Date.parse(b ?? "");
  const hasA = Number.isFinite(aMs);
  const hasB = Number.isFinite(bMs);
  if (hasA && hasB) return aMs >= bMs ? a : b;
  if (hasA) return a;
  if (hasB) return b;
  return undefined;
}

function replaceHeartbeatBlocks(message: string): { message: string; automationId?: string } {
  let automationId: string | undefined;
  const cleaned = message.replace(/<heartbeat\b[\s\S]*?<\/heartbeat>/gi, (block) => {
    const heartbeat = parseHeartbeatBlock(block);
    if (heartbeat?.automationId && !automationId) automationId = heartbeat.automationId;
    if (heartbeat?.decision?.toUpperCase() !== "NOTIFY" || heartbeat.message === undefined) return "";
    return heartbeat.message.trim();
  });
  const normalized = cleaned.replace(/[ \t]+\r?\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { message: normalized, ...(automationId ? { automationId } : {}) };
}

function parseHeartbeatBlock(message: string): { decision?: string; message?: string; automationId?: string } | undefined {
  if (!isHeartbeatBlock(message)) return undefined;
  const automationId = tagText(message, "automation_id");
  const decision = tagText(message, "decision");
  const body = tagText(message, "message");
  return {
    ...(decision ? { decision } : {}),
    ...(body !== undefined ? { message: decodeXmlEntities(body) } : {}),
    ...(automationId ? { automationId } : {}),
  };
}

function hasHeartbeatBlock(message: string): boolean {
  return /<heartbeat\b[\s\S]*?<\/heartbeat>/i.test(message);
}

function isHeartbeatBlock(message: string): boolean {
  return /^<heartbeat\b[\s\S]*<\/heartbeat>$/i.test(message.trim());
}

function tagText(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? decodeXmlEntities(match[1]).trim() : undefined;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
