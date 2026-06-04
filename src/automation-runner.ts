import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AccountRecord, DeliveryState, GatewayConfig, SessionRecord } from "./types.js";

export interface WechatHeartbeatRun {
  accountId: string;
  automationId: string;
  name: string;
  prompt: string;
  rrule: string;
  runAtMs: number;
  targetThreadId: string;
  key: string;
}

interface AutomationRow {
  id?: unknown;
  name?: unknown;
  prompt?: unknown;
  status?: unknown;
  last_run_at?: unknown;
  next_run_at?: unknown;
  rrule?: unknown;
  created_at?: unknown;
}

export async function findUnsentWechatHeartbeatRuns(input: {
  config: GatewayConfig;
  accounts: AccountRecord[];
  sessions: Record<string, SessionRecord>;
  deliveryState: DeliveryState;
  nowMs?: number;
}): Promise<WechatHeartbeatRun[]> {
  if (input.config.codex.runner !== "app-server") return [];
  const nowMs = input.nowMs ?? Date.now();
  const targetToAccount = new Map<string, string>();
  for (const account of input.accounts) {
    if (!account.enabled || account.authStatus === "expired") continue;
    const threadId = input.sessions[account.accountId]?.threadId;
    if (threadId) targetToAccount.set(threadId, account.accountId);
  }
  if (targetToAccount.size === 0) return [];

  const dbPath = path.join(input.config.codex.codexHome, "sqlite", "codex-dev.db");
  if (!fsSync.existsSync(dbPath)) return [];
  const automationsDir = path.join(input.config.codex.codexHome, "automations");
  const rows = readAutomationRows(dbPath);
  const runs: WechatHeartbeatRun[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string" || typeof row.prompt !== "string") continue;
    if (typeof row.rrule !== "string") continue;
    const toml = await readAutomationToml(automationsDir, row.id);
    if (toml.kind !== "heartbeat" || !toml.targetThreadId) continue;
    const accountId = targetToAccount.get(toml.targetThreadId);
    if (!accountId) continue;
    const runAtMs = dueRunAtMs(row, input.deliveryState, accountId, nowMs);
    if (runAtMs === undefined) continue;
    const key = automationRunKey(row.id, runAtMs);
    if (input.deliveryState.accounts[accountId]?.handledAutomationRuns?.[key]) continue;
    runs.push({
      accountId,
      automationId: row.id,
      name: typeof row.name === "string" ? row.name : row.id,
      prompt: row.prompt,
      rrule: row.rrule,
      runAtMs,
      targetThreadId: toml.targetThreadId,
      key,
    });
  }
  return runs;
}

export function automationRunKey(automationId: string, runAtMs: number): string {
  return `${automationId}:${runAtMs}`;
}

export function buildHeartbeatPrompt(run: Pick<WechatHeartbeatRun, "automationId" | "prompt" | "runAtMs">): string {
  return [
    "<heartbeat>",
    `  <automation_id>${escapeXml(run.automationId)}</automation_id>`,
    `  <current_time_iso>${new Date(run.runAtMs).toISOString()}</current_time_iso>`,
    "  <instructions>",
    run.prompt,
    "  </instructions>",
    "</heartbeat>",
  ].join("\n");
}

export async function claimWechatHeartbeatRun(
  config: GatewayConfig,
  run: Pick<WechatHeartbeatRun, "automationId" | "runAtMs">,
  nowMs = Date.now(),
): Promise<{ claimed: boolean; nextRunAtMs?: number }> {
  const dbPath = path.join(config.codex.codexHome, "sqlite", "codex-dev.db");
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare("select id, rrule, last_run_at, next_run_at, created_at from automations where id=? and status='ACTIVE'")
      .get(run.automationId) as AutomationRow | undefined;
    if (!row || typeof row.rrule !== "string") return { claimed: false };
    if (claimableRunAtMs(row, nowMs) !== run.runAtMs) return { claimed: false };
    const nextRunAtMs = nextRunAt(row.rrule, nowMs);
    db.prepare("update automations set last_run_at=?, next_run_at=?, updated_at=? where id=?").run(
      run.runAtMs,
      nextRunAtMs,
      nowMs,
      run.automationId,
    );
    return { claimed: true, nextRunAtMs };
  } finally {
    db.close();
  }
}

function readAutomationRows(dbPath: string): AutomationRow[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    return db
      .prepare("select id, name, prompt, status, last_run_at, next_run_at, rrule, created_at from automations where status = 'ACTIVE' order by coalesce(last_run_at, next_run_at, created_at) asc")
      .all() as AutomationRow[];
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function dueRunAtMs(row: AutomationRow, deliveryState: DeliveryState, accountId: string, nowMs: number): number | undefined {
  if (typeof row.id !== "string") return undefined;
  const handled = deliveryState.accounts[accountId]?.handledAutomationRuns ?? {};
  const latestHandledRunAt = Object.values(handled)
    .filter((record) => record.automationId === row.id)
    .map((record) => record.runAtMs)
    .filter((runAt): runAt is number => typeof runAt === "number")
    .sort((a, b) => b - a)[0];
  const nextRunAtMs = typeof row.next_run_at === "number" ? row.next_run_at : undefined;
  if (latestHandledRunAt !== undefined) {
    if (nextRunAtMs !== undefined) {
      if (nextRunAtMs > latestHandledRunAt && nextRunAtMs <= nowMs) return nextRunAtMs;
      return undefined;
    }
    if (typeof row.rrule === "string") {
      const nextDue = nextRunAt(row.rrule, latestHandledRunAt);
      if (nextDue <= nowMs) return nextDue;
    }
    return undefined;
  }
  if (nextRunAtMs !== undefined && nextRunAtMs <= nowMs) return nextRunAtMs;
  if (nextRunAtMs !== undefined && typeof row.last_run_at === "number") return undefined;
  const cursorMs =
    (typeof row.last_run_at === "number" ? row.last_run_at : undefined) ??
    (typeof row.created_at === "number" ? row.created_at : undefined);
  if (typeof cursorMs === "number" && typeof row.rrule === "string") {
    const nextDue = nextRunAt(row.rrule, cursorMs);
    if (nextDue <= nowMs) return nextDue;
    return undefined;
  }
  return undefined;
}

function claimableRunAtMs(row: AutomationRow, nowMs: number): number | undefined {
  const nextRunAtMs = typeof row.next_run_at === "number" ? row.next_run_at : undefined;
  if (nextRunAtMs !== undefined && nextRunAtMs <= nowMs) return nextRunAtMs;
  if (nextRunAtMs !== undefined && typeof row.last_run_at === "number") return undefined;
  const cursorMs =
    (typeof row.last_run_at === "number" ? row.last_run_at : undefined) ??
    (typeof row.created_at === "number" ? row.created_at : undefined);
  if (typeof cursorMs === "number" && typeof row.rrule === "string") {
    const nextDue = nextRunAt(row.rrule, cursorMs);
    if (nextDue <= nowMs) return nextDue;
  }
  return undefined;
}

async function readAutomationToml(automationsDir: string, id: string): Promise<{ kind?: string; targetThreadId?: string }> {
  try {
    const content = await fs.readFile(path.join(automationsDir, id, "automation.toml"), "utf8");
    return {
      kind: readTomlValue(content, "kind"),
      targetThreadId: readTomlValue(content, "target_thread_id"),
    };
  } catch {
    return {};
  }
}

function readTomlValue(content: string, key: string): string | undefined {
  const pattern = new RegExp(`^${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`, "m");
  const match = content.match(pattern);
  return match ? unescapeTomlString(match[1]) : undefined;
}

function unescapeTomlString(value: string): string {
  return value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function nextRunAt(rrule: string, nowMs: number): number {
  const parts = parseRrule(rrule);
  const freq = parts.FREQ ?? "HOURLY";
  const interval = Math.max(1, Number.parseInt(parts.INTERVAL ?? "1", 10) || 1);
  if (freq === "MINUTELY") return nowMs + interval * 60_000;
  if (freq === "HOURLY") return nextHourly(nowMs, interval, numberPart(parts.BYMINUTE, 0));
  if (freq === "DAILY") return nextDaily(nowMs, interval, numberPart(parts.BYHOUR, 9), numberPart(parts.BYMINUTE, 0));
  if (freq === "WEEKLY") return nextWeekly(nowMs, parts.BYDAY, numberPart(parts.BYHOUR, 9), numberPart(parts.BYMINUTE, 0));
  return nowMs + 24 * 60 * 60_000;
}

function nextHourly(nowMs: number, interval: number, minute: number): number {
  const next = new Date(nowMs);
  next.setSeconds(0, 0);
  next.setMinutes(minute);
  while (next.getTime() <= nowMs) next.setHours(next.getHours() + interval);
  return next.getTime();
}

function nextDaily(nowMs: number, interval: number, hour: number, minute: number): number {
  const next = new Date(nowMs);
  next.setHours(hour, minute, 0, 0);
  while (next.getTime() <= nowMs) next.setDate(next.getDate() + interval);
  return next.getTime();
}

function nextWeekly(nowMs: number, byday: string | undefined, hour: number, minute: number): number {
  const days = (byday ?? "").split(",").map(dayNumber).filter((value): value is number => value !== undefined);
  const allowed = days.length > 0 ? days : [new Date(nowMs).getDay()];
  let best = Number.POSITIVE_INFINITY;
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(nowMs);
    candidate.setDate(candidate.getDate() + offset);
    candidate.setHours(hour, minute, 0, 0);
    if (candidate.getTime() > nowMs && allowed.includes(candidate.getDay())) best = Math.min(best, candidate.getTime());
  }
  return Number.isFinite(best) ? best : nowMs + 7 * 24 * 60 * 60_000;
}

function parseRrule(rrule: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of rrule.split(";")) {
    const [key, ...rest] = part.split("=");
    if (key && rest.length > 0) result[key.toUpperCase()] = rest.join("=").trim();
  }
  return result;
}

function dayNumber(value: string): number | undefined {
  return { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }[value.trim().toUpperCase()];
}

function numberPart(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
