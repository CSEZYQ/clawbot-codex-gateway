import fs from "node:fs/promises";

const defaultTailBytes = 256 * 1024;

export interface AutomationFailureRecord {
  event?: string;
  ts?: string;
  accountId?: string;
  automationId?: string;
  runAtMs?: number;
  reason?: string;
  turnId?: string;
  error?: string;
}

export interface AutomationFailureFormatOptions {
  currentAutomationIds?: ReadonlySet<string>;
}

export async function loadRecentAutomationFailures(logFile: string, limit = 5, tailBytes = defaultTailBytes): Promise<AutomationFailureRecord[]> {
  let content: string;
  try {
    content = await readLogTail(logFile, Math.max(1024, tailBytes));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const failures: AutomationFailureRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = parseLogLine(line);
    const failure = record ? automationIssueFromLogRecord(record) : undefined;
    if (failure) failures.push(failure);
  }
  return failures.slice(-Math.max(1, limit)).reverse();
}

function automationIssueFromLogRecord(record: Record<string, unknown>): AutomationFailureRecord | undefined {
  const event = stringValue(record.event);
  if (!event || !automationIssueEvents.has(event)) return undefined;
  return {
    event,
    ts: stringValue(record.ts),
    accountId: stringValue(record.accountId),
    automationId: stringValue(record.automationId),
    runAtMs: numberValue(record.runAtMs),
    reason: stringValue(record.reason),
    turnId: stringValue(record.turnId),
    error: stringValue(record.error),
  };
}

const automationIssueEvents = new Set([
  "automation_bridge_turn_failed",
  "automation_bridge_no_target",
  "automation_delivery_deferred",
  "automation_delivery_flush_failed",
]);

async function readLogTail(logFile: string, maxBytes: number): Promise<string> {
  const stat = await fs.stat(logFile);
  if (stat.size <= maxBytes) return fs.readFile(logFile, "utf8");
  const handle = await fs.open(logFile, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const position = stat.size - maxBytes;
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, position);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

export function formatAutomationFailureLines(
  failures: AutomationFailureRecord[],
  options: AutomationFailureFormatOptions = {},
): string[] {
  const visibleFailures = filterCurrentAutomationFailures(failures, options.currentAutomationIds);
  if (visibleFailures.length === 0) return [];
  return [
    `Automation delivery issues: recent=${visibleFailures.length}`,
    ...visibleFailures.map((failure) => {
      const automationId = failure.automationId ?? "-";
      const accountId = failure.accountId ?? "-";
      const runAt = typeof failure.runAtMs === "number" ? new Date(failure.runAtMs).toISOString() : "-";
      const at = failure.ts ?? "-";
      const event = failure.event ?? "automation_bridge_turn_failed";
      const detail = automationIssueDetail(failure);
      return `- ${event} ${automationId}: account=${accountId} run=${runAt} at=${at} detail=${detail}`;
    }),
  ];
}

function filterCurrentAutomationFailures(
  failures: AutomationFailureRecord[],
  currentAutomationIds?: ReadonlySet<string>,
): AutomationFailureRecord[] {
  if (!currentAutomationIds) return failures;
  return failures.filter((failure) => !failure.automationId || currentAutomationIds.has(failure.automationId));
}

function automationIssueDetail(failure: AutomationFailureRecord): string {
  if (failure.error) return `error=${compactOneLine(failure.error)}`;
  if (failure.reason) return `reason=${compactOneLine(failure.reason)}`;
  if (failure.turnId) return `turn=${compactOneLine(failure.turnId)}`;
  return "-";
}

function parseLogLine(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function compactOneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim() || "-";
}
