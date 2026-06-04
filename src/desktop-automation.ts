import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { defaultCodexHome } from "./paths.js";

type JsonObject = Record<string, unknown>;

export interface DesktopAutomationPaths {
  codexHome?: string;
  stateDbPath?: string;
  automationDbPath?: string;
  automationsDir?: string;
}

export interface AutomationToolContext extends DesktopAutomationPaths {
  threadId: string;
  nowMs?: number;
}

export interface ToolCallResult {
  success: boolean;
  contentItems: Array<{ type: "inputText"; text: string }>;
  automationId?: string;
}

export const automationUpdateToolSpec = {
  namespace: "codex_app",
  name: "automation_update",
  description:
    "Create, update, view, list, or delete recurring automations in the Codex app. Use this when the user asks for an automation, recurring run, repeated task, reminder, follow-up, monitor, or asks you to watch something, keep an eye on it, check back later, wake up later, notify them, or keep working later. Use mode=list before answering questions about which automations are running or before cancelling unknown automations. Cron automations run as standalone jobs against workspaces. Heartbeat automations are proactive follow-ups attached to the current local thread. Prefer heartbeats for requests to continue this thread later, especially below one hour. Never write raw automation directives by hand or show raw RRULE strings to the user.",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description:
          "Automation id. Required for mode=view, mode=update, mode=delete, and mode=suggested_update. Omit for mode=create and mode=suggested_create.",
      },
      mode: {
        type: "string",
        description: "One of list, view, create, update, delete, suggested_create, or suggested_update.",
      },
      kind: {
        type: "string",
        description:
          "One of cron or heartbeat. Required for create, update, suggested_create, and suggested_update. Use heartbeat when the user wants this thread to wake up later and continue the conversation.",
      },
      name: {
        type: "string",
        description: "Short human-readable automation name. If the user does not provide one, choose a concise name.",
      },
      prompt: {
        type: "string",
        description:
          "The automation prompt. Describe only the task itself; do not include schedule, workspace, or thread details because those are provided separately.",
      },
      rrule: {
        type: "string",
        description:
          "RRULE schedule string. Interpret requested times in the user's locale. Heartbeat automations can use minute intervals or daily/weekly wall-clock schedules.",
      },
      cwds: {
        description: "Cron automations only. Workspace directories for the automation; can be a JSON array or comma-separated string.",
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      },
      destination: {
        type: "string",
        description: "Optional automation destination. Use thread for heartbeat automations attached to the current local thread.",
      },
      executionEnvironment: {
        type: "string",
        description: "One of worktree or local. Cron automations only.",
      },
      localEnvironmentConfigPath: {
        type: ["string", "null"],
        description: "Optional local environment config path for worktree setup scripts. Cron automations only.",
      },
      model: {
        type: "string",
        description: "Model to use for cron automations.",
      },
      reasoningEffort: {
        type: "string",
        description: "Reasoning effort to use for cron automations. One of none, minimal, low, medium, high, or xhigh.",
      },
      targetThreadId: {
        type: "string",
        description: "Target thread id for heartbeat automations. Prefer destination=thread for the current local thread.",
      },
      status: {
        type: "string",
        description: "One of ACTIVE or PAUSED. Default to ACTIVE unless the user asks to start paused.",
      },
    },
    additionalProperties: false,
  },
  deferLoading: false,
} as const;

export function ensureAutomationDynamicTool(threadId: string, paths: DesktopAutomationPaths = {}): boolean {
  const stateDbPath = paths.stateDbPath ?? findStateDbPath(paths.codexHome);
  if (!stateDbPath || !fs.existsSync(stateDbPath)) return false;
  const db = new DatabaseSync(stateDbPath);
  try {
    const schema = JSON.stringify(automationUpdateToolSpec.inputSchema);
    const existing = db
      .prepare(
        "select description, input_schema, defer_loading from thread_dynamic_tools where thread_id = ? and namespace = ? and name = ? limit 1",
      )
      .get(threadId, automationUpdateToolSpec.namespace, automationUpdateToolSpec.name);
    if (existing) {
      const row = existing as { description?: string; input_schema?: string; defer_loading?: number };
      const defer = automationUpdateToolSpec.deferLoading ? 1 : 0;
      if (row.description === automationUpdateToolSpec.description && row.input_schema === schema && row.defer_loading === defer) {
        return false;
      }
      db.prepare(
        "update thread_dynamic_tools set description = ?, input_schema = ?, defer_loading = ? where thread_id = ? and namespace = ? and name = ?",
      ).run(
        automationUpdateToolSpec.description,
        schema,
        defer,
        threadId,
        automationUpdateToolSpec.namespace,
        automationUpdateToolSpec.name,
      );
      return true;
    }
    const maxPosition = db
      .prepare("select max(position) as position from thread_dynamic_tools where thread_id = ?")
      .get(threadId) as { position?: number | null } | undefined;
    const position = typeof maxPosition?.position === "number" ? maxPosition.position + 1 : 0;
    db.prepare(
      "insert into thread_dynamic_tools(thread_id, position, namespace, name, description, input_schema, defer_loading) values(?, ?, ?, ?, ?, ?, ?)",
    ).run(
      threadId,
      position,
      automationUpdateToolSpec.namespace,
      automationUpdateToolSpec.name,
      automationUpdateToolSpec.description,
      schema,
      automationUpdateToolSpec.deferLoading ? 1 : 0,
    );
    return true;
  } finally {
    db.close();
  }
}

export function handleAutomationUpdateToolCall(args: JsonObject, context: AutomationToolContext): ToolCallResult {
  const mode = stringArg(args.mode);
  if (!mode) return toolResult(false, "automation_update missing required mode.");
  if (mode === "suggested_create" || mode === "suggested_update") {
    return toolResult(false, "Suggested automation review cards are not available through the WeChat gateway. Ask the user to confirm, then call create or update.");
  }
  const codexHome = context.codexHome ?? defaultCodexHome();
  const automationDbPath = context.automationDbPath ?? path.join(codexHome, "sqlite", "codex-dev.db");
  const automationsDir = context.automationsDir ?? path.join(codexHome, "automations");
  fs.mkdirSync(path.dirname(automationDbPath), { recursive: true });
  fs.mkdirSync(automationsDir, { recursive: true });
  const db = new DatabaseSync(automationDbPath);
  try {
    ensureAutomationTables(db);
    if (mode === "list") return listAutomations(db, automationsDir, context.threadId);
    if (mode === "create") return createAutomation(db, automationsDir, args, context);
    if (mode === "view") return viewAutomation(db, automationsDir, context.threadId, stringArg(args.id));
    if (mode === "delete") return deleteAutomation(db, automationsDir, context.threadId, stringArg(args.id));
    if (mode === "update") return updateAutomation(db, automationsDir, args, context);
    return toolResult(false, `Unsupported automation_update mode: ${mode}.`);
  } finally {
    db.close();
  }
}

function createAutomation(
  db: DatabaseSync,
  automationsDir: string,
  args: JsonObject,
  context: AutomationToolContext,
): ToolCallResult {
  const nowMs = context.nowMs ?? Date.now();
  const name = stringArg(args.name) || "ClawBot automation";
  const prompt = stringArg(args.prompt);
  const rrule = stringArg(args.rrule);
  const kind = normalizeKind(stringArg(args.kind));
  if (!prompt || !rrule) return toolResult(false, "automation_update create requires prompt and rrule.");
  const id = uniqueAutomationId(automationsDir);
  const status = normalizeStatus(stringArg(args.status));
  const targetThreadId = kind === "heartbeat" ? context.threadId : undefined;
  const cwds = normalizeCwds(args.cwds);
  const row = {
    id,
    name,
    prompt,
    status,
    nextRunAt: nextRunAt(rrule, nowMs),
    rrule,
    cwds: kind === "cron" ? JSON.stringify(cwds) : "[]",
    model: stringArg(args.model),
    reasoningEffort: stringArg(args.reasoningEffort),
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  writeAutomationToml(automationsDir, {
    ...row,
    kind,
    targetThreadId,
    executionEnvironment: stringArg(args.executionEnvironment),
    localEnvironmentConfigPath: nullableStringArg(args.localEnvironmentConfigPath),
  });
  insertAutomationRow(db, row);
  return toolResult(true, `Created Codex ${kind} automation "${name}" (${id}).`, id);
}

function updateAutomation(
  db: DatabaseSync,
  automationsDir: string,
  args: JsonObject,
  context: AutomationToolContext,
): ToolCallResult {
  const id = stringArg(args.id);
  if (!id) return toolResult(false, "automation_update update requires id.");
  const existing = automationRow(db, id);
  if (!existing) return toolResult(false, `Automation not found: ${id}.`);
  if (!automationBelongsToThread(automationsDir, id, context.threadId)) {
    return toolResult(false, `Automation not found for this thread: ${id}.`);
  }
  const nowMs = context.nowMs ?? Date.now();
  const name = stringArg(args.name) || existing.name;
  const prompt = stringArg(args.prompt) || existing.prompt;
  const rrule = stringArg(args.rrule) || existing.rrule;
  const status = normalizeStatus(stringArg(args.status) || existing.status);
  const kind = normalizeKind(stringArg(args.kind) || readTomlValue(automationsDir, id, "kind"));
  const row = {
    id,
    name,
    prompt,
    status,
    nextRunAt: nextRunAt(rrule, nowMs),
    rrule,
    cwds: existing.cwds,
    model: stringArg(args.model) ?? existing.model,
    reasoningEffort: stringArg(args.reasoningEffort) ?? existing.reasoning_effort,
    createdAt: existing.created_at,
    updatedAt: nowMs,
  };
  writeAutomationToml(automationsDir, {
    ...row,
    kind,
    targetThreadId: kind === "heartbeat" ? context.threadId : undefined,
    executionEnvironment: stringArg(args.executionEnvironment) || readTomlValue(automationsDir, id, "execution_environment"),
    localEnvironmentConfigPath: nullableStringArg(args.localEnvironmentConfigPath) ?? readTomlValue(automationsDir, id, "local_environment_config_path"),
  });
  db.prepare(
    "update automations set name=?, prompt=?, status=?, next_run_at=?, cwds=?, rrule=?, model=?, reasoning_effort=?, updated_at=? where id=?",
  ).run(
    row.name,
    row.prompt,
    row.status,
    row.nextRunAt,
    row.cwds,
    row.rrule,
    row.model ?? null,
    row.reasoningEffort ?? null,
    row.updatedAt,
    id,
  );
  return toolResult(true, `Updated Codex automation "${name}" (${id}).`, id);
}

function viewAutomation(db: DatabaseSync, automationsDir: string, threadId: string, id: string | undefined): ToolCallResult {
  if (!id) return toolResult(false, "automation_update view requires id.");
  const existing = automationRow(db, id);
  if (!existing) return toolResult(false, `Automation not found: ${id}.`);
  if (!automationBelongsToThread(automationsDir, id, threadId)) {
    return toolResult(false, `Automation not found for this thread: ${id}.`);
  }
  return toolResult(true, `Automation ${id}: ${existing.name}, status ${existing.status}.`, id);
}

function deleteAutomation(db: DatabaseSync, automationsDir: string, threadId: string, id: string | undefined): ToolCallResult {
  if (!id) return toolResult(false, "automation_update delete requires id.");
  const existing = automationRow(db, id);
  if (!existing) return toolResult(false, `Automation not found: ${id}.`);
  if (!automationBelongsToThread(automationsDir, id, threadId)) {
    return toolResult(false, `Automation not found for this thread: ${id}.`);
  }
  db.exec("begin immediate");
  try {
    db.prepare("delete from automation_runs where automation_id=?").run(id);
    db.prepare("delete from automations where id=?").run(id);
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
  fs.rmSync(path.join(automationsDir, id), { recursive: true, force: true });
  return toolResult(true, `Deleted Codex automation "${existing.name}" (${id}).`, id);
}

function listAutomations(db: DatabaseSync, automationsDir: string, threadId: string): ToolCallResult {
  const rows = db.prepare("select * from automations order by created_at asc").all() as any[];
  const related = rows
    .map((row) => ({
      ...row,
      kind: normalizeKind(readTomlValue(automationsDir, row.id, "kind")),
      targetThreadId: readTomlValue(automationsDir, row.id, "target_thread_id"),
    }))
    .filter((row) => row.kind !== "heartbeat" || row.targetThreadId === threadId);
  if (related.length === 0) return toolResult(true, "No Codex automations are registered for this thread.");
  const activeCount = related.filter((row) => row.status === "ACTIVE").length;
  const lines = [
    `Found ${related.length} Codex automation(s) for this thread; ${activeCount} active.`,
    ...related.map((row) => {
      const nextRun = typeof row.next_run_at === "number" ? new Date(row.next_run_at).toISOString() : "none";
      return `- ${row.id}: ${row.name}; status ${row.status}; next_run_at ${nextRun}; rrule ${row.rrule}`;
    }),
  ];
  return toolResult(true, lines.join("\n"));
}

function insertAutomationRow(
  db: DatabaseSync,
  row: {
    id: string;
    name: string;
    prompt: string;
    status: string;
    nextRunAt: number;
    rrule: string;
    cwds: string;
    model?: string;
    reasoningEffort?: string;
    createdAt: number;
    updatedAt: number;
  },
): void {
  db.prepare(
    "insert into automations(id, name, prompt, status, next_run_at, last_run_at, cwds, rrule, model, reasoning_effort, created_at, updated_at) values(?, ?, ?, ?, ?, null, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.name,
    row.prompt,
    row.status,
    row.nextRunAt,
    row.cwds,
    row.rrule,
    row.model ?? null,
    row.reasoningEffort ?? null,
    row.createdAt,
    row.updatedAt,
  );
}

function automationRow(db: DatabaseSync, id: string): any | undefined {
  return db.prepare("select * from automations where id=?").get(id);
}

function automationBelongsToThread(automationsDir: string, id: string, threadId: string): boolean {
  const kind = normalizeKind(readTomlValue(automationsDir, id, "kind"));
  if (kind !== "heartbeat") return true;
  return readTomlValue(automationsDir, id, "target_thread_id") === threadId;
}

function ensureAutomationTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists automations (
      id text primary key,
      name text not null,
      prompt text not null,
      status text not null default 'ACTIVE',
      next_run_at integer,
      last_run_at integer,
      cwds text not null default '[]',
      rrule text not null default 'FREQ=HOURLY;INTERVAL=24;BYMINUTE=0',
      model text,
      reasoning_effort text,
      created_at integer not null,
      updated_at integer not null
    );
    create table if not exists automation_runs (
      thread_id text primary key,
      automation_id text not null,
      status text not null,
      read_at integer,
      thread_title text,
      source_cwd text,
      inbox_title text,
      inbox_summary text,
      created_at integer not null,
      updated_at integer not null,
      archived_user_message text,
      archived_assistant_message text,
      archived_reason text
    );
    create table if not exists inbox_items (
      id text primary key,
      title text,
      description text,
      thread_id text,
      read_at integer,
      created_at integer
    );
  `);
}

function writeAutomationToml(
  automationsDir: string,
  automation: {
    id: string;
    kind: "heartbeat" | "cron";
    name: string;
    prompt: string;
    status: string;
    rrule: string;
    targetThreadId?: string;
    cwds: string;
    model?: string;
    reasoningEffort?: string;
    executionEnvironment?: string;
    localEnvironmentConfigPath?: string | null;
    createdAt: number;
    updatedAt: number;
  },
): void {
  const dir = path.join(automationsDir, automation.id);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    "version = 1",
    `id = ${tomlString(automation.id)}`,
    `kind = ${tomlString(automation.kind)}`,
    `name = ${tomlString(automation.name)}`,
    `prompt = ${tomlString(automation.prompt)}`,
    `status = ${tomlString(automation.status)}`,
    `rrule = ${tomlString(automation.rrule)}`,
  ];
  if (automation.kind === "heartbeat" && automation.targetThreadId) {
    lines.push(`target_thread_id = ${tomlString(automation.targetThreadId)}`);
  }
  if (automation.kind === "cron") {
    lines.push(`cwds = ${tomlString(automation.cwds)}`);
    if (automation.model) lines.push(`model = ${tomlString(automation.model)}`);
    if (automation.reasoningEffort) lines.push(`reasoning_effort = ${tomlString(automation.reasoningEffort)}`);
    if (automation.executionEnvironment) lines.push(`execution_environment = ${tomlString(automation.executionEnvironment)}`);
    if (automation.localEnvironmentConfigPath !== undefined) {
      lines.push(
        automation.localEnvironmentConfigPath === null
          ? "local_environment_config_path = null"
          : `local_environment_config_path = ${tomlString(automation.localEnvironmentConfigPath)}`,
      );
    }
  }
  lines.push(`created_at = ${automation.createdAt}`, `updated_at = ${automation.updatedAt}`, "");
  fs.writeFileSync(path.join(dir, "automation.toml"), lines.join("\n"), "utf8");
}

function readTomlValue(automationsDir: string, id: string, key: string): string | undefined {
  const file = path.join(automationsDir, id, "automation.toml");
  if (!fs.existsSync(file)) return undefined;
  const pattern = new RegExp(`^${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`, "m");
  const match = fs.readFileSync(file, "utf8").match(pattern);
  return match ? unescapeTomlString(match[1]) : undefined;
}

function findStateDbPath(codexHome = defaultCodexHome()): string | undefined {
  const preferred = path.join(codexHome, "state_5.sqlite");
  if (fs.existsSync(preferred)) return preferred;
  if (!fs.existsSync(codexHome)) return undefined;
  const candidates = fs
    .readdirSync(codexHome)
    .filter((name) => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(b.match(/\d+/)?.[0] ?? 0) - Number(a.match(/\d+/)?.[0] ?? 0));
  return candidates[0] ? path.join(codexHome, candidates[0]) : undefined;
}

function uniqueAutomationId(automationsDir: string): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = `clawgw-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    if (!fs.existsSync(path.join(automationsDir, id))) return id;
  }
  throw new Error("Unable to create a unique automation id.");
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

function normalizeKind(value: string | undefined): "heartbeat" | "cron" {
  return value === "cron" ? "cron" : "heartbeat";
}

function normalizeStatus(value: string | undefined): string {
  return value === "PAUSED" ? "PAUSED" : "ACTIVE";
}

function normalizeCwds(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  return [];
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function nullableStringArg(value: unknown): string | null | undefined {
  if (value === null) return null;
  return stringArg(value);
}

function toolResult(success: boolean, text: string, automationId?: string): ToolCallResult {
  return { success, contentItems: [{ type: "inputText", text }], ...(automationId ? { automationId } : {}) };
}

function tomlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

function unescapeTomlString(value: string): string {
  return value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}
