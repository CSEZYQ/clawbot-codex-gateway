import assert from "node:assert/strict";
import test from "node:test";

import {
  gatewayThreadMcpServerName,
  handleThreadMcpMessage,
  threadMcpServerConfig,
} from "../dist/thread-mcp.js";

test("threadMcpServerConfig builds a per-thread MCP server with thread context", () => {
  const config = threadMcpServerConfig({
    threadId: "thread-123",
    codexHome: "C:\\codex-home",
    entrypointPath: "D:\\app\\dist\\index.js",
  });

  assert.deepEqual(Object.keys(config.mcp_servers), [gatewayThreadMcpServerName]);
  assert.equal(config.mcp_servers[gatewayThreadMcpServerName].command, process.execPath);
  assert.deepEqual(config.mcp_servers[gatewayThreadMcpServerName].args, ["D:\\app\\dist\\index.js", "__thread-mcp"]);
  assert.equal(config.mcp_servers[gatewayThreadMcpServerName].env.CLAWGW_THREAD_ID, "thread-123");
  assert.equal(config.mcp_servers[gatewayThreadMcpServerName].env.CODEX_HOME, "C:\\codex-home");
});

test("threadMcpServerConfig rejects missing thread context", () => {
  assert.throws(
    () => threadMcpServerConfig({ threadId: "  ", entrypointPath: "D:\\app\\dist\\index.js" }),
    /thread id/i,
  );
});

test("thread MCP exposes automation_update as a tool", async () => {
  const response = await handleThreadMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    {
      threadId: "thread-1",
      automationUpdate: () => ({ success: true, contentItems: [{ type: "inputText", text: "unused" }] }),
    },
  );

  assert.equal(response.result.tools.length, 1);
  assert.equal(response.result.tools[0].name, "automation_update");
  assert.match(response.result.tools[0].description, /recurring/i);
});

test("thread MCP routes automation_update calls with the bound thread id", async () => {
  const calls = [];
  const response = await handleThreadMcpMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "automation_update",
        arguments: { mode: "list" },
      },
    },
    {
      threadId: "thread-abc",
      automationUpdate: (args, context) => {
        calls.push({ args, context });
        return { success: true, contentItems: [{ type: "inputText", text: "listed" }], automationId: "auto-1" };
      },
    },
  );

  assert.deepEqual(calls, [
    {
      args: { mode: "list" },
      context: { threadId: "thread-abc", codexHome: undefined },
    },
  ]);
  assert.equal(response.result.isError, false);
  assert.deepEqual(response.result.content, [{ type: "text", text: "listed" }]);
  assert.deepEqual(response.result.structuredContent, { automationId: "auto-1" });
});

test("thread MCP fails automation_update calls without a bound thread id", async () => {
  const response = await handleThreadMcpMessage(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "automation_update", arguments: { mode: "list" } },
    },
    {
      threadId: "",
      automationUpdate: () => {
        throw new Error("should not call");
      },
    },
  );

  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /missing thread id/i);
});
