import fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { buildHeartbeatPrompt, claimWechatHeartbeatRun, findUnsentWechatHeartbeatRuns } from "./automation-runner.js";
import { loadAutomationStatus } from "./automation-status.js";
import { acquireRuntimeLock, clearRuntimeState, writeRuntimeState } from "./background.js";
import { GatewayCodexRunner } from "./codex-runner.js";
import { handleCommand } from "./commands.js";
import { isUsableContextToken, latestContextToken } from "./context-token.js";
import {
  deliverCompletedTurnIfNeeded,
  displayMessageFromCompletedTurn,
  extractCompletedTurns,
  findLatestCompletedTurn,
  findSessionFile,
} from "./session-monitor.js";
import { GatewayStore } from "./store.js";
import { splitForWeChat } from "./text.js";
import { startTypingIndicator } from "./typing.js";
import type { AccountRecord, DeliveryState, GatewayConfig, PendingAutomationDeliveryRecord, SessionRecord, WeixinMessage } from "./types.js";
import { extractPeerId, extractText, isWeixinAuthExpiredError, WeixinClient } from "./weixin.js";

interface AutomationDeliveryContext {
  automationId: string;
  runAtMs?: number;
}

interface ContextDeliveryTarget {
  peerId: string;
  contextToken?: string;
}

type RuntimeWeixinClient = Pick<WeixinClient, "getUpdates" | "sendText" | "sendTyping">;

export function appServerStreamingDeliveryEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(?:0|false|no)$/i.test(env.CLAWGW_APP_SERVER_STREAMING_DELIVERY ?? "");
}

export function formatAppServerStreamingDeliveryLine(env: NodeJS.ProcessEnv = process.env): string {
  if (appServerStreamingDeliveryEnabledFromEnv(env)) {
    return "App Server streaming delivery: enabled; rollback=CLAWGW_APP_SERVER_STREAMING_DELIVERY=0";
  }
  return "App Server streaming delivery: disabled; fallback=final reply only";
}

export interface GatewayRuntimeDeps {
  store?: GatewayStore;
  codex?: GatewayCodexRunner;
  createClient?: (config: GatewayConfig, account?: AccountRecord) => RuntimeWeixinClient;
}

export class GatewayRuntime {
  private readonly store: GatewayStore;
  private readonly codex: GatewayCodexRunner;
  private readonly createClient: (config: GatewayConfig, account?: AccountRecord) => RuntimeWeixinClient;
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly automationNoTargetLogKeys = new Set<string>();
  private readonly automationReplacedThreadLogKeys = new Set<string>();
  private running = false;

  constructor(deps: GatewayRuntimeDeps = {}) {
    this.store = deps.store ?? new GatewayStore();
    this.codex = deps.codex ?? new GatewayCodexRunner();
    this.createClient = deps.createClient ?? ((config, account) => new WeixinClient(config, account));
  }

  async start(): Promise<void> {
    const runtimeLock = await acquireRuntimeLock();
    try {
      await this.store.init();
      const config = await this.store.loadConfig();
      const allAccounts = await this.store.listAccounts();
      const expiredAccounts = allAccounts.filter((account) => account.authStatus === "expired");
      const accounts = allAccounts.filter((account) => account.enabled && account.authStatus !== "expired");
      if (accounts.length === 0) {
        const suffix = expiredAccounts.length > 0 ? " Configured account(s) are expired; run `clawgw login` to scan again." : "";
        throw new Error(`No active ClawBot accounts configured. Run \`clawgw login\` first.${suffix}`);
      }
      await clearStaleInFlightSessions(this.store, accounts);
      this.running = true;
      await writeRuntimeState({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        script: process.argv[1] ?? "",
        cwd: process.cwd(),
      });
      await this.store.log("gateway_start", { accounts: accounts.length, workspace: config.codex.workspacePath });
      console.log(`clawgw running with ${accounts.length} account(s).`);
      if (expiredAccounts.length > 0) console.log(`Skipped ${expiredAccounts.length} expired account(s). Run \`clawgw login\` to refresh.`);
      console.log(`Codex workspace: ${config.codex.workspacePath}`);
      await Promise.all(
        accounts.flatMap((account) => [this.runAccount(config, account), this.runSessionMonitor(config, account), this.runAutomationBridge(config, account)]),
      );
    } finally {
      await clearRuntimeState(process.pid);
      await runtimeLock.release();
    }
  }

  async stopAccount(accountId: string): Promise<boolean> {
    this.abortControllers.get(accountId)?.abort();
    return this.codex.stop(accountId);
  }

  private async runAccount(_initialConfig: GatewayConfig, initialAccount: AccountRecord): Promise<void> {
    let account = initialAccount;
    while (this.running) {
      try {
        const config = await this.store.loadConfig();
        const client = this.createClient(config, account);
        const updates = await client.getUpdates();
        if (updates.get_updates_buf !== undefined) {
          account = { ...account, authStatus: "ok", getUpdatesBuf: updates.get_updates_buf, lastSeenAt: new Date().toISOString() };
          await this.store.updateAccount(account);
        }
        for (const message of updates.msgs ?? []) {
          await this.handleMessage(config, account, message);
        }
        await sleep(Math.max(500, updates.longpolling_timeout_ms ?? 1500));
      } catch (error) {
        if (isWeixinAuthExpiredError(error)) {
          await this.expireAccount(account, (error as Error).message);
          return;
        }
        await this.store.log("account_loop_error", {
          accountId: account.accountId,
          error: (error as Error).message,
        });
        console.error(`[${account.label}] ${String((error as Error).message)}`);
        await sleep(5000);
      }
    }
  }

  private async runSessionMonitor(_initialConfig: GatewayConfig, initialAccount: AccountRecord): Promise<void> {
    let account = initialAccount;
    while (this.running) {
      try {
        const config = await this.store.loadConfig();
        const latestAccount = (await this.store.listAccounts()).find((candidate) => candidate.accountId === account.accountId);
        if (!latestAccount?.enabled || latestAccount.authStatus === "expired") return;
        account = latestAccount;
        const session = await this.store.getSession(account.accountId);
        if (!session.sessionId || session.inFlightSince) {
          await sleep(5000);
          continue;
        }
        const sessionFile = await findSessionFile(config.codex.codexHome, session.sessionId);
        if (!sessionFile) {
          await sleep(5000);
          continue;
        }
        const turns = extractCompletedTurns(await fs.readFile(sessionFile, "utf8"));
        const didBaseline = await this.store.baselineDeliveredTurns(
          account.accountId,
          session.sessionId,
          turns.map((turn) => turn.turnId),
          latestCompletedTurnTimestamp(turns),
        );
        if (didBaseline) {
          await this.store.log("session_monitor_baseline", {
            accountId: account.accountId,
            sessionId: session.sessionId,
            turns: turns.length,
          });
          await sleep(5000);
          continue;
        }
        const client = this.createClient(config, account);
        for (const turn of turns) {
          await deliverCompletedTurnIfNeeded({
            store: this.store,
            accountId: account.accountId,
            sessionId: session.sessionId,
            turn,
            sendText: (peerId, text, contextToken) => this.reply(client, peerId, text, contextToken),
          });
        }
      } catch (error) {
        if (isWeixinAuthExpiredError(error)) {
          await this.expireAccount(account, (error as Error).message);
          return;
        }
        if (isIlinkContextSendError(error)) await this.clearContextTokensAfterSendFailure(account.accountId, error);
        await this.store.log("session_monitor_error", {
          accountId: account.accountId,
          error: (error as Error).message,
        });
      }
      await sleep(5000);
    }
  }

  private async runAutomationBridge(_initialConfig: GatewayConfig, initialAccount: AccountRecord): Promise<void> {
    let account = initialAccount;
    while (this.running) {
      try {
        const config = await this.store.loadConfig();
        if (config.codex.runner !== "app-server") {
          await sleep(5000);
          continue;
        }
        const latestAccount = (await this.store.listAccounts()).find((candidate) => candidate.accountId === account.accountId);
        if (!latestAccount?.enabled || latestAccount.authStatus === "expired") return;
        account = latestAccount;
        const processed = await this.processAutomationBridgeRuns(config, account);
        if (processed === 0) {
          await sleep(5000);
          continue;
        }
      } catch (error) {
        if (isWeixinAuthExpiredError(error)) {
          await this.expireAccount(account, (error as Error).message);
          return;
        }
        await this.store.log("automation_bridge_error", {
          accountId: account.accountId,
          error: (error as Error).message,
        });
      }
      await sleep(5000);
    }
  }

  async processAutomationBridgeRuns(config: GatewayConfig, account: AccountRecord): Promise<number> {
    const session = await this.store.getSession(account.accountId);
    if (!session.threadId || session.inFlightSince || this.abortControllers.has(account.accountId)) return 0;
    const deliveryState = await this.store.loadDeliveryState();
    await this.logReplacedThreadAutomationSkips(config, account, session, deliveryState);

    const runs = await findUnsentWechatHeartbeatRuns({
      config,
      accounts: [account],
      sessions: { [account.accountId]: session },
      deliveryState,
    });
    let processed = 0;
    for (const run of runs) {
      const latestSession = await this.store.getSession(account.accountId);
      if (latestSession.inFlightSince || this.abortControllers.has(account.accountId)) break;
      const target = await this.latestContextTargetForAccount(account.accountId);
      if (!target) {
        if (!this.automationNoTargetLogKeys.has(run.key)) {
          this.automationNoTargetLogKeys.add(run.key);
          await this.store.log("automation_bridge_no_target", {
            accountId: account.accountId,
            automationId: run.automationId,
            runAtMs: run.runAtMs,
            reason: "stale_or_missing_context_token",
          });
        }
        break;
      }
      this.automationNoTargetLogKeys.delete(run.key);
      const claim = await claimWechatHeartbeatRun(config, run);
      if (!claim.claimed) {
        await this.store.log("automation_bridge_claim_skipped", {
          accountId: account.accountId,
          automationId: run.automationId,
          runAtMs: run.runAtMs,
        });
        continue;
      }
      const client = this.createClient(config, account);
      await this.store.log("automation_bridge_turn_start", {
        accountId: account.accountId,
        automationId: run.automationId,
        runAtMs: run.runAtMs,
        nextRunAtMs: claim.nextRunAtMs,
      });
      try {
        await this.runCodexTurn(config, account, client, target.peerId, buildHeartbeatPrompt(run), target.contextToken, {
          automationId: run.automationId,
          runAtMs: run.runAtMs,
        });
        const handledSession = await this.store.getSession(account.accountId);
        await this.store.markAutomationRunHandled({
          accountId: account.accountId,
          automationId: run.automationId,
          runAtMs: run.runAtMs,
          sessionId: handledSession.sessionId,
        });
      } catch (error) {
        await this.store.log("automation_bridge_turn_failed", {
          accountId: account.accountId,
          automationId: run.automationId,
          runAtMs: run.runAtMs,
          error: (error as Error).message,
        });
        throw error;
      }
      const completedSession = await this.store.getSession(account.accountId);
      await this.store.log("automation_bridge_turn_done", {
        accountId: account.accountId,
        automationId: run.automationId,
        runAtMs: run.runAtMs,
        sessionId: completedSession.sessionId,
      });
      processed += 1;
    }
    return processed;
  }

  private async logReplacedThreadAutomationSkips(
    config: GatewayConfig,
    account: AccountRecord,
    session: SessionRecord,
    deliveryState: DeliveryState,
  ): Promise<void> {
    if (!session.threadId || !session.replacedThreadIds?.length) return;
    const summary = await loadAutomationStatus({
      config,
      accounts: [account],
      sessions: { [account.accountId]: session },
      deliveryState,
      contextTokens: {},
    });
    const accountStatus = summary.accounts.find((item) => item.accountId === account.accountId);
    for (const automation of accountStatus?.replacedThreadAutomations ?? []) {
      if (automation.status !== "ACTIVE") continue;
      const key = `${account.accountId}:${automation.id}:${automation.targetThreadId ?? "-"}:${session.threadId}`;
      if (this.automationReplacedThreadLogKeys.has(key)) continue;
      this.automationReplacedThreadLogKeys.add(key);
      await this.store.log("automation_bridge_replaced_thread_skipped", {
        accountId: account.accountId,
        automationId: automation.id,
        oldThreadId: automation.targetThreadId,
        currentThreadId: session.threadId,
        reason: "target_thread_replaced",
        action: "recreate_or_rebind_automation",
      });
    }
  }

  private async handleMessage(config: GatewayConfig, account: AccountRecord, message: WeixinMessage): Promise<void> {
    const text = extractText(message);
    const peerId = extractPeerId(message);
    if (message.context_token) {
      await this.store.saveContextToken(account.accountId, peerId, message.context_token);
    }
    if (!text) return;
    const client = this.createClient(config, account);
    const contextToken = message.context_token;
    if (contextToken && !(await this.flushPendingAutomationDeliveries(account, client, peerId, contextToken))) return;
    const session = await this.store.getSession(account.accountId);

    const command = await handleCommand({
      text,
      accountLabel: account.label,
      config,
      session,
    });
    if (command) {
      if (command.kind === "reset") await this.store.resetSession(account.accountId);
      if (command.kind === "stop") await this.stopAccount(account.accountId);
      if (command.kind === "reply" && command.session) await this.store.saveSession(command.session);
      await this.reply(client, peerId, command.text, contextToken);
      return;
    }

    if (this.abortControllers.has(account.accountId)) {
      await this.handleIntervention(account, client, peerId, text, contextToken);
      return;
    }

    this.startCodexTurn(config, account, client, peerId, text, contextToken);
  }

  private startCodexTurn(
    config: GatewayConfig,
    account: AccountRecord,
    client: RuntimeWeixinClient,
    peerId: string,
    text: string,
    contextToken?: string,
  ): void {
    void this.runCodexTurn(config, account, client, peerId, text, contextToken).catch((error: Error) => {
      void this.handleBackgroundTurnError(account, error);
    });
  }

  private async handleBackgroundTurnError(account: AccountRecord, error: Error): Promise<void> {
    if (isWeixinAuthExpiredError(error)) {
      await this.expireAccount(account, error.message);
      return;
    }
    await this.store.log("codex_turn_background_error", { accountId: account.accountId, error: error.message });
  }

  private async handleIntervention(
    account: AccountRecord,
    client: RuntimeWeixinClient,
    peerId: string,
    text: string,
    contextToken?: string,
  ): Promise<void> {
    const trimmed = text.trim();
    if (/^(?:\u505c\u6b62|\u53d6\u6d88|stop|cancel)$/i.test(trimmed)) {
      await this.stopAccount(account.accountId);
      await this.reply(client, peerId, "\u5df2\u505c\u6b62\u5f53\u524d\u4efb\u52a1\u3002", contextToken);
      return;
    }
    if (await this.trySteer(account.accountId, trimmed)) return;
    const session = await this.store.getSession(account.accountId);
    session.pendingNotes = [...(session.pendingNotes ?? []), trimmed];
    await this.store.saveSession(session);
  }

  private async runCodexTurn(
    config: GatewayConfig,
    account: AccountRecord,
    client: RuntimeWeixinClient,
    peerId: string,
    text: string,
    contextToken?: string,
    automationDelivery?: AutomationDeliveryContext,
  ): Promise<void> {
    const abort = new AbortController();
    this.abortControllers.set(account.accountId, abort);
    let session = await this.store.getSession(account.accountId);
    let threadResumeFailure: { threadId: string; error: string } | undefined;
    session.inFlightSince = new Date().toISOString();
    await this.store.saveSession(session);
    await this.store.log("codex_turn_start", { accountId: account.accountId, hasSession: Boolean(session.sessionId) });
    const canSendTyping = !(automationDelivery && !contextToken);
    const typing = await startTypingIndicator({
      send: async (active) => {
        if (!canSendTyping) return;
        await client.sendTyping(peerId, active, contextToken);
      },
      onError: (error) => {
        void this.store.log("typing_error", { accountId: account.accountId, error: error.message });
      },
    });

    try {
      const onAgentMessage = appServerStreamingDeliveryEnabledFromEnv()
        ? async (message: { text: string; turnId?: string; itemId?: string }) => {
            const displayText = displayMessageFromCompletedTurn(message.text);
            if (!displayText) return;
            const delivered = await this.deliverOrDeferAutomation({
              account,
              client,
              peerId,
              text: displayText,
              contextToken,
              automationDelivery,
              sessionId: session.sessionId,
              turnId: message.turnId,
            });
            if (!delivered) return;
            await this.store.log("codex_agent_message_delivered", {
              accountId: account.accountId,
              turnId: message.turnId,
              itemId: message.itemId,
            });
          }
        : undefined;
      const output = await this.codex.run({
        accountId: account.accountId,
        text: buildPrompt(text, account, hasExistingCodexContext(config, session)),
        session,
        config,
        signal: abort.signal,
        onThreadReady: async (thread) => {
          const latestSession = await this.store.getSession(account.accountId);
          const didReplaceThread = Boolean(threadResumeFailure && thread.threadId !== threadResumeFailure.threadId);
          session = {
            ...latestSession,
            sessionId: thread.sessionId ?? latestSession.sessionId ?? session.sessionId,
            threadId: thread.threadId,
            replacedThreadIds: didReplaceThread && threadResumeFailure
              ? rememberReplacedThreadIds(latestSession.replacedThreadIds ?? session.replacedThreadIds, threadResumeFailure.threadId)
              : latestSession.replacedThreadIds ?? session.replacedThreadIds,
            inFlightSince: latestSession.inFlightSince ?? session.inFlightSince,
          };
          await this.store.saveSession(session);
          if (didReplaceThread && threadResumeFailure) {
            await this.store.log("codex_thread_resume_fallback_recovered", {
              accountId: account.accountId,
              oldThreadId: threadResumeFailure.threadId,
              newThreadId: thread.threadId,
              error: threadResumeFailure.error,
              action: "start_fresh_thread",
            });
            threadResumeFailure = undefined;
          }
        },
        onThreadResumeFailed: async (event) => {
          threadResumeFailure = { threadId: event.threadId, error: event.error };
          await this.store.log("codex_thread_resume_failed_fallback", {
            accountId: account.accountId,
            threadId: event.threadId,
            error: event.error,
            action: "start_fresh_thread",
          });
        },
        onThreadMcpStatus: async (status) => {
          await this.store.log("codex_thread_mcp_unhealthy", {
            accountId: account.accountId,
            threadId: status.threadId,
            serverName: status.serverName,
            status: status.status,
            ...(status.message ? { message: status.message } : {}),
            action: status.action,
          });
        },
        ...(onAgentMessage ? { onAgentMessage } : {}),
      });
      const latestSession = await this.store.getSession(account.accountId);
      const sessionId = output.sessionId ?? latestSession.sessionId ?? session.sessionId;
      const completedTurn = output.turnId ? undefined : await this.findCompletedTurnForOutput(config, sessionId, output.text);
      const deliveredTurnId = output.turnId ?? completedTurn?.turnId;
      session = {
        ...latestSession,
        sessionId,
        threadId: output.threadId ?? latestSession.threadId ?? session.threadId,
        inFlightSince: latestSession.inFlightSince ?? session.inFlightSince,
      };
      await this.store.saveSession(session);
      const outputText = displayMessageFromCompletedTurn(output.text);
      const finalAlreadyStreamed =
        output.streamedFinalMessageCount !== undefined
          ? output.streamedFinalMessageCount > 0
          : (output.streamedMessageCount ?? 0) > 0;
      if (!finalAlreadyStreamed && outputText) {
        await this.deliverOrDeferAutomation({
          account,
          client,
          peerId,
          text: outputText,
          contextToken,
          automationDelivery,
          sessionId: session.sessionId,
          turnId: deliveredTurnId,
        });
      }
      await this.markTurnDelivered(account.accountId, session.sessionId, deliveredTurnId);
      const afterDeliverySession = await this.store.getSession(account.accountId);
      session = {
        ...afterDeliverySession,
        sessionId,
        threadId: output.threadId ?? afterDeliverySession.threadId ?? session.threadId,
        inFlightSince: undefined,
      };
      await this.store.saveSession(session);
      await this.store.log("codex_turn_done", { accountId: account.accountId, sessionId: session.sessionId, turnId: deliveredTurnId });

    const pending = session.pendingNotes ?? [];
      if (pending.length > 0) {
        session.pendingNotes = [];
        await this.store.saveSession(session);
        await this.runCodexTurn(config, account, client, peerId, pending.join("\n"), contextToken);
      }
    } catch (error) {
      const latestSession = await this.store.getSession(account.accountId);
      session = {
        ...latestSession,
        inFlightSince: undefined,
      };
      await this.store.saveSession(session);
      await this.store.log("codex_turn_error", { accountId: account.accountId, error: (error as Error).message });
      if (isWeixinAuthExpiredError(error)) throw error;
      if (isIlinkContextSendError(error)) await this.clearContextTokensAfterSendFailure(account.accountId, error);
      if (isStoppedTurn(error, abort.signal)) {
        await this.store.log("codex_turn_stopped", { accountId: account.accountId });
        return;
      }
      await this.reply(client, peerId, `Codex failed: ${(error as Error).message}`, contextToken);
    } finally {
      await typing.stop();
      this.abortControllers.delete(account.accountId);
    }
  }

  private async expireAccount(account: AccountRecord, reason: string): Promise<void> {
    await this.store.markAccountExpired(account.accountId, reason);
    await this.store.log("account_auth_expired", { accountId: account.accountId, reason });
    console.error(`[${account.label}] WeChat login expired. Run \`clawgw login\` to scan again. Codex session is preserved.`);
  }

  private async trySteer(accountId: string, text: string): Promise<boolean> {
    const codex = this.codex as GatewayCodexRunner & { steer?: (accountId: string, text: string) => Promise<boolean> };
    if (typeof codex.steer !== "function") return false;
    try {
      const steered = await codex.steer(accountId, text);
      if (steered) {
        await this.tryLog("codex_turn_steer", { accountId });
        return true;
      }
      await this.tryLog("codex_turn_steer_failed_fallback", { accountId, reason: "not_accepted" });
      return false;
    } catch (error) {
      await this.tryLog("codex_turn_steer_failed_fallback", {
        accountId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async tryLog(event: string, data: Record<string, unknown>): Promise<void> {
    const store = this.store as GatewayStore & { log?: (event: string, data: Record<string, unknown>) => Promise<void> };
    if (typeof store.log === "function") await store.log(event, data);
  }

  private async reply(client: RuntimeWeixinClient, peerId: string, text: string, contextToken?: string): Promise<void> {
    for (const chunk of splitForWeChat(text)) {
      await client.sendText(peerId, chunk, contextToken);
    }
  }

  private async markTurnDelivered(accountId: string, sessionId?: string, turnId?: string): Promise<void> {
    const store = this.store as GatewayStore & {
      markTurnDelivered?: (accountId: string, sessionId: string | undefined, turnId: string | undefined) => Promise<void>;
    };
    if (typeof store.markTurnDelivered === "function") await store.markTurnDelivered(accountId, sessionId, turnId);
  }

  private async latestContextTargetForAccount(accountId: string): Promise<ContextDeliveryTarget | undefined> {
    const latest = latestContextToken(await this.store.loadContextTokens(), accountId);
    if (!latest) return undefined;
    return isUsableContextToken(latest)
      ? { peerId: latest.peerId, contextToken: latest.contextToken }
      : {
          peerId: latest.peerId,
          contextToken: undefined,
        };
  }

  private async deliverOrDeferAutomation(input: {
    account: AccountRecord;
    client: RuntimeWeixinClient;
    peerId: string;
    text: string;
    contextToken?: string;
    automationDelivery?: AutomationDeliveryContext;
    sessionId?: string;
    turnId?: string;
  }): Promise<boolean> {
    if (input.automationDelivery && !input.contextToken) {
      await this.store.upsertPendingAutomationDelivery({
        accountId: input.account.accountId,
        automationId: input.automationDelivery.automationId,
        message: input.text,
        runAtMs: input.automationDelivery.runAtMs,
        sessionId: input.sessionId,
        turnId: input.turnId,
        reason: "stale_or_missing_context_token",
      });
      await this.store.log("automation_delivery_deferred", {
        accountId: input.account.accountId,
        automationId: input.automationDelivery.automationId,
        runAtMs: input.automationDelivery.runAtMs,
        turnId: input.turnId,
        reason: "stale_or_missing_context_token",
      });
      return false;
    }
    try {
      await this.reply(input.client, input.peerId, input.text, input.contextToken);
      return true;
    } catch (error) {
      if (!input.automationDelivery || !isIlinkContextSendError(error)) throw error;
      await this.clearContextTokensAfterSendFailure(input.account.accountId, error);
      await this.store.upsertPendingAutomationDelivery({
        accountId: input.account.accountId,
        automationId: input.automationDelivery.automationId,
        message: input.text,
        runAtMs: input.automationDelivery.runAtMs,
        sessionId: input.sessionId,
        turnId: input.turnId,
        reason: "send_failed",
      });
      await this.store.log("automation_delivery_deferred", {
        accountId: input.account.accountId,
        automationId: input.automationDelivery.automationId,
        runAtMs: input.automationDelivery.runAtMs,
        turnId: input.turnId,
      });
      return false;
    }
  }

  private async flushPendingAutomationDeliveries(
    account: AccountRecord,
    client: RuntimeWeixinClient,
    peerId: string,
    contextToken: string,
  ): Promise<boolean> {
    const store = this.store as GatewayStore & {
      listPendingAutomationDeliveries?: GatewayStore["listPendingAutomationDeliveries"];
      claimPendingAutomationDelivery?: GatewayStore["claimPendingAutomationDelivery"];
      removePendingAutomationDelivery?: GatewayStore["removePendingAutomationDelivery"];
      isPendingAutomationDeliveryClaimCurrent?: GatewayStore["isPendingAutomationDeliveryClaimCurrent"];
      completePendingAutomationDeliveryClaim?: GatewayStore["completePendingAutomationDeliveryClaim"];
      restorePendingAutomationDeliveryIfAbsent?: GatewayStore["restorePendingAutomationDeliveryIfAbsent"];
    };
    if (typeof store.listPendingAutomationDeliveries !== "function" || typeof store.claimPendingAutomationDelivery !== "function") return true;
    const pending = await store.listPendingAutomationDeliveries(account.accountId);
    const latestPending = latestPendingAutomationDelivery(pending);
    for (const superseded of pending.filter((item) => item !== latestPending)) {
      const removed =
        typeof store.removePendingAutomationDelivery === "function"
          ? await store.removePendingAutomationDelivery(account.accountId, superseded.automationId, superseded.updatedAt)
          : false;
      await this.store.log("automation_delivery_flush_stale", {
        accountId: account.accountId,
        automationId: superseded.automationId,
        runAtMs: superseded.runAtMs,
        pendingUpdatedAt: superseded.updatedAt,
        phase: "superseded_by_latest",
        removed,
      });
    }
    for (const listedDelivery of latestPending ? [latestPending] : []) {
      const delivery = await store.claimPendingAutomationDelivery(
        account.accountId,
        listedDelivery.automationId,
        listedDelivery.updatedAt,
      );
      if (!delivery) {
        await this.store.log("automation_delivery_flush_stale", {
          accountId: account.accountId,
          automationId: listedDelivery.automationId,
          runAtMs: listedDelivery.runAtMs,
          pendingUpdatedAt: listedDelivery.updatedAt,
        });
        continue;
      }
      if (delivery.claimId && typeof store.isPendingAutomationDeliveryClaimCurrent === "function") {
        const isCurrent = await store.isPendingAutomationDeliveryClaimCurrent(
          account.accountId,
          delivery.automationId,
          delivery.claimId,
        );
        if (!isCurrent) {
          await this.store.log("automation_delivery_flush_stale", {
            accountId: account.accountId,
            automationId: delivery.automationId,
            runAtMs: delivery.runAtMs,
            pendingUpdatedAt: delivery.updatedAt,
            claimId: delivery.claimId,
            phase: "pre_send",
          });
          continue;
        }
      }
      try {
        await this.reply(client, peerId, delivery.message, contextToken);
        const completed =
          delivery.claimId && typeof store.completePendingAutomationDeliveryClaim === "function"
            ? await store.completePendingAutomationDeliveryClaim(account.accountId, delivery.automationId, delivery.claimId)
            : true;
        if (!completed) {
          await this.store.log("automation_delivery_flush_stale", {
            accountId: account.accountId,
            automationId: delivery.automationId,
            runAtMs: delivery.runAtMs,
            pendingUpdatedAt: delivery.updatedAt,
            claimId: delivery.claimId,
            phase: "complete",
          });
          continue;
        }
        await this.store.log("automation_delivery_flushed", {
          accountId: account.accountId,
          automationId: delivery.automationId,
          runAtMs: delivery.runAtMs,
          claimId: delivery.claimId,
        });
      } catch (error) {
        if (isIlinkContextSendError(error)) await this.clearContextTokensAfterSendFailure(account.accountId, error);
        const restored =
          typeof store.restorePendingAutomationDeliveryIfAbsent === "function"
            ? await store.restorePendingAutomationDeliveryIfAbsent(account.accountId, delivery)
            : false;
        await this.store.log("automation_delivery_flush_failed", {
          accountId: account.accountId,
          automationId: delivery.automationId,
          error: (error as Error).message,
          restored,
        });
        return false;
      }
    }
    return true;
  }

  private async clearContextTokensAfterSendFailure(accountId: string, error: unknown): Promise<void> {
    await this.store.clearContextTokensForAccount(accountId);
    await this.store.log("context_tokens_cleared", {
      accountId,
      reason: (error as Error).message,
    });
  }

  private async findCompletedTurnForOutput(
    config: GatewayConfig,
    sessionId: string | undefined,
    outputText: string,
  ): Promise<{ turnId: string } | undefined> {
    if (!sessionId) return undefined;
    try {
      return await findLatestCompletedTurn(config.codex.codexHome, sessionId, outputText);
    } catch (error) {
      await this.store.log("codex_turn_lookup_error", {
        sessionId,
        error: (error as Error).message,
      });
      return undefined;
    }
  }
}

export async function clearStaleInFlightSessions(
  store: Pick<GatewayStore, "getSession" | "saveSession" | "log">,
  accounts: Array<Pick<AccountRecord, "accountId">>,
): Promise<number> {
  let cleared = 0;
  for (const account of accounts) {
    const session = await store.getSession(account.accountId);
    if (!session.inFlightSince) continue;
    await store.saveSession({ ...session, inFlightSince: undefined });
    cleared += 1;
  }
  if (cleared > 0) await store.log("stale_inflight_cleared", { accounts: cleared });
  return cleared;
}

function isStoppedTurn(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && /stopped|aborted|abort/i.test(error.message));
}

function isIlinkContextSendError(error: unknown): boolean {
  return error instanceof Error && /iLink sendmessage returned -2/i.test(error.message);
}

function hasExistingCodexContext(config: GatewayConfig, session: { sessionId?: string; threadId?: string }): boolean {
  if (config.codex.runner === "app-server") return Boolean(session.threadId);
  return Boolean(session.sessionId);
}

function buildPrompt(text: string, account: AccountRecord, hasExistingContext?: boolean): string {
  if (hasExistingContext) return text;
  return [
    "This is a long-lived Codex thread triggered from ClawBot WeChat.",
    `WeChat account: ${account.label}`,
    "Treat this thread as the persistent working context for this WeChat account.",
    "",
    text,
  ].join("\n");
}

function rememberReplacedThreadIds(existing: string[] | undefined, threadId: string): string[] {
  return [threadId, ...(existing ?? []).filter((id) => id && id !== threadId)].slice(0, 5);
}

function latestPendingAutomationDelivery(
  pending: PendingAutomationDeliveryRecord[],
): PendingAutomationDeliveryRecord | undefined {
  return [...pending].sort(comparePendingAutomationDeliveryForLatest)[0];
}

function comparePendingAutomationDeliveryForLatest(
  a: PendingAutomationDeliveryRecord,
  b: PendingAutomationDeliveryRecord,
): number {
  const runDiff = finiteNumber(b.runAtMs) - finiteNumber(a.runAtMs);
  if (runDiff !== 0) return runDiff;
  return finiteNumber(Date.parse(b.updatedAt)) - finiteNumber(Date.parse(a.updatedAt));
}

function finiteNumber(value: number | undefined): number {
  return Number.isFinite(value) ? value! : Number.NEGATIVE_INFINITY;
}

function latestCompletedTurnTimestamp(turns: Array<{ timestamp?: string }>): string | undefined {
  let latest: string | undefined;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const turn of turns) {
    const ms = Date.parse(turn.timestamp ?? "");
    if (!Number.isFinite(ms) || ms < latestMs) continue;
    latestMs = ms;
    latest = turn.timestamp;
  }
  return latest;
}
