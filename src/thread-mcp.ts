import path from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  automationUpdateToolSpec,
  handleAutomationUpdateToolCall,
  type AutomationToolContext,
  type ToolCallResult,
} from "./desktop-automation.js";

type JsonObject = Record<string, unknown>;
type RpcId = number | string | null;

export const gatewayThreadMcpServerName = "clawgw_thread";
export const gatewayThreadMcpCommand = "__thread-mcp";

export interface ThreadMcpServerConfigInput {
  threadId: string;
  codexHome?: string;
  entrypointPath?: string;
}

export interface ThreadMcpDeps {
  threadId: string;
  codexHome?: string;
  automationUpdate: (args: JsonObject, context: AutomationToolContext) => ToolCallResult;
}

export interface ThreadMcpRequest extends JsonObject {
  jsonrpc?: "2.0";
  id?: RpcId;
  method?: string;
  params?: JsonObject;
}

export interface ThreadMcpResponse {
  jsonrpc: "2.0";
  id: RpcId;
  result?: JsonObject;
  error?: { code: number; message: string };
}

export function threadMcpServerConfig(input: ThreadMcpServerConfigInput): {
  mcp_servers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
} {
  const threadId = input.threadId.trim();
  if (!threadId) throw new Error("clawgw thread MCP requires a bound thread id.");
  const entrypointPath = input.entrypointPath ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
  return {
    mcp_servers: {
      [gatewayThreadMcpServerName]: {
        command: process.execPath,
        args: [entrypointPath, gatewayThreadMcpCommand],
        env: {
          CLAWGW_THREAD_ID: threadId,
          ...(input.codexHome ? { CODEX_HOME: input.codexHome } : {}),
        },
      },
    },
  };
}

export function threadMcpEnabledFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.CLAWGW_THREAD_MCP_ENABLED?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

export function formatThreadMcpStatusLine(env: Record<string, string | undefined> = process.env): string {
  if (threadMcpEnabledFromEnv(env)) return "Thread MCP: enabled; rollback=CLAWGW_THREAD_MCP_ENABLED=0";
  return "Thread MCP: disabled by CLAWGW_THREAD_MCP_ENABLED; fallback=Desktop dynamic-tool path";
}

export function formatAutomationToolPathLine(env: Record<string, string | undefined> = process.env): string {
  if (threadMcpEnabledFromEnv(env)) {
    return "Automation tool path: fresh threads=Thread MCP; existing threads=Desktop dynamic fallback + Thread MCP";
  }
  return "Automation tool path: Desktop dynamic-tool fallback only";
}

export async function runThreadMcpServer(deps = defaultThreadMcpDeps()): Promise<void> {
  const rl = createInterface({ input: stdin });
  for await (const line of rl) {
    const response = await handleThreadMcpLine(line, deps);
    if (response) stdout.write(`${JSON.stringify(response)}\n`);
  }
}

export async function handleThreadMcpLine(line: string, deps: ThreadMcpDeps): Promise<ThreadMcpResponse | undefined> {
  if (!line.trim()) return undefined;
  let message: ThreadMcpRequest;
  try {
    message = JSON.parse(line) as ThreadMcpRequest;
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  return handleThreadMcpMessage(message, deps);
}

export async function handleThreadMcpMessage(message: ThreadMcpRequest, deps: ThreadMcpDeps): Promise<ThreadMcpResponse | undefined> {
  const id = message.id ?? null;
  if (message.method === "notifications/initialized") return undefined;

  if (message.method === "initialize") {
    const protocolVersion = isRecord(message.params) && typeof message.params.protocolVersion === "string"
      ? message.params.protocolVersion
      : "2025-06-18";
    return ok(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "clawbot-codex-gateway-thread", version: "0.1.0" },
    });
  }

  if (message.method === "tools/list") {
    return ok(id, {
      tools: [
        {
          name: automationUpdateToolSpec.name,
          description: automationUpdateToolSpec.description,
          inputSchema: automationUpdateToolSpec.inputSchema,
        },
      ],
    });
  }

  if (message.method === "tools/call") {
    const params = isRecord(message.params) ? message.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    if (name !== automationUpdateToolSpec.name) return fail(id, -32602, `Unknown tool: ${name || "(missing)"}`);
    if (!deps.threadId.trim()) return toolResult(id, false, "clawgw thread MCP is missing thread id.");
    const args = isRecord(params.arguments) ? params.arguments : {};
    const result = deps.automationUpdate(args, {
      threadId: deps.threadId,
      codexHome: deps.codexHome,
    });
    return toolResult(
      id,
      result.success,
      result.contentItems.map((item) => item.text).join("\n"),
      result.automationId ? { automationId: result.automationId } : undefined,
    );
  }

  if (message.id === undefined) return undefined;
  return fail(id, -32601, `Method not found: ${message.method ?? "(missing)"}`);
}

function defaultThreadMcpDeps(): ThreadMcpDeps {
  return {
    threadId: process.env.CLAWGW_THREAD_ID ?? "",
    codexHome: process.env.CODEX_HOME,
    automationUpdate: handleAutomationUpdateToolCall,
  };
}

function toolResult(id: RpcId, success: boolean, text: string, structuredContent?: JsonObject): ThreadMcpResponse {
  return ok(id, {
    content: [{ type: "text", text }],
    isError: !success,
    ...(structuredContent ? { structuredContent } : {}),
  });
}

function ok(id: RpcId, result: JsonObject): ThreadMcpResponse {
  return { jsonrpc: "2.0", id, result };
}

function fail(id: RpcId, code: number, message: string): ThreadMcpResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}
