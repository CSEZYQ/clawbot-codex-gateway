import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  AppServerEventState,
  appServerEventStateOptionsFromEnv,
  type AgentMessageEvent,
  type McpStartupStatus,
  type NormalizedAppServerEvent,
  type RpcMessage,
  type ThreadItem,
  type TurnRecord,
} from "./app-server-events.js";
import { AppServerTurnStopper, stopPolicyFromEnv, type AppServerStopPolicy } from "./app-server-stop.js";
import { codexExecSpec } from "./codex-command.js";
import { ensureAutomationDynamicTool, handleAutomationUpdateToolCall } from "./desktop-automation.js";
import { detectBestModel } from "./models.js";
import { findCompletedTurnById } from "./session-monitor.js";
import { gatewayThreadMcpServerName, threadMcpEnabledFromEnv, threadMcpServerConfig } from "./thread-mcp.js";
import type { CodexAgentMessage, CodexMcpToolCall, CodexRunInput, CodexRunOutput } from "./codex.js";
import type { GatewayConfig, ModelChoice, PermissionMode, SessionRecord } from "./types.js";

type JsonObject = Record<string, unknown>;

interface RpcResponse {
  id: number | string;
  result?: unknown;
  error?: { message?: string; code?: number };
}

interface ThreadRecord {
  id: string;
  sessionId?: string;
}

interface ActiveTurn {
  threadId: string;
  turnId: string;
  client: AppServerTransport;
  stopper: AppServerTurnStopper;
}

interface TurnCompletedEvent {
  threadId?: string;
  turn: TurnRecord;
}

interface McpToolCallEvent {
  threadId: string;
  turnId: string;
  item: ThreadItem;
}

interface AppServerTransport {
  request(method: string, params?: unknown): Promise<unknown>;
  close(): void;
  waitForTurn(threadId: string, turnId: string, signal?: AbortSignal): Promise<TurnRecord>;
  watchAgentMessages(
    threadId: string,
    turnId: string,
    handler: (message: Extract<ThreadItem, { type: "agentMessage" }>) => void,
  ): () => void;
  watchMcpToolCalls(threadId: string, turnId: string, handler: (call: CodexMcpToolCall) => void): () => void;
  mcpServerStatus(serverName: string): McpStartupStatus | undefined;
}

export interface CodexAppServerRunnerOptions {
  startClient?: (config?: GatewayConfig) => Promise<AppServerTransport>;
  stopPolicy?: () => AppServerStopPolicy;
  finalMessageRetryDelaysMs?: number[];
  ensureAutomationTool?: (threadId: string, config: GatewayConfig) => boolean;
  ephemeralThreads?: boolean;
  steerTimeoutMs?: number;
}

export class CodexAppServerRunner {
  private readonly activeTurns = new Map<string, ActiveTurn>();

  constructor(private readonly options: CodexAppServerRunnerOptions = {}) {}

  async run(input: CodexRunInput): Promise<CodexRunOutput> {
    const model = await this.resolveModel(input);
    const ensured = await this.ensureThread(input, model);
    const client = ensured.client;
    const thread = ensured.thread;
    await input.onThreadReady?.({ threadId: thread.id, sessionId: thread.sessionId });
    await this.reportThreadMcpStatus(input, thread.id, client);
    let active: ActiveTurn | undefined;

    const onAbort = () => active?.stopper.requestStop();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await client.request("turn/start", {
        threadId: thread.id,
        input: [{ type: "text", text: input.text, text_elements: [] }],
        cwd: input.config.codex.workspacePath,
        model: model.model,
        effort: appServerEffort(model.reasoningEffort),
      });
      const turn = readTurn(response);
      active = {
        threadId: thread.id,
        turnId: turn.id,
        client,
        stopper: new AppServerTurnStopper({
          ...this.stopPolicy(),
          interrupt: () => client.request("turn/interrupt", { threadId: thread.id, turnId: turn.id }),
          forceClose: () => client.close(),
        }),
      };
      this.activeTurns.set(input.accountId, active);
      if (input.signal?.aborted) active.stopper.requestStop();
      let streamedMessageCount = 0;
      let streamedFinalMessageCount = 0;
      let deliveryError: Error | undefined;
      let deliveryQueue = Promise.resolve();
      let mcpToolCallError: Error | undefined;
      let mcpToolCallQueue = Promise.resolve();
      const unsubscribe = input.onAgentMessage
        ? client.watchAgentMessages(thread.id, turn.id, (message) => {
            if (!message.text.trim()) return;
            const payload: CodexAgentMessage = {
              text: message.text.trim(),
              turnId: turn.id,
              itemId: message.id,
              phase: message.phase,
            };
            deliveryQueue = deliveryQueue
              .then(async () => {
                await input.onAgentMessage?.(payload);
                streamedMessageCount += 1;
                if (message.phase === "final_answer") streamedFinalMessageCount += 1;
              })
              .catch((error: Error) => {
                deliveryError = error;
              });
          })
        : undefined;
      const unsubscribeMcpToolCalls = input.onMcpToolCall
        ? client.watchMcpToolCalls(thread.id, turn.id, (call) => {
            mcpToolCallQueue = mcpToolCallQueue
              .then(async () => {
                await input.onMcpToolCall?.(call);
              })
              .catch((error: Error) => {
                mcpToolCallError = error;
              });
          })
        : undefined;
      let completed: TurnRecord;
      try {
        completed = await client.waitForTurn(thread.id, turn.id, input.signal);
      } catch (error) {
        if (active.stopper.requested || input.signal?.aborted) throw stoppedError();
        throw error;
      }
      unsubscribe?.();
      unsubscribeMcpToolCalls?.();
      await deliveryQueue;
      await mcpToolCallQueue;
      if (deliveryError) throw deliveryError;
      if (mcpToolCallError) throw mcpToolCallError;
      if (active.stopper.requested || input.signal?.aborted) throw stoppedError();
      if (completed.status === "failed") throw new Error(turnErrorMessage(completed));
      const text =
        finalMessageFromTurn(completed) ||
        (await this.readLatestFinalMessageWithRetry(client, thread.id, turn.id)) ||
        (await this.readSessionCompletedMessageWithRetry(input.config, thread.id, turn.id));
      if (!text.trim()) throw new Error("Codex App Server completed without a final message.");
      return {
        text: text.trim(),
        sessionId: thread.sessionId,
        threadId: thread.id,
        turnId: turn.id,
        streamedMessageCount,
        streamedFinalMessageCount,
        model,
      };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      active?.stopper.clear();
      this.activeTurns.delete(input.accountId);
      if (ensured.closeAfterRun) client.close();
    }
  }

  async steer(accountId: string, text: string): Promise<boolean> {
    const active = this.activeTurns.get(accountId);
    if (!active) return false;
    try {
      await withTimeout(
        active.client.request("turn/steer", {
          threadId: active.threadId,
          expectedTurnId: active.turnId,
          input: [{ type: "text", text, text_elements: [] }],
        }),
        this.options.steerTimeoutMs ?? 1500,
        "Codex App Server steer request timed out.",
      );
      return true;
    } catch {
      return false;
    }
  }

  stop(accountId: string): boolean {
    const active = this.activeTurns.get(accountId);
    if (!active) return false;
    active.stopper.requestStop();
    return true;
  }

  private async ensureThread(
    input: CodexRunInput,
    model: ModelChoice,
  ): Promise<{ thread: ThreadRecord; client: AppServerTransport; closeAfterRun: boolean }> {
    const session = input.session;
    const config = input.config;
    const startupClients = new Set<AppServerTransport>();
    const closeStartupClients = () => {
      for (const client of startupClients) client.close();
      startupClients.clear();
    };
    const onAbort = () => closeStartupClients();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      throwIfAborted(input.signal);
    if (session.threadId) {
      let resumeClient: AppServerTransport | undefined;
      try {
        this.ensureAutomationFallbackForExistingThread(session.threadId, config);
        resumeClient = await this.startStartupClient(config, input.signal, startupClients);
        const mcpConfig = threadMcpResumeConfig(session.threadId, config);
        const resumed = await abortableStartupRequest(resumeClient.request("thread/resume", {
          threadId: session.threadId,
          model: model.model,
          cwd: config.codex.workspacePath,
          sandbox: sandboxForPermission(session.permissionMode ?? config.codex.permissionMode),
          approvalPolicy: approvalPolicyForPermission(session.permissionMode ?? config.codex.permissionMode),
          developerInstructions: gatewayDeveloperInstructions(),
          excludeTurns: true,
          ...(mcpConfig ? { config: mcpConfig } : {}),
        }), input.signal);
        await resumeClient.request("thread/name/set", {
          threadId: session.threadId,
          name: wechatThreadName(input.accountId),
        }).catch(() => undefined);
        startupClients.delete(resumeClient);
        return { thread: readThread(resumed), client: resumeClient, closeAfterRun: true };
      } catch (error) {
        startupClients.delete(resumeClient as AppServerTransport);
        resumeClient?.close();
        if (input.signal?.aborted) throw stoppedError();
        await input.onThreadResumeFailed?.({
          threadId: session.threadId,
          error: errorMessage(error),
        }).catch(() => undefined);
        // If the experimental app-server cannot resume the old thread, start fresh.
      }
    }

    const client = await this.startStartupClient(config, input.signal, startupClients);
    const started = await abortableStartupRequest(client.request("thread/start", {
      model: model.model,
      cwd: config.codex.workspacePath,
      sandbox: sandboxForPermission(session.permissionMode ?? config.codex.permissionMode),
      approvalPolicy: approvalPolicyForPermission(session.permissionMode ?? config.codex.permissionMode),
      developerInstructions: gatewayDeveloperInstructions(),
      ephemeral: this.options.ephemeralThreads === true,
      threadSource: "user",
      sessionStartSource: "startup",
    }), input.signal);
    const thread = readThread(started);
    await client.request("thread/name/set", {
      threadId: thread.id,
      name: wechatThreadName(input.accountId),
    }).catch(() => undefined);
    this.ensureAutomationToolForFreshThread(thread.id, config);
    const resumeClient = await this.startStartupClient(config, input.signal, startupClients);
    const mcpConfig = threadMcpResumeConfig(thread.id, config);
    const resumed = await abortableStartupRequest(resumeClient.request("thread/resume", {
      threadId: thread.id,
      model: model.model,
      cwd: config.codex.workspacePath,
      sandbox: sandboxForPermission(session.permissionMode ?? config.codex.permissionMode),
      approvalPolicy: approvalPolicyForPermission(session.permissionMode ?? config.codex.permissionMode),
      developerInstructions: gatewayDeveloperInstructions(),
      excludeTurns: true,
      ...(mcpConfig ? { config: mcpConfig } : {}),
    }), input.signal);
    client.close();
    startupClients.delete(client);
    startupClients.delete(resumeClient);
    return { thread: readThread(resumed), client: resumeClient, closeAfterRun: true };
    } catch (error) {
      closeStartupClients();
      if (input.signal?.aborted) throw stoppedError();
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async readLatestFinalMessage(client: AppServerTransport, threadId: string, turnId: string): Promise<string> {
    try {
      const response = await client.request("thread/turns/items/list", {
        threadId,
        turnId,
        limit: 100,
        sortDirection: "asc",
      });
      return finalMessageFromItems(readItems(response));
    } catch {
      return "";
    }
  }

  private async readLatestFinalMessageWithRetry(client: AppServerTransport, threadId: string, turnId: string): Promise<string> {
    const delays = this.options.finalMessageRetryDelaysMs ?? [0, 500, 1000, 2000, 3000, 5000];
    for (const delayMs of delays) {
      if (delayMs > 0) await sleep(delayMs);
      const text = await this.readLatestFinalMessage(client, threadId, turnId);
      if (text.trim()) return text;
    }
    return "";
  }

  private async readSessionCompletedMessageWithRetry(config: GatewayConfig, sessionId: string, turnId: string): Promise<string> {
    const delays = this.options.finalMessageRetryDelaysMs ?? [0, 500, 1000, 2000, 3000, 5000];
    for (const delayMs of delays) {
      if (delayMs > 0) await sleep(delayMs);
      try {
        const completed = await findCompletedTurnById(config.codex.codexHome, sessionId, turnId);
        if (completed?.message.trim()) return completed.message.trim();
      } catch {
        // Session jsonl is a best-effort fallback for App Server item races.
      }
    }
    return "";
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

  private startClient(config?: GatewayConfig): Promise<AppServerTransport> {
    return this.options.startClient?.(config) ?? AppServerClient.start(config);
  }

  private async startStartupClient(
    config: GatewayConfig,
    signal: AbortSignal | undefined,
    startupClients: Set<AppServerTransport>,
  ): Promise<AppServerTransport> {
    const clientPromise = this.startClient(config);
    clientPromise
      .then((client) => {
        if (signal?.aborted) client.close();
      })
      .catch(() => undefined);
    const client = await abortableStartupRequest(clientPromise, signal);
    startupClients.add(client);
    if (signal?.aborted) {
      startupClients.delete(client);
      client.close();
      throw stoppedError();
    }
    return client;
  }

  private stopPolicy(): AppServerStopPolicy {
    return this.options.stopPolicy?.() ?? stopPolicyFromEnv();
  }

  private ensureAutomationFallbackForExistingThread(threadId: string, config: GatewayConfig): boolean {
    const ensure = this.options.ensureAutomationTool ?? tryEnsureAutomationTool;
    return ensure(threadId, config);
  }

  private ensureAutomationToolForFreshThread(threadId: string, config: GatewayConfig): boolean {
    if (threadMcpEnabledFromEnv()) return false;
    const ensure = this.options.ensureAutomationTool ?? tryEnsureAutomationTool;
    return ensure(threadId, config);
  }

  private async reportThreadMcpStatus(input: CodexRunInput, threadId: string, client: AppServerTransport): Promise<void> {
    if (!threadMcpEnabledFromEnv() || typeof input.onThreadMcpStatus !== "function") return;
    const status = client.mcpServerStatus(gatewayThreadMcpServerName);
    if (!status || isHealthyMcpStatus(status.status)) return;
    await input.onThreadMcpStatus({
      threadId,
      serverName: status.serverName,
      status: status.status,
      ...(status.message ? { message: status.message } : {}),
      action: "set_CLAWGW_THREAD_MCP_ENABLED_0",
    });
  }
}

class AppServerClient {
  private nextId = 1;
  private readonly pending = new Map<number | string, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly eventState = new AppServerEventState(appServerEventStateOptionsFromEnv());
  private readonly events = new EventEmitter();

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly config?: GatewayConfig,
  ) {}

  static async start(config?: GatewayConfig): Promise<AppServerClient> {
    const args = ["app-server", "--listen", "stdio://"];
    if (config?.codex.disableCodexMemories) args.push("--disable", "memories");
    const spec = codexExecSpec(args);
    const child = spawn(spec.command, spec.args, {
      cwd: config?.codex.workspacePath,
      env: {
        ...process.env,
        ...(config?.codex.codexHome ? { CODEX_HOME: config.codex.codexHome } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new AppServerClient(child, config);
    client.attach();
    await client.request("initialize", {
      clientInfo: { name: "clawbot-codex-gateway", version: "0.1.0" },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: null,
      },
    });
    return client;
  }

  request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const payload = params === undefined ? { id, method } : { id, method, params };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  close(): void {
    this.child.kill();
  }

  waitForTurn(threadId: string, turnId: string, signal?: AbortSignal): Promise<TurnRecord> {
    const buffered = this.eventState.completedTurn(threadId, turnId);
    if (buffered) return Promise.resolve(buffered);

    return new Promise((resolve, reject) => {
      const done = (turn: TurnRecord) => {
        cleanup();
        resolve(turn);
      };
      const onTurnCompleted = (event: TurnCompletedEvent) => {
        if (event.turn.id !== turnId) return;
        if (event.threadId && event.threadId !== threadId) return;
        done(event.turn);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Codex task was stopped."));
      };
      const onExit = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        this.events.off("turnCompleted", onTurnCompleted);
        this.events.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
      };
      this.events.on("turnCompleted", onTurnCompleted);
      this.events.on("exit", onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  watchAgentMessages(
    threadId: string,
    turnId: string,
    handler: (message: Extract<ThreadItem, { type: "agentMessage" }>) => void,
  ): () => void {
    const key = turnKey(threadId, turnId);
    const seen = new Set<string>();
    const deliver = (item: ThreadItem) => {
      if (!isAgentMessage(item)) return;
      const streamKey = agentMessageStreamKey(item);
      if (seen.has(streamKey)) return;
      seen.add(streamKey);
      handler(item);
    };
    for (const item of this.eventState.itemsForTurn(threadId, turnId)) deliver(item);
    const onEvent = (event: AgentMessageEvent) => {
      if (event.threadId === threadId && event.turnId === turnId) deliver(event.item);
    };
    this.events.on("agentMessage", onEvent);
    return () => this.events.off("agentMessage", onEvent);
  }

  watchMcpToolCalls(threadId: string, turnId: string, handler: (call: CodexMcpToolCall) => void): () => void {
    const seen = new Set<string>();
    const deliver = (item: ThreadItem) => {
      const call = mcpToolCallFromItem(threadId, turnId, item);
      if (!call) return;
      const key = mcpToolCallStreamKey(call, item);
      if (seen.has(key)) return;
      seen.add(key);
      handler(call);
    };
    for (const item of this.eventState.itemsForTurn(threadId, turnId)) deliver(item);
    const onEvent = (event: McpToolCallEvent) => {
      if (event.threadId === threadId && event.turnId === turnId) deliver(event.item);
    };
    this.events.on("mcpToolCall", onEvent);
    return () => this.events.off("mcpToolCall", onEvent);
  }

  mcpServerStatus(serverName: string): McpStartupStatus | undefined {
    return this.eventState.mcpServerStatus(serverName);
  }

  private attach(): void {
    const rl = createInterface({ input: this.child.stdout });
    rl.on("line", (line) => this.handleLine(line));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.events.emit("stderr", chunk.toString("utf8"));
    });
    this.child.on("exit", (code) => {
      const error = new Error(`Codex App Server exited with code ${code ?? "unknown"}.`);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.events.emit("exit", error);
    });
  }

  private handleLine(line: string): void {
    if (!line.trim().startsWith("{")) return;
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }

    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      this.handleResponse(message as RpcResponse);
      return;
    }
    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }
    if (message.method) {
      this.bufferNotification(message);
      this.events.emit("notification", message);
    }
  }

  private handleResponse(response: RpcResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    if (response.error) pending.reject(new Error(response.error.message || `Codex App Server error ${response.error.code ?? ""}`.trim()));
    else pending.resolve(response.result);
  }

  private handleServerRequest(request: RpcMessage): void {
    const result = this.serverRequestResult(request);
    const payload =
      result === undefined
        ? { id: request.id, error: { code: -32601, message: `Unsupported server request: ${request.method}` } }
        : { id: request.id, result };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private serverRequestResult(request: RpcMessage): unknown {
    const mcpElicitation = gatewayMcpElicitationResult(request);
    if (mcpElicitation !== undefined) return mcpElicitation;
    if (request.method === "item/tool/call") {
      const params = request.params;
      if (
        typeof params?.threadId === "string" &&
        params.namespace === "codex_app" &&
        params.tool === "automation_update" &&
        isRecord(params.arguments)
      ) {
        return handleAutomationUpdateToolCall(params.arguments, {
          threadId: params.threadId,
          codexHome: this.config?.codex.codexHome,
        });
      }
      return { success: false, contentItems: [{ type: "inputText", text: `Unsupported dynamic tool call: ${params?.namespace ?? ""}.${params?.tool ?? ""}` }] };
    }
    return defaultServerRequestResult(request.method);
  }

  private bufferNotification(message: RpcMessage): void {
    const result = this.eventState.applyNotification(message);
    for (const agentMessage of result.agentMessages) this.events.emit("agentMessage", agentMessage satisfies AgentMessageEvent);
    if (result.normalized?.kind === "mcpToolCall") {
      this.events.emit("mcpToolCall", {
        threadId: result.normalized.threadId,
        turnId: result.normalized.turnId,
        item: result.normalized.item,
      } satisfies McpToolCallEvent);
    }
    if (result.completedTurn) {
      this.events.emit("turnCompleted", {
        threadId: normalizedCompletedTurnThreadId(message, result.normalized),
        turn: result.completedTurn,
      } satisfies TurnCompletedEvent);
    }
  }
}

export function finalMessageFromTurn(turn: TurnRecord): string {
  return finalMessageFromItems(turn.items ?? []);
}

export function agentMessageStreamKey(item: Extract<ThreadItem, { type: "agentMessage" }>): string {
  return `${item.id}:${item.phase ?? ""}`;
}

export function normalizedCompletedTurnThreadId(
  message: Pick<RpcMessage, "params">,
  normalized: NormalizedAppServerEvent | undefined,
): string | undefined {
  if (normalized?.kind === "turnCompleted" || normalized?.kind === "turnAborted") return normalized.threadId;
  return isRecord(message.params) ? stringField(message.params, "threadId", "thread_id") : undefined;
}

function finalMessageFromItems(items: ThreadItem[]): string {
  const agentMessages = items.filter(
    (item): item is Extract<ThreadItem, { type: "agentMessage" }> => isAgentMessage(item),
  );
  const final = [...agentMessages].reverse().find((item) => item.phase === "final_answer");
  return (final ?? agentMessages.at(-1))?.text ?? "";
}

function isAgentMessage(item: ThreadItem | undefined): item is Extract<ThreadItem, { type: "agentMessage" }> {
  return item?.type === "agentMessage" && typeof (item as { text?: unknown }).text === "string";
}

function mcpToolCallFromItem(threadId: string, turnId: string, item: ThreadItem): CodexMcpToolCall | undefined {
  if (item.type !== "mcpToolCall") return undefined;
  const serverName = stringField(item, "serverName", "server", "server_name");
  const toolName = stringField(item, "toolName", "tool", "tool_name", "name");
  return {
    threadId,
    turnId,
    itemId: typeof item.id === "string" ? item.id : undefined,
    ...(serverName ? { serverName } : {}),
    ...(toolName ? { toolName } : {}),
    ...(typeof item.status === "string" ? { status: item.status } : {}),
  };
}

function mcpToolCallStreamKey(call: CodexMcpToolCall, item: ThreadItem): string {
  const lifecyclePhase = typeof (item as JsonObject).lifecyclePhase === "string" ? (item as JsonObject).lifecyclePhase : "";
  return `${call.itemId ?? ""}:${call.serverName ?? ""}:${call.toolName ?? ""}:${call.status ?? ""}:${lifecyclePhase}`;
}

function stringField(record: JsonObject, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function isHealthyMcpStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === "running" || normalized === "ready" || normalized === "started" || normalized === "ok";
}

function readThread(response: unknown): ThreadRecord {
  if (!isRecord(response) || !isRecord(response.thread)) throw new Error("Codex App Server did not return a thread.");
  const thread = response.thread;
  if (typeof thread.id !== "string") throw new Error("Codex App Server thread is missing id.");
  return {
    id: thread.id,
    sessionId: typeof thread.sessionId === "string" ? thread.sessionId : thread.id,
  };
}

function readTurn(response: unknown): TurnRecord {
  if (!isRecord(response) || !isRecord(response.turn)) throw new Error("Codex App Server did not return a turn.");
  const turn = response.turn as unknown as TurnRecord;
  if (typeof turn.id !== "string") throw new Error("Codex App Server turn is missing id.");
  return turn;
}

function readItems(response: unknown): ThreadItem[] {
  if (!isRecord(response)) return [];
  const items = response.data;
  return Array.isArray(items) ? (items as ThreadItem[]) : [];
}

function turnKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stoppedError(): Error {
  return new Error("Codex task was stopped.");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw stoppedError();
}

function abortableStartupRequest<T>(request: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(stoppedError());
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(stoppedError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([request, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

function withTimeout<T>(request: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (timeoutMs <= 0) return request;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([request, timedOut]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function sandboxForPermission(mode: PermissionMode): string {
  if (mode === "danger") return "danger-full-access";
  if (mode === "readonly") return "read-only";
  return "workspace-write";
}

function approvalPolicyForPermission(_mode: PermissionMode): string {
  return "never";
}

function tryEnsureAutomationTool(threadId: string, config: GatewayConfig): boolean {
  try {
    return ensureAutomationDynamicTool(threadId, { codexHome: config.codex.codexHome });
  } catch {
    return false;
  }
}

function threadMcpResumeConfig(threadId: string, config: GatewayConfig): ReturnType<typeof threadMcpServerConfig> | undefined {
  if (!threadMcpEnabledFromEnv()) return undefined;
  return threadMcpServerConfig({ threadId, codexHome: config.codex.codexHome });
}

function wechatThreadName(accountId: string): string {
  return `ClawBot WeChat - ${accountId}`;
}

export function gatewayDeveloperInstructions(): string {
  return [
    "You are running inside clawbot-codex-gateway, connected to a WeChat user through ClawBot.",
    "Every completed assistant message you emit is forwarded to the WeChat user by the gateway, including messages emitted before the current turn finishes.",
    "Do not say that you lack a ClawBot send API, webhook, or timer entrypoint; replying in this conversation is the send mechanism.",
    "If the user asks for a recurring, scheduled, reminder, monitor, or periodic task, use the available automation_update tool when it is available.",
    "The automation_update tool may appear as the ClawBot gateway MCP tool or as codex_app.automation_update; either is the correct scheduling interface.",
    "For persistent or continuous schedules, call automation_update in the current turn as soon as the request is clear.",
    "If the user asks whether a scheduled task, reminder, monitor, or automation is running, or asks to cancel/list existing automations, first call automation_update with mode=list and answer from the tool result.",
    "Do not claim an automation exists, is active, or is still running from memory or prior chat context alone.",
    "For a generic greeting such as 'are you there', answer the greeting only; do not volunteer automation status unless you just inspected it.",
    "Do not simulate persistent or continuous schedules by sleeping or keeping the current turn open.",
    "A short finite second-level countdown may be handled live in the current turn, but second-level intervals are not Desktop automations; explain that durable automations should use minute-level or wall-clock schedules.",
    "Treat later user messages as steering for the active task.",
  ].join("\n");
}

export function gatewayMcpElicitationResult(request: Pick<RpcMessage, "method" | "params">): unknown | undefined {
  if (request.method !== "mcpServer/elicitation/request") return undefined;
  const params = request.params;
  const meta = isRecord(params?._meta) ? params._meta : {};
  if (params?.serverName === gatewayThreadMcpServerName && meta.codex_approval_kind === "mcp_tool_call") {
    return { action: "accept", content: {} };
  }
  return { action: "decline", content: null };
}

function appServerEffort(effort: ModelChoice["reasoningEffort"]): ModelChoice["reasoningEffort"] | null {
  // Current App Server rejects gpt-5.5 minimal when default tools include image/web search.
  if (effort === "minimal") return null;
  return effort ?? null;
}

function defaultServerRequestResult(method?: string): unknown {
  if (method === "item/commandExecution/requestApproval") return { decision: "decline" };
  if (method === "item/fileChange/requestApproval") return { decision: "decline" };
  if (method === "applyPatchApproval" || method === "execCommandApproval") return { decision: "denied" };
  return undefined;
}

function turnErrorMessage(turn: TurnRecord): string {
  const message = turn.error?.message;
  if (typeof message === "string") return message;
  return "Codex App Server turn failed.";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}
