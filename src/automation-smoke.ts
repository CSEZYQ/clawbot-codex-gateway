import fs from "node:fs/promises";
import { acquireRuntimeLock, readRunningGateway, type RuntimeLock, type RuntimeState } from "./background.js";
import type { CodexRunInput } from "./codex.js";
import { handleAutomationUpdateToolCall } from "./desktop-automation.js";
import { GatewayRuntime } from "./runtime.js";
import { GatewayStore } from "./store.js";
import type { AccountRecord, GatewayConfig, SessionRecord } from "./types.js";

export interface AutomationBridgeSmokeInput {
  store?: GatewayStore;
  peerId?: string;
  contextToken?: string;
  staleContextToken?: boolean;
  readRunningGateway?: () => Promise<RuntimeState | undefined>;
  acquireRuntimeLock?: () => Promise<RuntimeLock>;
}

export interface AutomationBridgeSmokeResult {
  ok: boolean;
  message: string;
  accountId?: string;
  automationId?: string;
  processed?: number;
  codexPromptIncludesHeartbeat?: boolean;
  sentTexts?: string[];
  typingStates?: boolean[];
  deferred?: boolean;
  pendingTexts?: string[];
}

interface RawFileBackup {
  path: string;
  existed: boolean;
  content?: string;
}

export async function runAutomationBridgeSmoke(input: AutomationBridgeSmokeInput = {}): Promise<AutomationBridgeSmokeResult> {
  const store = input.store ?? new GatewayStore();
  await store.init();
  const running = await (input.readRunningGateway ?? readRunningGateway)();
  if (running) {
    return {
      ok: false,
      message: `Gateway runtime is running (pid ${running.pid}); stop it before running isolated automation smoke.`,
    };
  }
  const config = await store.loadConfig();
  if (config.codex.runner !== "app-server") {
    return { ok: false, message: "Automation bridge smoke requires Codex runner app-server." };
  }
  const accounts = await store.listAccounts();
  const sessions = await store.loadSessions();
  const target = firstBoundActiveAccount(accounts, sessions);
  if (!target) {
    return { ok: false, message: "No active account with a bound Codex thread is available for automation smoke." };
  }
  let lock: RuntimeLock;
  try {
    lock = await (input.acquireRuntimeLock ?? acquireRuntimeLock)();
  } catch (error) {
    return { ok: false, message: `Could not acquire smoke runtime lock: ${(error as Error).message}` };
  }

  const contextBackup = await backupRawFile(store.paths.contextTokens);
  const deliveryBackup = await backupRawFile(store.paths.deliveryState);
  const peerId = input.peerId ?? "clawgw-smoke-peer";
  const contextToken = input.contextToken ?? "clawgw-smoke-context";
  let automationId: string | undefined;

  try {
    await store.saveContextToken(target.account.accountId, peerId, contextToken);
    if (input.staleContextToken) await makeContextTokenStale(store, target.account.accountId, peerId);
    const create = handleAutomationUpdateToolCall(
      {
        mode: "create",
        kind: "heartbeat",
        name: "ClawGW automation smoke",
        prompt: "Send exactly this message to the user: CLAWGW_AUTOMATION_SMOKE_OK",
        rrule: "FREQ=MINUTELY;INTERVAL=1",
        status: "ACTIVE",
      },
      {
        threadId: target.session.threadId!,
        codexHome: config.codex.codexHome,
        nowMs: Date.now() - 60_000,
      },
    );
    if (!create.success || !create.automationId) {
      return { ok: false, message: create.contentItems[0]?.text ?? "Failed to create smoke automation." };
    }
    automationId = create.automationId;

    const sentTexts: string[] = [];
    const typingStates: boolean[] = [];
    let codexPrompt = "";
    const runtime = new GatewayRuntime({
      store,
      codex: {
        run: async (runInput: CodexRunInput) => {
          codexPrompt = runInput.text;
          return {
            text: "CLAWGW_AUTOMATION_SMOKE_OK",
            sessionId: target.session.sessionId,
            threadId: target.session.threadId,
            turnId: "clawgw-smoke-turn",
            model: { model: "smoke", source: "fallback" },
          };
        },
        stop: () => false,
      } as never,
      createClient: () => ({
        getUpdates: async () => ({}),
        sendTyping: async (_peerId, active) => {
          typingStates.push(active);
        },
        sendText: async (_peerId, text) => {
          sentTexts.push(text);
        },
      }),
    });
    const processed = await runtime.processAutomationBridgeRuns(config, target.account);
    const pending = await store.listPendingAutomationDeliveries(target.account.accountId);
    const pendingTexts = pending.map((delivery) => delivery.message);
    const deferred = pendingTexts.includes("CLAWGW_AUTOMATION_SMOKE_OK");
    const success = input.staleContextToken
      ? processed === 1 && deferred && sentTexts.length === 0
      : processed === 1 && sentTexts.includes("CLAWGW_AUTOMATION_SMOKE_OK");
    return {
      ok: success,
      message: processed === 1 ? "Automation bridge smoke passed." : "Automation bridge smoke did not process the temporary automation.",
      accountId: target.account.accountId,
      automationId,
      processed,
      codexPromptIncludesHeartbeat: codexPrompt.includes("<heartbeat>") && codexPrompt.includes(automationId),
      sentTexts,
      typingStates,
      deferred,
      pendingTexts,
    };
  } finally {
    if (automationId) {
      handleAutomationUpdateToolCall(
        { mode: "delete", id: automationId },
        {
          threadId: target.session.threadId!,
          codexHome: config.codex.codexHome,
        },
      );
    }
    await restoreRawFile(deliveryBackup);
    await restoreRawFile(contextBackup);
    await lock.release();
  }
}

async function makeContextTokenStale(store: GatewayStore, accountId: string, peerId: string): Promise<void> {
  const records = await store.loadContextTokens();
  const key = `${accountId}:${peerId}`;
  const record = records[key];
  if (!record) return;
  records[key] = {
    ...record,
    updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
  };
  await fs.writeFile(store.paths.contextTokens, `${JSON.stringify(records, null, 2)}\n`, "utf8");
}

function firstBoundActiveAccount(
  accounts: AccountRecord[],
  sessions: Record<string, SessionRecord>,
): { account: AccountRecord; session: SessionRecord } | undefined {
  for (const account of accounts) {
    if (!account.enabled || account.authStatus === "expired") continue;
    const session = sessions[account.accountId];
    if (session?.threadId) return { account, session };
  }
  return undefined;
}

async function backupRawFile(filePath: string): Promise<RawFileBackup> {
  try {
    return { path: filePath, existed: true, content: await fs.readFile(filePath, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: filePath, existed: false };
    throw error;
  }
}

async function restoreRawFile(backup: RawFileBackup): Promise<void> {
  if (!backup.existed) {
    await fs.rm(backup.path, { force: true });
    return;
  }
  await fs.writeFile(backup.path, backup.content ?? "", "utf8");
}
