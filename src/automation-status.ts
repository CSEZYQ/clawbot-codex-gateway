import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contextTokenMaxAgeMs, latestUsableContextToken } from "./context-token.js";
import type { AccountRecord, ContextTokenRecord, DeliveryState, GatewayConfig, PendingAutomationDeliveryRecord, SessionRecord } from "./types.js";

export interface AutomationStatusInput {
  config: GatewayConfig;
  accounts: AccountRecord[];
  sessions: Record<string, SessionRecord>;
  deliveryState: DeliveryState;
  contextTokens: Record<string, ContextTokenRecord>;
  nowMs?: number;
}

export interface AutomationStatusItem {
  id: string;
  name: string;
  status: string;
  kind?: string;
  targetThreadId?: string;
  nextRunAt?: number;
}

export interface AutomationStorageIssue {
  kind: "missing_toml" | "orphan_toml";
  id: string;
}

export interface AccountAutomationStatus {
  accountId: string;
  label: string;
  threadId?: string;
  replacedThreadIds?: string[];
  active: number;
  paused: number;
  pendingDeliveries: number;
  pendingDeliveryItems: PendingAutomationDeliveryRecord[];
  dueCount: number;
  freshContextToken: boolean;
  contextStatus: "fresh" | "expiring" | "missing" | "stale";
  contextUpdatedAt?: string;
  automations: AutomationStatusItem[];
  replacedThreadAutomations: AutomationStatusItem[];
}

export interface AutomationStatusSummary {
  total: {
    active: number;
    paused: number;
    pendingDeliveries: number;
    unbound: number;
    storageIssues: number;
  };
  accounts: AccountAutomationStatus[];
  unboundAutomations: AutomationStatusItem[];
  storageIssues: AutomationStorageIssue[];
}

interface AutomationRow {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  next_run_at?: unknown;
}

export async function loadAutomationStatus(input: AutomationStatusInput): Promise<AutomationStatusSummary> {
  const automationStorage = await readAutomationItems(input.config.codex.codexHome);
  const rows = automationStorage.items;
  const byThread = new Map<string, AutomationStatusItem[]>();
  const boundThreadIds = new Set(
    input.accounts
      .map((account) => input.sessions[account.accountId]?.threadId)
      .filter((threadId): threadId is string => Boolean(threadId)),
  );
  let unbound = 0;
  const unboundAutomations: AutomationStatusItem[] = [];
  for (const row of rows) {
    if (!row.targetThreadId || !boundThreadIds.has(row.targetThreadId)) {
      unbound += 1;
      unboundAutomations.push(row);
      continue;
    }
    byThread.set(row.targetThreadId, [...(byThread.get(row.targetThreadId) ?? []), row]);
  }

  const accounts = input.accounts.map((account) => {
    const session = input.sessions[account.accountId];
    const threadId = session?.threadId;
    const replacedThreadIds = session?.replacedThreadIds ?? [];
    const automations = threadId ? byThread.get(threadId) ?? [] : [];
    const replacedThreadAutomations = rows.filter((item) => item.targetThreadId && replacedThreadIds.includes(item.targetThreadId));
    const pendingDeliveryItems = Object.values(input.deliveryState.accounts[account.accountId]?.pendingAutomationDeliveries ?? {}).sort(
      (a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
    );
    const pendingDeliveries = pendingDeliveryItems.length;
    const active = automations.filter((item) => item.status === "ACTIVE").length;
    const paused = automations.filter((item) => item.status === "PAUSED").length;
    const latestContext = latestContextToken(input.contextTokens, account.accountId);
    const freshContextToken = Boolean(latestUsableContextToken(input.contextTokens, account.accountId, input.nowMs));
    const contextStatus = contextStatusFor(latestContext, freshContextToken, input.nowMs);
    return {
      accountId: account.accountId,
      label: account.label,
      threadId,
      replacedThreadIds,
      active,
      paused,
      pendingDeliveries,
      pendingDeliveryItems,
      dueCount: automations.filter((item) => item.status === "ACTIVE" && typeof item.nextRunAt === "number" && item.nextRunAt <= (input.nowMs ?? Date.now())).length,
      freshContextToken,
      contextStatus,
      contextUpdatedAt: latestContext?.updatedAt,
      automations,
      replacedThreadAutomations,
    };
  });

  return {
    total: {
      active: accounts.reduce((sum, item) => sum + item.active, 0),
      paused: accounts.reduce((sum, item) => sum + item.paused, 0),
      pendingDeliveries: accounts.reduce((sum, item) => sum + item.pendingDeliveries, 0),
      unbound,
      storageIssues: automationStorage.storageIssues.length,
    },
    accounts,
    unboundAutomations,
    storageIssues: automationStorage.storageIssues,
  };
}

const stalePendingClaimMs = 5 * 60 * 1000;

export function formatAutomationStatusLines(summary: AutomationStatusSummary, nowMs = Date.now()): string[] {
  const storageIssueCount = totalStorageIssueCount(summary);
  const lines = [
    `Automations: active=${summary.total.active} paused=${summary.total.paused} pending=${summary.total.pendingDeliveries} unbound=${summary.total.unbound} storage_issues=${storageIssueCount}`,
    automationReadinessLine(summary),
    ...automationWarningLines(summary, nowMs),
  ];
  for (const account of summary.accounts) {
    const contextStatus = account.contextStatus ?? (account.freshContextToken ? "fresh" : "missing");
    const needsDeliveryContext = account.active > 0 || account.pendingDeliveries > 0;
    lines.push(
      `- ${account.label}: active=${account.active} paused=${account.paused} pending=${account.pendingDeliveries} due=${account.dueCount} context=${formatContextStatus(contextStatus, account.contextUpdatedAt, needsDeliveryContext)} thread=${account.threadId ?? "-"}`,
    );
    for (const automation of account.automations) {
      lines.push(`  * ${automation.id}: ${automation.name}; status=${automation.status}; kind=${automation.kind ?? "-"}; next=${automation.nextRunAt ? new Date(automation.nextRunAt).toISOString() : "-"}`);
    }
    for (const automation of account.replacedThreadAutomations ?? []) {
      lines.push(`  * Replaced-thread automation: ${automation.id}: ${automation.name}; status=${automation.status}; kind=${automation.kind ?? "-"}; old_thread=${automation.targetThreadId ?? "-"}; current_thread=${account.threadId ?? "-"}`);
    }
    for (const pending of account.pendingDeliveryItems ?? []) {
      const claim = pending.claimId ? `; claim=${pending.claimId}; claimed=${pending.claimedAt ?? "-"}` : "";
      lines.push(`  * Pending delivery: ${pending.automationId}; reason=${pending.reason ?? "-"}; run=${typeof pending.runAtMs === "number" ? new Date(pending.runAtMs).toISOString() : "-"}; updated=${pending.updatedAt}; session=${pending.sessionId ?? "-"}; turn=${pending.turnId ?? "-"}${claim}`);
    }
  }
  for (const automation of summary.unboundAutomations ?? []) {
    lines.push(`Unbound automation: ${automation.id}: ${automation.name}; status=${automation.status}; kind=${automation.kind ?? "-"}; target=${automation.targetThreadId ?? "-"}; next=${automation.nextRunAt ? new Date(automation.nextRunAt).toISOString() : "-"}`);
  }
  return lines;
}

function automationReadinessLine(summary: AutomationStatusSummary): string {
  const missingTargetAccounts = deliveryMissingTargetAccounts(summary).length;
  if (missingTargetAccounts > 0) {
    return `Automation readiness: blocked - active automations or pending backfill exist but ${missingTargetAccounts} account(s) have no cached WeChat target`;
  }
  const storageIssueCount = totalStorageIssueCount(summary);
  if (storageIssueCount > 0) {
    return `Automation readiness: attention - Desktop automation storage has ${storageIssueCount} issue(s)`;
  }
  const waitingDeliveryAccounts = deliveryWaitingAccounts(summary).length;
  if (waitingDeliveryAccounts > 0) {
    if (summary.total.active > 0) {
      return `Automation readiness: waiting - ${waitingDeliveryAccounts} account(s) can run due automations, but WeChat delivery waits for a fresh context_token`;
    }
    return `Automation readiness: waiting - ${waitingDeliveryAccounts} account(s) have pending backfill waiting for a fresh context_token`;
  }
  if (summary.total.active === 0) {
    if (summary.total.pendingDeliveries > 0) return "Automation readiness: ready - pending backfill has usable context_token";
    return "Automation readiness: idle - no active automations";
  }
  const expiringContextAccounts = deliveryRelevantAccounts(summary).filter((account) => account.contextStatus === "expiring").length;
  if (expiringContextAccounts > 0) {
    return `Automation readiness: ready - ${expiringContextAccounts} account(s) should refresh context_token soon`;
  }
  return "Automation readiness: ready - active automations have usable context_token";
}

function totalStorageIssueCount(summary: AutomationStatusSummary): number {
  return summary.total.storageIssues ?? summary.storageIssues?.length ?? 0;
}

function automationWarningLines(summary: AutomationStatusSummary, nowMs: number): string[] {
  const lines: string[] = [];
  const missingTargetAccounts = deliveryMissingTargetAccounts(summary).length;
  if (missingTargetAccounts > 0) {
    lines.push(
      `Delivery warning: ${missingTargetAccounts} account(s) need a WeChat message before active push or pending backfill can reach WeChat`,
    );
  }
  const waitingDeliveryAccounts = deliveryWaitingAccounts(summary).length;
  if (waitingDeliveryAccounts > 0) {
    lines.push(
      `Delivery waiting: ${waitingDeliveryAccounts} account(s) have cached WeChat targets but need a fresh context_token before push or backfill can reach WeChat`,
    );
  }
  if (summary.total.pendingDeliveries > 0) {
    const waitingPendingAccounts = pendingDeliveryAccounts(summary).filter(isContextNotFresh).length;
    if (waitingPendingAccounts > 0) {
      lines.push(
        `Pending backfill: ${summary.total.pendingDeliveries} latest automation result(s) waiting for a fresh WeChat context_token`,
      );
    } else {
      lines.push(`Pending backfill: ${summary.total.pendingDeliveries} latest automation result(s) ready to flush`);
    }
  }
  if (summary.total.unbound > 0) {
    lines.push(`Automation warning: ${summary.total.unbound} automation(s) are not bound to a WeChat thread`);
  }
  const replacedThreadAutomations = replacedThreadAutomationCount(summary);
  if (replacedThreadAutomations > 0) {
    lines.push(
      `Automation warning: ${replacedThreadAutomations} automation(s) still target replaced Codex thread(s); recreate or rebind them on the current WeChat thread`,
    );
  }
  const staleClaims = staleClaimedPendingDeliveries(summary, nowMs);
  if (staleClaims.length > 0) {
    lines.push(
      `Pending backfill warning: ${staleClaims.length} claimed delivery(ies) look stale; they will be retried on the next fresh WeChat message`,
    );
  }
  lines.push(...automationStorageWarningLines(summary.storageIssues ?? []));
  return lines;
}

function replacedThreadAutomationCount(summary: AutomationStatusSummary): number {
  return summary.accounts.reduce((sum, account) => sum + (account.replacedThreadAutomations?.length ?? 0), 0);
}

function staleClaimedPendingDeliveries(summary: AutomationStatusSummary, nowMs: number): PendingAutomationDeliveryRecord[] {
  return summary.accounts.flatMap((account) =>
    (account.pendingDeliveryItems ?? []).filter((pending) => {
      if (!pending.claimId || !pending.claimedAt) return false;
      const claimedAt = Date.parse(pending.claimedAt);
      return Number.isFinite(claimedAt) && nowMs - claimedAt >= stalePendingClaimMs;
    }),
  );
}

function automationStorageWarningLines(issues: AutomationStorageIssue[]): string[] {
  const missingToml = issues.filter((issue) => issue.kind === "missing_toml").map((issue) => issue.id);
  const orphanToml = issues.filter((issue) => issue.kind === "orphan_toml").map((issue) => issue.id);
  const lines: string[] = [];
  if (missingToml.length > 0) {
    lines.push(`Automation storage warning: ${missingToml.length} Desktop DB row(s) missing automation.toml: ${missingToml.join(", ")}`);
  }
  if (orphanToml.length > 0) {
    lines.push(`Automation storage warning: ${orphanToml.length} automation.toml file(s) have no Desktop DB row: ${orphanToml.join(", ")}`);
  }
  return lines;
}

function deliveryRelevantAccounts(summary: AutomationStatusSummary): AccountAutomationStatus[] {
  return summary.accounts.filter((account) => account.active > 0 || account.pendingDeliveries > 0);
}

function deliveryMissingTargetAccounts(summary: AutomationStatusSummary): AccountAutomationStatus[] {
  return deliveryRelevantAccounts(summary).filter((account) => account.contextStatus === "missing");
}

function deliveryWaitingAccounts(summary: AutomationStatusSummary): AccountAutomationStatus[] {
  return deliveryRelevantAccounts(summary).filter((account) => account.contextStatus === "stale");
}

function pendingDeliveryAccounts(summary: AutomationStatusSummary): AccountAutomationStatus[] {
  return summary.accounts.filter((account) => account.pendingDeliveries > 0);
}

function isContextNotFresh(account: AccountAutomationStatus): boolean {
  return account.contextStatus === "missing" || account.contextStatus === "stale";
}

function formatContextStatus(status: AccountAutomationStatus["contextStatus"], updatedAt?: string, needsDeliveryContext = true): string {
  const tokenWindow = formatContextTokenWindow(updatedAt);
  if (status === "fresh") return `fresh${tokenWindow}`;
  if (!needsDeliveryContext) return `${status}${tokenWindow}`;
  if (status === "expiring") {
    return `expiring${tokenWindow}; action=send a WeChat message soon to refresh context_token`;
  }
  return `${status}${tokenWindow}; action=send a WeChat message to refresh context_token`;
}

function formatContextTokenWindow(updatedAt?: string): string {
  if (!updatedAt) return "";
  const updatedAtMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedAtMs)) return ` last=${updatedAt}`;
  return ` last=${updatedAt} safe_until=${new Date(updatedAtMs + contextTokenMaxAgeMs).toISOString()}`;
}

async function readAutomationItems(codexHome: string): Promise<{ items: AutomationStatusItem[]; storageIssues: AutomationStorageIssue[] }> {
  const dbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  if (!fsSync.existsSync(dbPath)) return { items: [], storageIssues: [] };
  const automationsDir = path.join(codexHome, "automations");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db.prepare("select name from sqlite_master where type='table' and name='automations'").get();
    if (!hasTable) return { items: [], storageIssues: [] };
    const rows = db.prepare("select id, name, status, next_run_at from automations order by created_at asc").all() as AutomationRow[];
    const result: AutomationStatusItem[] = [];
    const rowIds = new Set<string>();
    const storageIssues: AutomationStorageIssue[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || typeof row.name !== "string" || typeof row.status !== "string") continue;
      rowIds.add(row.id);
      if (!(await automationTomlExists(automationsDir, row.id))) storageIssues.push({ kind: "missing_toml", id: row.id });
      const toml = await readAutomationToml(automationsDir, row.id);
      result.push({
        id: row.id,
        name: row.name,
        status: row.status,
        kind: toml.kind,
        targetThreadId: toml.targetThreadId,
        nextRunAt: typeof row.next_run_at === "number" ? row.next_run_at : undefined,
      });
    }
    storageIssues.push(...(await orphanAutomationTomlIssues(automationsDir, rowIds)));
    return { items: result, storageIssues };
  } finally {
    db.close();
  }
}

async function automationTomlExists(automationsDir: string, id: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(automationsDir, id, "automation.toml"));
    return stat.isFile();
  } catch {
    return false;
  }
}

async function orphanAutomationTomlIssues(automationsDir: string, rowIds: Set<string>): Promise<AutomationStorageIssue[]> {
  try {
    const entries = await fs.readdir(automationsDir, { withFileTypes: true });
    const issues: AutomationStorageIssue[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || rowIds.has(entry.name)) continue;
      if (await automationTomlExists(automationsDir, entry.name)) issues.push({ kind: "orphan_toml", id: entry.name });
    }
    return issues;
  } catch {
    return [];
  }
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

function latestContextToken(records: Record<string, ContextTokenRecord>, accountId: string): ContextTokenRecord | undefined {
  return Object.values(records)
    .filter((record) => record.accountId === accountId)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
}

function contextStatusFor(
  latestContext: ContextTokenRecord | undefined,
  freshContextToken: boolean,
  nowMs = Date.now(),
): AccountAutomationStatus["contextStatus"] {
  if (!freshContextToken) return latestContext ? "stale" : "missing";
  const updatedAt = Date.parse(latestContext?.updatedAt ?? "");
  if (!Number.isFinite(updatedAt)) return "fresh";
  const remainingMs = contextTokenMaxAgeMs - (nowMs - updatedAt);
  return remainingMs <= 60 * 60 * 1000 ? "expiring" : "fresh";
}
