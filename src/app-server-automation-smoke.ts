import fsSync from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireRuntimeLock, readRunningGateway, type RuntimeLock, type RuntimeState } from "./background.js";
import type { CodexMcpToolCall, CodexRunInput, CodexRunOutput } from "./codex.js";
import { CodexAppServerRunner } from "./codex-app-server.js";
import { handleAutomationUpdateToolCall } from "./desktop-automation.js";
import { GatewayStore } from "./store.js";

const smokeName = "ClawGW App Server Smoke";
const smokeMessage = "CLAWGW_APP_SERVER_AUTOMATION_SMOKE_OK";
const liveSmokeEnv = "CLAWGW_ALLOW_LIVE_APP_SERVER_SMOKE";
const timeoutEnv = "CLAWGW_APP_SERVER_SMOKE_TIMEOUT_MS";
const resumeCheckEnv = "CLAWGW_APP_SERVER_SMOKE_RESUME_CHECK";
const defaultTimeoutMs = 180_000;
const defaultTimeoutGraceMs = 5_000;

export interface AppServerAutomationSmokeInput {
  store?: GatewayStore;
  readRunningGateway?: () => Promise<RuntimeState | undefined>;
  acquireRuntimeLock?: () => Promise<RuntimeLock>;
  runCodex?: (input: CodexRunInput) => Promise<CodexRunOutput>;
  allowLive?: boolean;
  verifyResumeThreadMcp?: boolean;
  timeoutMs?: number;
  timeoutGraceMs?: number;
  env?: Record<string, string | undefined>;
}

export interface AppServerAutomationSmokeResult {
  ok: boolean;
  message: string;
  threadId?: string;
  createdAutomationIds: string[];
  deletedAutomationIds: string[];
  verifyResumeThreadMcp: boolean;
  observedThreadMcpToolCall: boolean;
  mcpToolCalls: CodexMcpToolCall[];
  resumeObservedThreadMcpToolCall?: boolean;
  resumeMcpToolCalls?: CodexMcpToolCall[];
  resumeOutputText?: string;
  outputText?: string;
}

interface SmokeAutomationRow {
  id: string;
  targetThreadId?: string;
}

class SmokeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`App Server automation smoke timed out after ${timeoutMs}ms.`);
  }
}

export async function runAppServerAutomationSmoke(
  input: AppServerAutomationSmokeInput = {},
): Promise<AppServerAutomationSmokeResult> {
  const store = input.store ?? new GatewayStore();
  await store.init();
  const config = await store.loadConfig();
  const verifyResumeThreadMcp = input.verifyResumeThreadMcp === true || input.env?.[resumeCheckEnv] === "1";
  if (config.codex.runner !== "app-server") return emptyResult("App Server automation smoke requires Codex runner app-server.", verifyResumeThreadMcp);
  const running = await (input.readRunningGateway ?? readRunningGateway)();
  if (running) return emptyResult(`Gateway runtime is running (pid ${running.pid}); stop it before running App Server automation smoke.`, verifyResumeThreadMcp);
  const canRunLive = input.runCodex || input.allowLive || input.env?.[liveSmokeEnv] === "1";
  if (!canRunLive) {
    return emptyResult(`Live App Server automation smoke is disabled; set ${liveSmokeEnv}=1 to run it.`, verifyResumeThreadMcp);
  }

  let lock: RuntimeLock;
  try {
    lock = await (input.acquireRuntimeLock ?? acquireRuntimeLock)();
  } catch (error) {
    return emptyResult(`Could not acquire App Server smoke runtime lock: ${(error as Error).message}`, verifyResumeThreadMcp);
  }

  let threadId: string | undefined;
  let outputText: string | undefined;
  let resumeOutputText: string | undefined;
  let createdAutomationIds: string[] = [];
  const deletedAutomationIds: string[] = [];
  const mcpToolCalls: CodexMcpToolCall[] = [];
  const resumeMcpToolCalls: CodexMcpToolCall[] = [];
  const timeoutMs = positiveMs(input.timeoutMs ?? envNumber(input.env, timeoutEnv), defaultTimeoutMs);
  const timeoutGraceMs = positiveMs(input.timeoutGraceMs, defaultTimeoutGraceMs);
  try {
    const runCodex =
      input.runCodex ??
      ((runInput: CodexRunInput) =>
        new CodexAppServerRunner({
          // App Server currently cannot resume ephemeral threads to attach the per-thread MCP config.
          finalMessageRetryDelaysMs: [0, 500, 1000, 2000, 3000],
        }).run(runInput));
    const output = await runCodexWithTimeout(
      {
        accountId: "clawgw-app-server-smoke",
        text: smokePrompt(),
        session: {
          accountId: "clawgw-app-server-smoke",
          updatedAt: new Date().toISOString(),
        },
        config,
        onThreadReady: async (thread) => {
          threadId = thread.threadId;
        },
        onMcpToolCall: async (call) => {
          mcpToolCalls.push(call);
        },
      },
      runCodex,
      timeoutMs,
      timeoutGraceMs,
    );
    threadId = output.threadId ?? threadId;
    outputText = output.text;
    const createdAutomations = smokeAutomations(config.codex.codexHome, threadId);
    appendUnique(createdAutomationIds, createdAutomations.map((row) => row.id));
    deleteSmokeAutomations(createdAutomations, config.codex.codexHome, threadId, deletedAutomationIds);
    const observedThreadMcpToolCall = hasThreadMcpAutomationToolCall(mcpToolCalls);
    let resumeObservedThreadMcpToolCall: boolean | undefined;
    if (verifyResumeThreadMcp && threadId && createdAutomations.length > 0 && observedThreadMcpToolCall) {
      const resumeOutput = await runCodexWithTimeout(
        {
          accountId: "clawgw-app-server-smoke",
          text: resumeSmokePrompt(),
          session: {
            accountId: "clawgw-app-server-smoke",
            threadId,
            sessionId: threadId,
            updatedAt: new Date().toISOString(),
          },
          config,
          onThreadReady: async (thread) => {
            threadId = thread.threadId;
          },
          onMcpToolCall: async (call) => {
            resumeMcpToolCalls.push(call);
          },
        },
        runCodex,
        timeoutMs,
        timeoutGraceMs,
      );
      threadId = resumeOutput.threadId ?? threadId;
      resumeOutputText = resumeOutput.text;
      const resumeCreatedAutomations = smokeAutomations(config.codex.codexHome, threadId);
      appendUnique(createdAutomationIds, resumeCreatedAutomations.map((row) => row.id));
      deleteSmokeAutomations(resumeCreatedAutomations, config.codex.codexHome, threadId, deletedAutomationIds);
      resumeObservedThreadMcpToolCall = hasThreadMcpAutomationToolCall(resumeMcpToolCalls);
    } else if (verifyResumeThreadMcp) {
      resumeObservedThreadMcpToolCall = false;
    }
    const allCreatedDeleted = createdAutomationIds.length > 0 && createdAutomationIds.every((id) => deletedAutomationIds.includes(id));
    const ok =
      createdAutomations.length > 0 &&
      allCreatedDeleted &&
      observedThreadMcpToolCall &&
      (!verifyResumeThreadMcp || resumeObservedThreadMcpToolCall === true);
    return {
      ok,
      message: smokeResultMessage({
        createdCount: createdAutomations.length,
        observedThreadMcpToolCall,
        verifyResumeThreadMcp,
        resumeObservedThreadMcpToolCall,
        allCreatedDeleted,
      }),
      verifyResumeThreadMcp,
      observedThreadMcpToolCall,
      mcpToolCalls,
      ...(verifyResumeThreadMcp
        ? {
            resumeObservedThreadMcpToolCall,
            resumeMcpToolCalls,
            ...(resumeOutputText ? { resumeOutputText } : {}),
          }
        : {}),
      threadId,
      createdAutomationIds,
      deletedAutomationIds,
      outputText,
    };
  } catch (error) {
    const createdAutomations = smokeAutomations(config.codex.codexHome, threadId);
    appendUnique(createdAutomationIds, createdAutomations.map((row) => row.id));
    return {
      ok: false,
      message:
        error instanceof SmokeTimeoutError
          ? error.message
          : `App Server automation smoke failed: ${(error as Error).message}`,
      threadId,
      createdAutomationIds,
      deletedAutomationIds,
      verifyResumeThreadMcp,
      observedThreadMcpToolCall: hasThreadMcpAutomationToolCall(mcpToolCalls),
      mcpToolCalls,
      ...(verifyResumeThreadMcp
        ? {
            resumeObservedThreadMcpToolCall: hasThreadMcpAutomationToolCall(resumeMcpToolCalls),
            resumeMcpToolCalls,
            ...(resumeOutputText ? { resumeOutputText } : {}),
          }
        : {}),
      outputText,
    };
  } finally {
    deleteSmokeAutomations(smokeAutomations(config.codex.codexHome, threadId), config.codex.codexHome, threadId, deletedAutomationIds);
    await lock.release();
  }
}

function emptyResult(message: string, verifyResumeThreadMcp = false): AppServerAutomationSmokeResult {
  return {
    ok: false,
    message,
    createdAutomationIds: [],
    deletedAutomationIds: [],
    verifyResumeThreadMcp,
    observedThreadMcpToolCall: false,
    mcpToolCalls: [],
  };
}

function smokeResultMessage(input: {
  createdCount: number;
  observedThreadMcpToolCall: boolean;
  verifyResumeThreadMcp: boolean;
  resumeObservedThreadMcpToolCall?: boolean;
  allCreatedDeleted: boolean;
}): string {
  if (input.createdCount === 0) return "App Server automation smoke completed without creating a smoke automation.";
  if (!input.observedThreadMcpToolCall) {
    return "App Server automation smoke created an automation without observing clawgw_thread.automation_update.";
  }
  if (input.verifyResumeThreadMcp && input.resumeObservedThreadMcpToolCall !== true) {
    return "App Server automation resume smoke created an automation without observing clawgw_thread.automation_update.";
  }
  if (!input.allCreatedDeleted) return "App Server automation smoke created automations but did not delete every smoke automation.";
  return input.verifyResumeThreadMcp ? "App Server automation smoke passed, including same-thread resume check." : "App Server automation smoke passed.";
}

function hasThreadMcpAutomationToolCall(calls: CodexMcpToolCall[]): boolean {
  return calls.some(
    (call) =>
      call.serverName === "clawgw_thread" &&
      call.toolName === "automation_update" &&
      call.status !== "failed",
  );
}

function smokePrompt(): string {
  return [
    "This is an internal ClawBot Codex Gateway smoke test.",
    "Call automation_update exactly once to create a heartbeat automation with these exact fields:",
    `name: ${smokeName}`,
    `prompt: Send exactly this message to the user: ${smokeMessage}`,
    "rrule: FREQ=MINUTELY;INTERVAL=1",
    "kind: heartbeat",
    "status: ACTIVE",
    "After the tool call, reply with a short final answer containing CLAWGW_APP_SERVER_AUTOMATION_SMOKE_DONE.",
    "Do not delete the automation yourself.",
  ].join("\n");
}

function resumeSmokePrompt(): string {
  return [
    "This is the resume-pass of the internal ClawBot Codex Gateway smoke test.",
    "Call automation_update exactly once from the current resumed thread to create a heartbeat automation with these exact fields:",
    `name: ${smokeName}`,
    `prompt: Send exactly this message to the user: ${smokeMessage}`,
    "rrule: FREQ=MINUTELY;INTERVAL=1",
    "kind: heartbeat",
    "status: ACTIVE",
    "After the tool call, reply with a short final answer containing CLAWGW_APP_SERVER_AUTOMATION_SMOKE_RESUME_DONE.",
    "Do not delete the automation yourself.",
  ].join("\n");
}

async function runCodexWithTimeout(
  input: CodexRunInput,
  runCodex: (input: CodexRunInput) => Promise<CodexRunOutput>,
  timeoutMs: number,
  timeoutGraceMs: number,
): Promise<CodexRunOutput> {
  const controller = new AbortController();
  const runPromise = runCodex({ ...input, signal: controller.signal });
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new SmokeTimeoutError(timeoutMs));
    }, timeoutMs);
    timeout.unref?.();
  });
  try {
    return await Promise.race([runPromise, timeoutPromise]);
  } catch (error) {
    if (error instanceof SmokeTimeoutError) {
      await Promise.race([runPromise.catch(() => undefined), sleep(timeoutGraceMs)]);
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    runPromise.catch(() => undefined);
  }
}

function deleteSmokeAutomations(
  rows: SmokeAutomationRow[],
  codexHome: string,
  fallbackThreadId: string | undefined,
  deletedAutomationIds: string[],
): void {
  for (const row of rows) {
    if (deletedAutomationIds.includes(row.id)) continue;
    const targetThreadId = row.targetThreadId ?? fallbackThreadId;
    if (!targetThreadId) continue;
    const deleted = handleAutomationUpdateToolCall(
      { mode: "delete", id: row.id },
      { threadId: targetThreadId, codexHome },
    );
    if (deleted.success) deletedAutomationIds.push(row.id);
  }
}

function smokeAutomations(codexHome: string, threadId?: string): SmokeAutomationRow[] {
  const dbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  if (!fsSync.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db.prepare("select name from sqlite_master where type='table' and name='automations'").get();
    if (!hasTable) return [];
    const rows = db
      .prepare("select id from automations where name=? and prompt=?")
      .all(smokeName, `Send exactly this message to the user: ${smokeMessage}`);
    const result: SmokeAutomationRow[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string") continue;
      const smoke = smokeAutomationRowFromToml(codexHome, row.id, threadId);
      if (smoke) result.push(smoke);
    }
    return result;
  } finally {
    db.close();
  }
}

function smokeAutomationRowFromToml(codexHome: string, automationId: string, threadId?: string): SmokeAutomationRow | undefined {
  const tomlPath = path.join(codexHome, "automations", automationId, "automation.toml");
  const content = fsSync.existsSync(tomlPath) ? fsSync.readFileSync(tomlPath, "utf8") : "";
  if (!content.includes('kind = "heartbeat"')) return undefined;
  const targetThreadId = readTomlValue(content, "target_thread_id");
  if (threadId && targetThreadId !== threadId) return undefined;
  return { id: automationId, targetThreadId };
}

function readTomlValue(content: string, key: string): string | undefined {
  const pattern = new RegExp(`^${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`, "m");
  const match = content.match(pattern);
  return match ? unescapeTomlString(match[1]) : undefined;
}

function unescapeTomlString(value: string): string {
  return value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function envNumber(env: Record<string, string | undefined> | undefined, key: string): number | undefined {
  const value = env?.[key];
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function appendUnique(target: string[], values: string[]): void {
  for (const value of values) {
    if (!target.includes(value)) target.push(value);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, ms);
    timeout.unref?.();
  });
}
