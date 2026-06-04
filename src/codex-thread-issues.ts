import fs from "node:fs/promises";

const defaultTailBytes = 256 * 1024;

export interface CodexThreadIssueRecord {
  event?: string;
  ts?: string;
  accountId?: string;
  threadId?: string;
  oldThreadId?: string;
  newThreadId?: string;
  serverName?: string;
  status?: string;
  message?: string;
  error?: string;
  action?: string;
}

export async function loadRecentCodexThreadIssues(logFile: string, limit = 5, tailBytes = defaultTailBytes): Promise<CodexThreadIssueRecord[]> {
  let content: string;
  try {
    content = await readLogTail(logFile, Math.max(1024, tailBytes));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const issues: CodexThreadIssueRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = parseLogLine(line);
    const issue = record ? codexThreadIssueFromLogRecord(record) : undefined;
    if (issue) issues.push(issue);
  }
  return issues.slice(-Math.max(1, limit)).reverse();
}

export function formatCodexThreadIssueLines(issues: CodexThreadIssueRecord[]): string[] {
  if (issues.length === 0) return [];
  return [
    `Codex thread issues: recent=${issues.length}`,
    ...issues.map((issue) => {
      const event = issue.event ?? "codex_thread_resume_failed_fallback";
      const accountId = issue.accountId ?? "-";
      const threadId = issue.oldThreadId ?? issue.threadId ?? "-";
      const newThread = issue.newThreadId ? ` new_thread=${issue.newThreadId}` : "";
      const at = issue.ts ?? "-";
      return `- ${event}: account=${accountId} thread=${threadId}${newThread} at=${at} detail=${codexThreadIssueDetail(issue)}`;
    }),
  ];
}

function codexThreadIssueFromLogRecord(record: Record<string, unknown>): CodexThreadIssueRecord | undefined {
  const event = stringValue(record.event);
  if (
    event !== "codex_thread_resume_failed_fallback" &&
    event !== "codex_thread_resume_fallback_recovered" &&
    event !== "codex_thread_mcp_unhealthy"
  ) {
    return undefined;
  }
  return {
    event,
    ts: stringValue(record.ts),
    accountId: stringValue(record.accountId),
    threadId: stringValue(record.threadId),
    oldThreadId: stringValue(record.oldThreadId),
    newThreadId: stringValue(record.newThreadId),
    serverName: stringValue(record.serverName),
    status: stringValue(record.status),
    message: stringValue(record.message),
    error: stringValue(record.error),
    action: stringValue(record.action),
  };
}

function codexThreadIssueDetail(issue: CodexThreadIssueRecord): string {
  const parts: string[] = [];
  if (issue.serverName) parts.push(`server=${compactOneLine(issue.serverName)}`);
  if (issue.status) parts.push(`status=${compactOneLine(issue.status)}`);
  if (issue.message) parts.push(`message=${compactOneLine(issue.message)}`);
  if (issue.error) parts.push(`error=${compactOneLine(issue.error)}`);
  if (issue.action) parts.push(`action=${compactOneLine(issue.action)}`);
  return parts.join(" ") || "-";
}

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

function compactOneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim() || "-";
}
