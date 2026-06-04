import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexExecSpec } from "./codex-command.js";
import { detectBestModel } from "./models.js";
import { ensureDir } from "./json-store.js";
import type { GatewayConfig, ModelChoice, PermissionMode, SessionRecord } from "./types.js";

export interface CodexRunInput {
  accountId: string;
  text: string;
  session: SessionRecord;
  config: GatewayConfig;
  signal?: AbortSignal;
  onThreadReady?: (thread: CodexThreadReady) => Promise<void>;
  onThreadResumeFailed?: (event: CodexThreadResumeFailed) => Promise<void>;
  onThreadMcpStatus?: (status: CodexThreadMcpStatus) => Promise<void>;
  onAgentMessage?: (message: CodexAgentMessage) => Promise<void>;
  onMcpToolCall?: (call: CodexMcpToolCall) => Promise<void>;
}

export interface CodexThreadReady {
  threadId: string;
  sessionId?: string;
}

export interface CodexThreadResumeFailed {
  threadId: string;
  error: string;
}

export interface CodexThreadMcpStatus {
  threadId: string;
  serverName: string;
  status: string;
  message?: string;
  action: "set_CLAWGW_THREAD_MCP_ENABLED_0";
}

export interface CodexRunOutput {
  text: string;
  sessionId?: string;
  threadId?: string;
  turnId?: string;
  streamedMessageCount?: number;
  streamedFinalMessageCount?: number;
  model: ModelChoice;
}

export interface CodexAgentMessage {
  text: string;
  turnId?: string;
  itemId?: string;
  phase?: "commentary" | "final_answer" | null;
}

export interface CodexMcpToolCall {
  threadId: string;
  turnId: string;
  itemId?: string;
  serverName?: string;
  toolName?: string;
  status?: string;
}

interface JsonEvent {
  type?: string;
  payload?: Record<string, unknown>;
}

export class CodexRunner {
  private children = new Map<string, ChildProcessWithoutNullStreams>();

  async run(input: CodexRunInput): Promise<CodexRunOutput> {
    const model = await this.resolveModel(input);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-"));
    const outputFile = path.join(tmpDir, "last-message.txt");
    const startedAt = Date.now();
    const args = buildCodexArgs(input, model, outputFile);
    const spec = codexExecSpec(args);
    const child = spawn(spec.command, spec.args, {
      cwd: input.config.codex.workspacePath,
      env: {
        ...process.env,
        CODEX_HOME: input.config.codex.codexHome,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.children.set(input.accountId, child);

    const onAbort = () => {
      child.kill(process.platform === "win32" ? undefined : "SIGTERM");
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const events: JsonEvent[] = [];
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim().startsWith("{")) continue;
        try {
          events.push(JSON.parse(line) as JsonEvent);
        } catch {
          // Ignore partial/event text that is not JSON.
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.end(input.text);

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => resolve(code));
    });
    input.signal?.removeEventListener("abort", onAbort);
    this.children.delete(input.accountId);

    if (input.signal?.aborted) {
      throw new Error("Codex task was stopped.");
    }
    if (exitCode !== 0) {
      throw new Error(trimForError(stderr || stdout || `codex exited with code ${exitCode}`));
    }

    const allEvents = parseJsonEvents(stdout);
    const text = await readOutput(outputFile, stdout);
    const eventSessionId = findSessionId(allEvents) ?? findSessionId(events);
    const turnId = findCompletedTurnId(allEvents) ?? findCompletedTurnId(events);
    const sessionId =
      eventSessionId ?? input.session.sessionId ?? (await findNewestSessionId(input.config.codex.codexHome, input.config.codex.workspacePath, startedAt));
    await fs.rm(tmpDir, { recursive: true, force: true });
    return { text, sessionId, turnId, model };
  }

  stop(accountId: string): boolean {
    const child = this.children.get(accountId);
    if (!child) return false;
    child.kill(process.platform === "win32" ? undefined : "SIGTERM");
    return true;
  }

  private async resolveModel(input: CodexRunInput): Promise<ModelChoice> {
    if (input.session.model) {
      return {
        model: input.session.model,
        reasoningEffort: input.session.reasoningEffort ?? input.config.codex.reasoningEffort,
        source: "config",
      };
    }
    return detectBestModel(input.config);
  }
}

export function buildCodexArgs(input: CodexRunInput, model: ModelChoice, outputFile: string): string[] {
  const execOnly = [
    "--json",
    "-C",
    input.config.codex.workspacePath,
    "--skip-git-repo-check",
    "-m",
    model.model,
    "-o",
    outputFile,
    ...permissionArgs(input.session.permissionMode ?? input.config.codex.permissionMode),
  ];
  const resumeOnly = [
    "--json",
    "--skip-git-repo-check",
    "-m",
    model.model,
    "-o",
    outputFile,
    ...resumePermissionArgs(input.session.permissionMode ?? input.config.codex.permissionMode),
  ];
  const common = input.session.sessionId ? resumeOnly : execOnly;
  if (model.reasoningEffort) {
    common.push("-c", `model_reasoning_effort="${model.reasoningEffort}"`);
  }
  if (input.config.codex.disableCodexMemories) {
    common.push("--disable", "memories");
  }
  if (input.session.sessionId) {
    return ["exec", "resume", ...common, input.session.sessionId, "-"];
  }
  return ["exec", ...common, "-"];
}

function permissionArgs(mode: PermissionMode): string[] {
  if (mode === "danger") return ["--dangerously-bypass-approvals-and-sandbox"];
  if (mode === "readonly") return ["-s", "read-only"];
  if (mode === "workspace") return ["-s", "workspace-write"];
  return ["-s", "workspace-write"];
}

function resumePermissionArgs(mode: PermissionMode): string[] {
  if (mode === "danger") return ["--dangerously-bypass-approvals-and-sandbox"];
  return [];
}

function findSessionId(events: JsonEvent[]): string | undefined {
  for (const event of events) {
    const id = event.payload?.id;
    if (event.type === "session_meta" && typeof id === "string") return id;
  }
  return undefined;
}

function findCompletedTurnId(events: JsonEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const id = event?.payload?.turn_id;
    if (event?.type === "event_msg" && event.payload?.type === "task_complete" && typeof id === "string") return id;
  }
  return undefined;
}

function parseJsonEvents(stdout: string): JsonEvent[] {
  const events: JsonEvent[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      events.push(JSON.parse(line) as JsonEvent);
    } catch {
      // Ignore non-event or partial lines.
    }
  }
  return events;
}

async function readOutput(file: string, stdout: string): Promise<string> {
  try {
    const text = await fs.readFile(file, "utf8");
    if (text.trim()) return text.trim();
  } catch {
    // Fall back to stdout parsing.
  }
  const lines = stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line?.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as JsonEvent;
      const text = event.payload?.text ?? event.payload?.message;
      if (typeof text === "string" && text.trim()) return text.trim();
    } catch {
      // Ignore.
    }
  }
  return "";
}

async function findNewestSessionId(codexHome: string, workspacePath: string, startedAt: number): Promise<string | undefined> {
  const sessionsDir = path.join(codexHome, "sessions");
  try {
    const files = await listFiles(sessionsDir);
    const candidates: Array<{ id: string; mtime: number }> = [];
    for (const file of files) {
      const stat = await fs.stat(file);
      if (stat.mtimeMs + 5000 < startedAt) continue;
      const first = (await fs.readFile(file, "utf8")).split(/\r?\n/, 1)[0];
      if (!first) continue;
      const meta = JSON.parse(first) as JsonEvent;
      const payload = meta.payload ?? {};
      if (typeof payload.id !== "string") continue;
      if (typeof payload.cwd === "string" && path.resolve(payload.cwd).toLowerCase() === path.resolve(workspacePath).toLowerCase()) {
        candidates.push({ id: payload.id, mtime: stat.mtimeMs });
      }
    }
    return candidates.sort((a, b) => b.mtime - a.mtime)[0]?.id;
  } catch {
    return undefined;
  }
}

async function listFiles(dir: string): Promise<string[]> {
  await ensureDir(dir);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
  }
  return files;
}

function trimForError(text: string): string {
  return text.trim().split(/\r?\n/).slice(-12).join("\n");
}
