import assert from "node:assert/strict";
import test from "node:test";

import * as mcp from "../dist/mcp.js";

const { ensureGatewaySidecar, gatewayStatusText, handleMcpMessage, mcpTools } = mcp;

test("MCP initialize bootstraps the gateway sidecar and advertises tools", async () => {
  const events = [];
  const response = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    },
    {
      ensureGateway: async () => {
        events.push("ensure");
        return "Gateway already running in background (pid 1234).";
      },
      statusText: async () => "running",
    },
  );

  assert.deepEqual(events, ["ensure"]);
  assert.equal(response?.id, 1);
  assert.equal(response?.result.protocolVersion, "2025-06-18");
  assert.deepEqual(response?.result.capabilities, { tools: {} });
  assert.equal(response?.result.serverInfo.name, "clawbot-codex-gateway");
});

test("MCP initialize can disable sidecar autostart for isolated smoke runs", async () => {
  const events = [];
  const response = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    },
    {
      ensureGateway: async () => {
        events.push("ensure");
        return "Gateway started in background.";
      },
      statusText: async () => "stopped",
    },
    { env: { CLAWGW_MCP_AUTOSTART: "0" } },
  );

  assert.deepEqual(events, []);
  assert.equal(response?.id, 1);
  assert.equal(response?.result.serverInfo.name, "clawbot-codex-gateway");
});

test("MCP sidecar bootstrap reloads a stale running gateway build", async () => {
  const events = [];
  const store = {
    init: async () => events.push("init"),
    listAccounts: async () => [{ enabled: true, authStatus: "ok" }],
  };

  const result = await ensureGatewaySidecar(store, {
    readRunningGateway: async () => {
      events.push("read-running");
      return {
        pid: 1234,
        startedAt: "2026-06-01T00:00:00.000Z",
        script: "D:/app/dist/index.js",
        cwd: "D:/app",
      };
    },
    isRuntimeBuildStale: async () => {
      events.push("stale-check");
      return true;
    },
    restartBackgroundGateway: async () => {
      events.push("restart");
      return "Gateway reloaded after script change. Stopped pid 1234. Gateway started in background (pid 5678).";
    },
    launchBackgroundGateway: async () => {
      events.push("launch");
      return "should not launch directly";
    },
  });

  assert.deepEqual(events, ["init", "read-running", "stale-check", "restart"]);
  assert.match(result, /reloaded/);
  assert.match(result, /pid 5678/);
});

test("MCP status reports stale runtime build action", async () => {
  const text = await gatewayStatusText(
    {
      init: async () => {},
      listAccounts: async () => [
        { enabled: true, authStatus: "ok" },
        { enabled: false, authStatus: "ok" },
      ],
    },
    {
      readRunningGateway: async () => ({
        pid: 1234,
        startedAt: "2026-06-01T00:00:00.000Z",
        script: "D:/app/dist/index.js",
        cwd: "D:/app",
      }),
      runtimeBuildState: async () => ({ state: "stale", action: "restart gateway" }),
    },
  );

  assert.match(text, /Gateway running pid=1234/);
  assert.match(text, /build=stale/);
  assert.match(text, /action=restart/);
  assert.match(text, /active accounts=1/);
  assert.match(text, /total accounts=2/);
});

test("MCP status reports unknown runtime build reason", async () => {
  const text = await gatewayStatusText(
    {
      init: async () => {},
      listAccounts: async () => [{ enabled: true, authStatus: "ok" }],
    },
    {
      readRunningGateway: async () => ({
        pid: 1234,
        startedAt: "2026-06-01T00:00:00.000Z",
        script: "D:/definitely/missing/clawgw/dist/index.js",
        cwd: "D:/definitely/missing/clawgw",
      }),
    },
  );

  assert.match(text, /Gateway running pid=1234/);
  assert.match(text, /build=unknown/);
  assert.match(text, /reason=ENOENT/);
  assert.doesNotMatch(text, /build=current/);
});

test("MCP sidecar bootstrap reports unknown running build without restarting", async () => {
  const events = [];
  const store = {
    init: async () => events.push("init"),
    listAccounts: async () => [{ enabled: true, authStatus: "ok" }],
  };

  const result = await ensureGatewaySidecar(store, {
    readRunningGateway: async () => {
      events.push("read-running");
      return {
        pid: 1234,
        startedAt: "not-a-date",
        script: "D:/app/dist/index.js",
        cwd: "D:/app",
      };
    },
    runtimeBuildState: async () => {
      events.push("build-state");
      return { state: "unknown", reason: "invalid startedAt" };
    },
    restartBackgroundGateway: async () => {
      events.push("restart");
      return "should not restart";
    },
    launchBackgroundGateway: async () => {
      events.push("launch");
      return "should not launch";
    },
  });

  assert.deepEqual(events, ["init", "read-running", "build-state"]);
  assert.match(result, /Gateway already running in background \(pid 1234\)/);
  assert.match(result, /build=unknown/);
  assert.match(result, /reason=invalid startedAt/);
  assert.doesNotMatch(result, /build=current/);
  assert.doesNotMatch(result, /should not/);
});

test("mcpAutostartEnabledFromEnv treats only explicit false values as disabled", () => {
  assert.equal(mcp.mcpAutostartEnabledFromEnv?.({}), true);
  assert.equal(mcp.mcpAutostartEnabledFromEnv?.({ CLAWGW_MCP_AUTOSTART: "1" }), true);
  assert.equal(mcp.mcpAutostartEnabledFromEnv?.({ CLAWGW_MCP_AUTOSTART: "false" }), false);
  assert.equal(mcp.mcpAutostartEnabledFromEnv?.({ CLAWGW_MCP_AUTOSTART: "0" }), false);
});

test("MCP initialized notification does not reply", async () => {
  const response = await handleMcpMessage(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      ensureGateway: async () => "ignored",
      statusText: async () => "ignored",
    },
  );

  assert.equal(response, undefined);
});

test("MCP tools list exposes only minimal gateway controls", async () => {
  const response = await handleMcpMessage(
    { jsonrpc: "2.0", id: "tools", method: "tools/list" },
    {
      ensureGateway: async () => "ignored",
      statusText: async () => "ignored",
    },
  );

  assert.deepEqual(
    response?.result.tools.map((tool) => tool.name),
    mcpTools.map((tool) => tool.name),
  );
  assert.deepEqual(
    response?.result.tools.map((tool) => tool.name),
    ["clawgw_status", "clawgw_start"],
  );
});

test("MCP tool calls return text content", async () => {
  const status = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "clawgw_status", arguments: {} },
    },
    {
      ensureGateway: async () => "started",
      statusText: async () => "Gateway running pid=1234",
    },
  );
  const start = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "clawgw_start", arguments: {} },
    },
    {
      ensureGateway: async () => "Gateway started in background (pid 5678).",
      statusText: async () => "ignored",
    },
  );

  assert.deepEqual(status?.result.content, [{ type: "text", text: "Gateway running pid=1234" }]);
  assert.deepEqual(start?.result.content, [{ type: "text", text: "Gateway started in background (pid 5678)." }]);
});

test("MCP unknown tool returns JSON-RPC error", async () => {
  const response = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "unknown", arguments: {} },
    },
    {
      ensureGateway: async () => "ignored",
      statusText: async () => "ignored",
    },
  );

  assert.equal(response?.error.code, -32602);
  assert.match(response?.error.message, /Unknown tool/);
});
