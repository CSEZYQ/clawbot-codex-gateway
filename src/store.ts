import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { defaultCodexHome, defaultWorkspacePath, statePaths, workspaceName } from "./paths.js";
import { appendJsonl, ensureDir, readJson, writeJson } from "./json-store.js";
import type {
  AccountRecord,
  CodexSettings,
  ContextTokenRecord,
  DeliveryState,
  GatewayConfig,
  PendingAutomationDeliveryRecord,
  PermissionMode,
  ReasoningEffort,
  SessionRecord,
} from "./types.js";
import { automationRunKey } from "./automation-runner.js";

const now = () => new Date().toISOString();

export class GatewayStore {
  readonly paths = statePaths();
  private deliveryStateQueue: Promise<void> = Promise.resolve();

  async init(): Promise<void> {
    await ensureDir(this.paths.base);
    await ensureDir(this.paths.logsDir);
    const config = await this.loadConfig();
    await ensureDir(config.codex.workspacePath);
    await this.ensureWorkspaceReadme(config.codex.workspacePath);
  }

  async loadConfig(): Promise<GatewayConfig> {
    const codexHome = defaultCodexHome();
    const defaults: GatewayConfig = {
      version: 1,
      baseUrl: "https://ilinkai.weixin.qq.com",
      endpointPrefix: "ilink/bot",
      botAgent: "ClawBotCodexGateway/0.1.0",
      codex: {
        codexHome,
        workspaceName,
        workspacePath: defaultWorkspacePath(codexHome),
        runner: "app-server",
        modelMode: "auto",
        speedTier: "standard",
        permissionMode: "review",
        disableCodexMemories: true,
      },
    };
    const config = await readJson<GatewayConfig>(this.paths.config, defaults);
    config.codex = normalizeCodexSettings(config.codex, defaults.codex);
    if (config.version !== 1) config.version = 1;
    await writeJson(this.paths.config, config);
    return config;
  }

  async saveConfig(config: GatewayConfig): Promise<void> {
    config.codex = normalizeCodexSettings(config.codex, {
      codexHome: defaultCodexHome(),
      workspaceName,
      workspacePath: defaultWorkspacePath(),
      runner: "app-server",
      modelMode: "auto",
      speedTier: "standard",
      permissionMode: "review",
      disableCodexMemories: true,
    });
    await writeJson(this.paths.config, config);
  }

  async listAccounts(): Promise<AccountRecord[]> {
    return readJson<AccountRecord[]>(this.paths.accounts, []);
  }

  async saveAccounts(accounts: AccountRecord[]): Promise<void> {
    await writeJson(this.paths.accounts, accounts);
  }

  async upsertAccount(input: {
    accountId: string;
    token: string;
    label?: string;
    baseUrl?: string;
  }): Promise<AccountRecord> {
    const accounts = await this.listAccounts();
    const existing = accounts.find((account) => account.accountId === input.accountId);
    const resetWeixinSync = !existing || existing.token !== input.token || existing.authStatus === "expired";
    const record: AccountRecord = {
      accountId: input.accountId,
      token: input.token,
      label: input.label || existing?.label || input.accountId,
      baseUrl: input.baseUrl || existing?.baseUrl,
      enabled: true,
      authStatus: "ok",
      getUpdatesBuf: resetWeixinSync ? undefined : existing?.getUpdatesBuf,
      createdAt: existing?.createdAt || now(),
      updatedAt: now(),
      lastSeenAt: existing?.lastSeenAt,
    };
    const next = accounts.filter((account) => account.accountId !== input.accountId);
    next.push(record);
    next.sort((a, b) => a.label.localeCompare(b.label));
    await this.saveAccounts(next);
    if (resetWeixinSync) await this.clearContextTokensForAccount(input.accountId);
    return record;
  }

  async updateAccount(record: AccountRecord): Promise<void> {
    const accounts = await this.listAccounts();
    const next = accounts.map((account) =>
      account.accountId === record.accountId ? { ...record, updatedAt: now() } : account,
    );
    await this.saveAccounts(next);
  }

  async loadSessions(): Promise<Record<string, SessionRecord>> {
    return readJson<Record<string, SessionRecord>>(this.paths.sessions, {});
  }

  async getSession(accountId: string): Promise<SessionRecord> {
    const sessions = await this.loadSessions();
    return (
      sessions[accountId] ?? {
        accountId,
        updatedAt: now(),
      }
    );
  }

  async saveSession(session: SessionRecord): Promise<void> {
    const sessions = await this.loadSessions();
    sessions[session.accountId] = { ...session, updatedAt: now() };
    await writeJson(this.paths.sessions, sessions);
  }

  async resetSession(accountId: string): Promise<void> {
    const sessions = await this.loadSessions();
    sessions[accountId] = { accountId, updatedAt: now() };
    await writeJson(this.paths.sessions, sessions);
  }

  async loadContextTokens(): Promise<Record<string, ContextTokenRecord>> {
    return readJson<Record<string, ContextTokenRecord>>(this.paths.contextTokens, {});
  }

  async saveContextToken(accountId: string, peerId: string, contextToken: string): Promise<void> {
    const records = await this.loadContextTokens();
    const key = `${accountId}:${peerId}`;
    records[key] = {
      key,
      accountId,
      peerId,
      contextToken,
      updatedAt: now(),
    };
    await writeJson(this.paths.contextTokens, records);
  }

  async clearContextTokensForAccount(accountId: string): Promise<void> {
    const records = await this.loadContextTokens();
    const next = Object.fromEntries(Object.entries(records).filter(([, record]) => record.accountId !== accountId));
    await writeJson(this.paths.contextTokens, next);
  }

  async loadDeliveryState(): Promise<DeliveryState> {
    const state = await readJson<DeliveryState>(this.paths.deliveryState, { version: 1, accounts: {} });
    return {
      version: 1,
      accounts: state.accounts ?? {},
    };
  }

  async saveDeliveryState(state: DeliveryState): Promise<void> {
    await writeJson(this.paths.deliveryState, {
      version: 1,
      accounts: state.accounts ?? {},
    });
  }

  async updateDeliveryState<T>(update: (state: DeliveryState) => Promise<T> | T): Promise<T> {
    const run = this.deliveryStateQueue.then(async () => {
      const state = await this.loadDeliveryState();
      const result = await update(state);
      await this.saveDeliveryState(state);
      return result;
    });
    this.deliveryStateQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async markTurnDelivered(accountId: string, sessionId: string | undefined, turnId: string | undefined): Promise<void> {
    if (!sessionId || !turnId) return;
    await this.updateDeliveryState((state) => {
      const accountState = state.accounts[accountId] ?? {
        accountId,
        deliveredTurnIds: {},
      };
      accountState.sessionId = sessionId;
      accountState.initializedAt ??= now();
      accountState.deliveredTurnIds[turnId] = {
        turnId,
        sessionId,
        deliveredAt: now(),
      };
      state.accounts[accountId] = accountState;
    });
  }

  async markAutomationRunHandled(input: {
    accountId: string;
    automationId: string;
    runAtMs: number;
    sessionId?: string;
    turnId?: string;
  }): Promise<void> {
    await this.updateDeliveryState((state) => {
      const accountState = state.accounts[input.accountId] ?? {
        accountId: input.accountId,
        deliveredTurnIds: {},
      };
      accountState.initializedAt ??= now();
      accountState.sessionId = input.sessionId ?? accountState.sessionId;
      accountState.handledAutomationRuns ??= {};
      accountState.handledAutomationRuns[automationRunKey(input.automationId, input.runAtMs)] = {
        automationId: input.automationId,
        runAtMs: input.runAtMs,
        handledAt: now(),
        sessionId: input.sessionId,
        turnId: input.turnId,
      };
      state.accounts[input.accountId] = accountState;
    });
  }

  async upsertPendingAutomationDelivery(input: {
    accountId: string;
    automationId: string;
    message: string;
    runAtMs?: number;
    sessionId?: string;
    turnId?: string;
    reason?: string;
  }): Promise<void> {
    await this.updateDeliveryState((state) => {
      const accountState = state.accounts[input.accountId] ?? {
        accountId: input.accountId,
        deliveredTurnIds: {},
      };
      accountState.pendingAutomationDeliveries ??= {};
      const existing = accountState.pendingAutomationDeliveries[input.automationId];
      if (typeof existing?.runAtMs === "number" && typeof input.runAtMs === "number" && input.runAtMs < existing.runAtMs) {
        state.accounts[input.accountId] = accountState;
        return;
      }
      accountState.pendingAutomationDeliveries[input.automationId] = {
        automationId: input.automationId,
        message: input.message,
        runAtMs: input.runAtMs,
        sessionId: input.sessionId,
        turnId: input.turnId,
        reason: input.reason,
        deferredAt: existing?.deferredAt ?? now(),
        updatedAt: now(),
      };
      state.accounts[input.accountId] = accountState;
    });
  }

  async listPendingAutomationDeliveries(accountId: string): Promise<PendingAutomationDeliveryRecord[]> {
    const state = await this.loadDeliveryState();
    return Object.values(state.accounts[accountId]?.pendingAutomationDeliveries ?? {}).sort(
      (a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
    );
  }

  async removePendingAutomationDelivery(accountId: string, automationId: string, expectedUpdatedAt?: string): Promise<boolean> {
    return this.updateDeliveryState((state) => {
      const accountState = state.accounts[accountId];
      const deliveries = accountState?.pendingAutomationDeliveries;
      const pending = deliveries?.[automationId];
      if (!pending) return false;
      if (expectedUpdatedAt && pending.updatedAt !== expectedUpdatedAt) return false;
      delete deliveries[automationId];
      state.accounts[accountId] = accountState;
      return true;
    });
  }

  async claimPendingAutomationDelivery(
    accountId: string,
    automationId: string,
    expectedUpdatedAt: string,
  ): Promise<PendingAutomationDeliveryRecord | undefined> {
    return this.updateDeliveryState((state) => {
      const accountState = state.accounts[accountId];
      const deliveries = accountState?.pendingAutomationDeliveries;
      const pending = deliveries?.[automationId];
      if (!pending || pending.updatedAt !== expectedUpdatedAt) return undefined;
      const claimed = {
        ...pending,
        claimId: randomUUID(),
        claimedAt: now(),
      };
      deliveries[automationId] = claimed;
      state.accounts[accountId] = accountState;
      return { ...claimed };
    });
  }

  async completePendingAutomationDeliveryClaim(accountId: string, automationId: string, claimId: string): Promise<boolean> {
    return this.updateDeliveryState((state) => {
      const accountState = state.accounts[accountId];
      const deliveries = accountState?.pendingAutomationDeliveries;
      const pending = deliveries?.[automationId];
      if (!pending || pending.claimId !== claimId) return false;
      delete deliveries[automationId];
      state.accounts[accountId] = accountState;
      return true;
    });
  }

  async isPendingAutomationDeliveryClaimCurrent(accountId: string, automationId: string, claimId: string): Promise<boolean> {
    const state = await this.loadDeliveryState();
    return state.accounts[accountId]?.pendingAutomationDeliveries?.[automationId]?.claimId === claimId;
  }

  async restorePendingAutomationDeliveryIfAbsent(
    accountId: string,
    delivery: PendingAutomationDeliveryRecord,
  ): Promise<boolean> {
    return this.updateDeliveryState((state) => {
      const accountState = state.accounts[accountId] ?? {
        accountId,
        deliveredTurnIds: {},
      };
      accountState.pendingAutomationDeliveries ??= {};
      const pending = accountState.pendingAutomationDeliveries[delivery.automationId];
      const restored = { ...delivery };
      delete restored.claimId;
      delete restored.claimedAt;
      const newerHandledRunExists =
        typeof delivery.runAtMs === "number" &&
        Object.values(accountState.handledAutomationRuns ?? {}).some(
          (record) => record.automationId === delivery.automationId && record.runAtMs > delivery.runAtMs!,
        );
      if (newerHandledRunExists) {
        state.accounts[accountId] = accountState;
        return false;
      }
      if (!pending) {
        accountState.pendingAutomationDeliveries[delivery.automationId] = restored;
        state.accounts[accountId] = accountState;
        return true;
      }
      if (delivery.claimId && pending.claimId === delivery.claimId) {
        accountState.pendingAutomationDeliveries[delivery.automationId] = restored;
        state.accounts[accountId] = accountState;
        return true;
      }
      if (pending) {
        state.accounts[accountId] = accountState;
        return false;
      }
      return false;
    });
  }

  async baselineDeliveredTurns(
    accountId: string,
    sessionId: string,
    turnIds: string[],
    monitorCursorTimestamp?: string,
  ): Promise<boolean> {
    return this.updateDeliveryState((state) => {
      const existing = state.accounts[accountId];
      const sameInitializedSession = Boolean(existing?.initializedAt && existing.sessionId === sessionId);
      const deliveredTurnIds = existing?.deliveredTurnIds ?? {};
      let changed = false;
      for (const turnId of turnIds) {
        if (deliveredTurnIds[turnId]) continue;
        deliveredTurnIds[turnId] = {
          turnId,
          sessionId,
          deliveredAt: now(),
        };
        changed = true;
      }
      const nextCursor = latestIsoTimestamp(existing?.monitorCursorTimestamp, monitorCursorTimestamp);
      if (nextCursor !== existing?.monitorCursorTimestamp) changed = true;
      if (sameInitializedSession && !changed) return false;
      state.accounts[accountId] = {
        ...existing,
        accountId,
        sessionId,
        initializedAt: existing?.initializedAt ?? now(),
        ...(nextCursor ? { monitorCursorTimestamp: nextCursor } : {}),
        deliveredTurnIds,
      };
      return true;
    });
  }

  async markAccountExpired(accountId: string, reason: string): Promise<void> {
    const accounts = await this.listAccounts();
    const next = accounts.map((account) =>
      account.accountId === accountId
        ? {
            ...account,
            authStatus: "expired" as const,
            expiredAt: now(),
            reauthReason: reason,
            getUpdatesBuf: undefined,
            updatedAt: now(),
          }
        : account,
    );
    await this.saveAccounts(next);
  }

  async log(event: string, data: Record<string, unknown> = {}): Promise<void> {
    await appendJsonl(this.paths.gatewayLog, {
      ts: now(),
      event,
      ...data,
    });
  }

  private async ensureWorkspaceReadme(workspacePath: string): Promise<void> {
    const readme = path.join(workspacePath, "README.md");
    try {
      await fs.access(readme);
    } catch {
      await fs.writeFile(
        readme,
        [
          "# ClawBot Codex Gateway Project",
          "",
          "This fixed workspace is used by clawbot-codex-gateway for persistent WeChat-triggered Codex sessions.",
          "",
          "The gateway does not store conversation memory here. Codex sessions are persisted by Codex itself.",
          "",
        ].join("\n"),
        "utf8",
      );
    }
  }
}

function normalizeCodexSettings(input: CodexSettings, defaults: CodexSettings): CodexSettings {
  const codexHome = input?.codexHome || defaults.codexHome || defaultCodexHome();
  const normalized: CodexSettings = {
    ...defaults,
    ...input,
    codexHome,
    workspaceName: input?.workspaceName || workspaceName,
    workspacePath: input?.workspacePath || defaultWorkspacePath(codexHome),
    runner: input?.runner === "exec" ? "exec" : "app-server",
    modelMode: input?.modelMode === "manual" ? "manual" : "auto",
    speedTier: input?.speedTier === "fast" ? "fast" : "standard",
    permissionMode: normalizePermission(input?.permissionMode),
    disableCodexMemories: input?.disableCodexMemories !== false,
  };
  normalized.reasoningEffort = normalizeEffort(input?.reasoningEffort);
  return normalized;
}

function normalizePermission(mode: PermissionMode | undefined): PermissionMode {
  if (mode === "readonly" || mode === "workspace" || mode === "danger") return mode;
  return "review";
}

function normalizeEffort(effort: ReasoningEffort | undefined): ReasoningEffort | undefined {
  if (effort === "minimal" || effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh") {
    return effort;
  }
  return undefined;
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
