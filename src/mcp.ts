import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import {
  isRuntimeBuildStale,
  launchBackgroundGateway,
  readRunningGateway,
  restartBackgroundGateway,
  runtimeBuildState,
  type RuntimeState,
  type RuntimeBuildState,
} from "./background.js";
import { mcpAutostartEnabledFromEnv } from "./mcp-autostart.js";
import { GatewayStore } from "./store.js";

type JsonObject = Record<string, unknown>;
type RpcId = number | string | null;

export interface McpRequest extends JsonObject {
  jsonrpc?: "2.0";
  id?: RpcId;
  method?: string;
  params?: JsonObject;
}

export interface McpResponse {
  jsonrpc: "2.0";
  id: RpcId;
  result?: JsonObject;
  error?: { code: number; message: string };
}

export interface McpDeps {
  ensureGateway: () => Promise<string>;
  statusText: () => Promise<string>;
}

export interface EnsureGatewaySidecarDeps {
  readRunningGateway?: () => Promise<RuntimeState | undefined>;
  isRuntimeBuildStale?: (runtime: RuntimeState) => Promise<boolean>;
  runtimeBuildState?: (runtime: RuntimeState) => Promise<RuntimeBuildState>;
  launchBackgroundGateway?: () => Promise<string>;
  restartBackgroundGateway?: () => Promise<string>;
}

export interface GatewayStatusDeps {
  readRunningGateway?: () => Promise<RuntimeState | undefined>;
  runtimeBuildState?: (runtime: RuntimeState) => Promise<RuntimeBuildState>;
}

export interface McpOptions {
  env?: Record<string, string | undefined>;
}

export { mcpAutostartEnabledFromEnv } from "./mcp-autostart.js";

export const mcpTools = [
  {
    name: "clawgw_status",
    description: "Check whether the local ClawBot Codex Gateway sidecar is running.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "clawgw_start",
    description: "Start the local ClawBot Codex Gateway sidecar if it is not already running.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

export async function runMcpServer(deps = defaultMcpDeps()): Promise<void> {
  const rl = createInterface({ input: stdin });
  for await (const line of rl) {
    const response = await handleMcpLine(line, deps);
    if (response) stdout.write(`${JSON.stringify(response)}\n`);
  }
}

export async function handleMcpLine(line: string, deps: McpDeps, options: McpOptions = {}): Promise<McpResponse | undefined> {
  if (!line.trim()) return undefined;
  let message: McpRequest;
  try {
    message = JSON.parse(line) as McpRequest;
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  return handleMcpMessage(message, deps, options);
}

export async function handleMcpMessage(
  message: McpRequest,
  deps: McpDeps,
  options: McpOptions = {},
): Promise<McpResponse | undefined> {
  const id = message.id ?? null;
  if (message.method === "notifications/initialized") return undefined;

  if (message.method === "initialize") {
    if (mcpAutostartEnabledFromEnv(options.env)) await deps.ensureGateway().catch(() => undefined);
    const protocolVersion = isRecord(message.params) && typeof message.params.protocolVersion === "string"
      ? message.params.protocolVersion
      : "2025-06-18";
    return ok(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "clawbot-codex-gateway", version: "0.1.0" },
    });
  }

  if (message.method === "tools/list") {
    return ok(id, { tools: mcpTools });
  }

  if (message.method === "tools/call") {
    const params = isRecord(message.params) ? message.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    if (name === "clawgw_status") return toolText(id, await deps.statusText());
    if (name === "clawgw_start") return toolText(id, await deps.ensureGateway());
    return fail(id, -32602, `Unknown tool: ${name || "(missing)"}`);
  }

  if (message.id === undefined) return undefined;
  return fail(id, -32601, `Method not found: ${message.method ?? "(missing)"}`);
}

export function defaultMcpDeps(store = new GatewayStore()): McpDeps {
  return {
    ensureGateway: () => ensureGatewaySidecar(store),
    statusText: () => gatewayStatusText(store),
  };
}

export async function ensureGatewaySidecar(store = new GatewayStore(), deps: EnsureGatewaySidecarDeps = {}): Promise<string> {
  await store.init();
  const accounts = await store.listAccounts();
  const active = accounts.filter((account) => account.enabled && account.authStatus !== "expired");
  if (active.length === 0) return "No active ClawBot account. Run clawgw and scan WeChat first.";
  const readRunning = deps.readRunningGateway ?? readRunningGateway;
  const restart = deps.restartBackgroundGateway ?? (() => restartBackgroundGateway({ reason: "script change" }));
  const launch = deps.launchBackgroundGateway ?? launchBackgroundGateway;
  const running = await readRunning();
  if (running) {
    const build = await ensureGatewayBuildState(running, deps);
    if (build.state === "stale") return restart();
    if (build.state === "unknown") {
      return `Gateway already running in background (pid ${running.pid}); ${formatMcpBuildState(build)}.`;
    }
  }
  return launch();
}

export async function gatewayStatusText(store = new GatewayStore(), deps: GatewayStatusDeps = {}): Promise<string> {
  await store.init();
  const accounts = await store.listAccounts();
  const active = accounts.filter((account) => account.enabled && account.authStatus !== "expired");
  const readRunning = deps.readRunningGateway ?? readRunningGateway;
  const buildState = deps.runtimeBuildState ?? runtimeBuildState;
  const runtime = await readRunning();
  const runtimeText = runtime ? `running pid=${runtime.pid}` : "stopped";
  const buildText = runtime ? `; ${formatMcpBuildState(await buildState(runtime))}` : "";
  return `Gateway ${runtimeText}${buildText}; active accounts=${active.length}; total accounts=${accounts.length}.`;
}

function formatMcpBuildState(state: RuntimeBuildState): string {
  if (state.state === "stale") return "build=stale action=restart";
  if (state.state === "unknown") return `build=unknown reason=${state.reason}`;
  return "build=current";
}

async function ensureGatewayBuildState(runtime: RuntimeState, deps: EnsureGatewaySidecarDeps): Promise<RuntimeBuildState> {
  if (deps.runtimeBuildState) return deps.runtimeBuildState(runtime);
  if (deps.isRuntimeBuildStale) {
    return (await deps.isRuntimeBuildStale(runtime)) ? { state: "stale", action: "restart gateway" } : { state: "current" };
  }
  return runtimeBuildState(runtime);
}

function toolText(id: RpcId, text: string): McpResponse {
  return ok(id, { content: [{ type: "text", text }] });
}

function ok(id: RpcId, result: JsonObject): McpResponse {
  return { jsonrpc: "2.0", id, result };
}

function fail(id: RpcId, code: number, message: string): McpResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}
