import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CodexAppServerRunner,
  agentMessageStreamKey,
  finalMessageFromTurn,
  gatewayDeveloperInstructions,
  gatewayMcpElicitationResult,
  normalizedCompletedTurnThreadId,
} from "../dist/codex-app-server.js";
import { AppServerTurnStopper, stopPolicyFromEnv } from "../dist/app-server-stop.js";
import { gatewayThreadMcpServerName } from "../dist/thread-mcp.js";

test("App Server runner prefers final answer agent messages", () => {
  const text = finalMessageFromTurn({
    id: "turn-1",
    items: [
      { type: "agentMessage", id: "a", text: "working", phase: "commentary" },
      { type: "agentMessage", id: "b", text: "final text", phase: "final_answer" },
    ],
  });

  assert.equal(text, "final text");
});

test("App Server runner falls back to the latest agent message when phase is unknown", () => {
  const text = finalMessageFromTurn({
    id: "turn-1",
    items: [
      { type: "agentMessage", id: "a", text: "first", phase: null },
      { type: "commandExecution", id: "cmd" },
      { type: "agentMessage", id: "b", text: "latest", phase: null },
    ],
  });

  assert.equal(text, "latest");
});

test("App Server runner counts streamed final-answer messages separately from commentary", async () => {
  const client = fakeAppServerClient("stream-final", {
    agentMessages: [
      { type: "agentMessage", id: "msg-commentary", text: "working", phase: "commentary" },
      { type: "agentMessage", id: "msg-final", text: "done", phase: "final_answer" },
    ],
    finalText: "done",
  });
  const streamed = [];
  const runner = new CodexAppServerRunner({ startClient: async () => client });

  const output = await runner.run({
    accountId: "wx",
    text: "task",
    session: { accountId: "wx", threadId: "thread-stream-final", sessionId: "thread-stream-final", updatedAt: "now" },
    config: appServerTestConfig(),
    onAgentMessage: async (message) => {
      streamed.push(message.text);
    },
  });

  assert.deepEqual(streamed, ["working", "done"]);
  assert.equal(output.streamedMessageCount, 2);
  assert.equal(output.streamedFinalMessageCount, 1);
});

test("App Server streamed agent-message dedupe key includes phase", () => {
  assert.notEqual(
    agentMessageStreamKey({ type: "agentMessage", id: "msg-1", text: "working", phase: "commentary" }),
    agentMessageStreamKey({ type: "agentMessage", id: "msg-1", text: "done", phase: "final_answer" }),
  );
  assert.equal(
    agentMessageStreamKey({ type: "agentMessage", id: "msg-1", text: "done", phase: "final_answer" }),
    agentMessageStreamKey({ type: "agentMessage", id: "msg-1", text: "done again", phase: "final_answer" }),
  );
});

test("gateway instructions require Desktop automation for persistent schedules", () => {
  const instructions = gatewayDeveloperInstructions();

  assert.match(instructions, /persistent|continuous/i);
  assert.match(instructions, /automation_update/);
  assert.match(instructions, /Do not simulate persistent/i);
  assert.match(instructions, /second-level/i);
});

test("gatewayMcpElicitationResult accepts only gateway-owned MCP tool calls", () => {
  assert.deepEqual(
    gatewayMcpElicitationResult({
      method: "mcpServer/elicitation/request",
      params: {
        serverName: gatewayThreadMcpServerName,
        _meta: { codex_approval_kind: "mcp_tool_call" },
      },
    }),
    { action: "accept", content: {} },
  );

  assert.deepEqual(
    gatewayMcpElicitationResult({
      method: "mcpServer/elicitation/request",
      params: {
        serverName: "notion",
        _meta: { codex_approval_kind: "mcp_tool_call" },
      },
    }),
    { action: "decline", content: null },
  );

  assert.equal(
    gatewayMcpElicitationResult({
      method: "item/tool/call",
      params: {
        serverName: gatewayThreadMcpServerName,
        _meta: { codex_approval_kind: "mcp_tool_call" },
      },
    }),
    undefined,
  );
});

test("normalizedCompletedTurnThreadId preserves normalized thread id for aborted turns", () => {
  const message = {
    method: "codex/event/turn_aborted",
    params: {
      thread_id: "thread-aborted",
      msg: {
        type: "turn_aborted",
        turn_id: "turn-aborted",
        reason: "user_stop",
      },
    },
  };
  const normalized = {
    kind: "turnAborted",
    threadId: "thread-aborted",
    turn: { id: "turn-aborted", status: "aborted" },
  };

  assert.equal(normalizedCompletedTurnThreadId(message, normalized), "thread-aborted");
});

test("App Server runner reports MCP tool calls from the active turn", async () => {
  const client = fakeAppServerClient("mcp-tool-call", {
    mcpToolCalls: [
      {
        threadId: "thread-mcp-tool-call",
        turnId: "turn-mcp-tool-call",
        itemId: "call-1",
        serverName: gatewayThreadMcpServerName,
        toolName: "automation_update",
        status: "completed",
      },
    ],
    finalText: "tool call observed",
  });
  const calls = [];
  const runner = new CodexAppServerRunner({ startClient: async () => client });

  const output = await runner.run({
    accountId: "wx",
    text: "create automation",
    session: { accountId: "wx", threadId: "thread-mcp-tool-call", model: "gpt-test" },
    config: appServerTestConfig(),
    onMcpToolCall: async (call) => {
      calls.push(call);
    },
  });

  assert.equal(output.text, "tool call observed");
  assert.deepEqual(calls, [
    {
      threadId: "thread-mcp-tool-call",
      turnId: "turn-mcp-tool-call",
      itemId: "call-1",
      serverName: gatewayThreadMcpServerName,
      toolName: "automation_update",
      status: "completed",
    },
  ]);
});

test("AppServerTurnStopper interrupts first and force closes after the grace window", async () => {
  const calls = [];
  const stopper = new AppServerTurnStopper({
    graceMs: 10,
    forceRestartOnStuck: true,
    interrupt: async () => {
      calls.push("interrupt");
    },
    forceClose: () => {
      calls.push("force-close");
    },
  });

  stopper.requestStop();
  stopper.requestStop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  stopper.clear();

  assert.deepEqual(calls, ["interrupt", "force-close"]);
});

test("AppServerTurnStopper can disable force close for rollback", async () => {
  const calls = [];
  const stopper = new AppServerTurnStopper({
    graceMs: 10,
    forceRestartOnStuck: false,
    interrupt: async () => {
      calls.push("interrupt");
    },
    forceClose: () => {
      calls.push("force-close");
    },
  });

  stopper.requestStop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  stopper.clear();

  assert.deepEqual(calls, ["interrupt"]);
  assert.deepEqual(stopPolicyFromEnv({ CLAWGW_APP_SERVER_FORCE_RESTART_ON_STOP: "0" }), {
    graceMs: 3000,
    forceRestartOnStuck: false,
  });
});

test("CodexAppServerRunner force closes a stuck stopped turn and resumes the same thread on the next run", async () => {
  const fakeCodexPath = path.join(os.tmpdir(), "clawgw-no-real-codex.js");
  await fs.writeFile(fakeCodexPath, "process.exit(42);\n", "utf8");
  const originalCodexPath = process.env.CODEX_CLI_PATH;
  process.env.CODEX_CLI_PATH = fakeCodexPath;

  try {
    const stuckClient = fakeAppServerClient("stuck", { stuck: true, turnId: "turn-stuck" });
    const recoveredClient = fakeAppServerClient("recovered", {
      turnId: "turn-recovered",
      finalText: "same thread recovered",
    });
    const clients = [stuckClient, recoveredClient];
    const runner = new CodexAppServerRunner({
      startClient: async () => clients.shift(),
      stopPolicy: () => ({ graceMs: 10, forceRestartOnStuck: true }),
    });
    const input = {
      accountId: "wx",
      text: "long task",
      session: { accountId: "wx", threadId: "thread-1" },
      config: appServerTestConfig(),
    };

    const firstRun = runner.run(input);
    await stuckClient.turnStarted;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(runner.stop("wx"), true);
    await assert.rejects(firstRun, /stopped/i);
    assert.equal(stuckClient.requests.some((request) => request.method === "turn/interrupt"), true);
    assert.equal(stuckClient.closeCalls > 0, true);

    const output = await runner.run({ ...input, text: "next task" });

    assert.equal(output.text, "same thread recovered");
    assert.equal(output.threadId, "thread-1");
    assert.equal(
      recoveredClient.requests.find((request) => request.method === "thread/resume")?.params.threadId,
      "thread-1",
    );
  } finally {
    if (originalCodexPath === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = originalCodexPath;
    await fs.rm(fakeCodexPath, { force: true });
  }
});

test("CodexAppServerRunner reports a fresh thread before starting its first turn", async () => {
  const startClient = fakeAppServerClient("fresh-start", { startThreadId: "thread-fresh" });
  const runClient = fakeAppServerClient("fresh-run", { finalText: "fresh ok" });
  const clients = [startClient, runClient];
  const readyThreads = [];
  const runner = new CodexAppServerRunner({
    startClient: async () => clients.shift(),
  });

  const output = await runner.run({
    accountId: "wx",
    text: "first task",
    session: { accountId: "wx", updatedAt: "now" },
    config: appServerTestConfig(),
    onThreadReady: async (thread) => {
      assert.equal(runClient.requests.some((request) => request.method === "turn/start"), false);
      readyThreads.push(thread);
    },
  });

  assert.equal(output.threadId, "thread-fresh");
  assert.deepEqual(readyThreads, [{ threadId: "thread-fresh", sessionId: "thread-fresh" }]);
});

test("CodexAppServerRunner returns false when steering request gets stuck", async () => {
  const client = fakeAppServerClient("stuck-steer", {
    stuck: true,
    turnId: "turn-stuck-steer",
    hangSteer: true,
  });
  const runner = new CodexAppServerRunner({
    startClient: async () => client,
    steerTimeoutMs: 10,
    stopPolicy: () => ({ graceMs: 50, forceRestartOnStuck: true }),
  });

  const run = runner.run({
    accountId: "wx",
    text: "long task",
    session: { accountId: "wx", threadId: "thread-1" },
    config: appServerTestConfig(),
  });
  await client.turnStarted;
  await new Promise((resolve) => setImmediate(resolve));

  const steered = await Promise.race([runner.steer("wx", "correct it"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 50))]);

  assert.equal(steered, false);
  assert.deepEqual(
    client.requests.find((request) => request.method === "turn/steer")?.params,
    {
      threadId: "thread-1",
      expectedTurnId: "turn-stuck-steer",
      input: [{ type: "text", text: "correct it", text_elements: [] }],
    },
  );

  runner.stop("wx");
  await assert.rejects(run, /stopped/i);
});

test("CodexAppServerRunner closes startup clients when aborted before turn starts", async () => {
  const baseClient = fakeAppServerClient("abort-start", { startThreadId: "thread-abort-start" });
  const resumeClient = fakeAppServerClient("abort-resume", { hangResume: true });
  const clients = [baseClient, resumeClient];
  const controller = new AbortController();
  const runner = new CodexAppServerRunner({
    startClient: async () => clients.shift(),
  });

  const run = runner.run({
    accountId: "wx-abort",
    text: "diagnostic task",
    session: { accountId: "wx-abort", updatedAt: "now" },
    config: appServerTestConfig(),
    signal: controller.signal,
  });
  await resumeClient.resumeStarted;
  controller.abort();

  await assert.rejects(
    Promise.race([
      run,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("runner did not stop")), 200)),
    ]),
    /stopped/i,
  );
  assert.equal(baseClient.closeCalls > 0, true);
  assert.equal(resumeClient.closeCalls > 0, true);
});

test("CodexAppServerRunner can disable per-thread MCP injection as a rollback path", async () => {
  const previous = process.env.CLAWGW_THREAD_MCP_ENABLED;
  process.env.CLAWGW_THREAD_MCP_ENABLED = "0";
  try {
    const resumeClient = fakeAppServerClient("resume", {
      turnId: "turn-rollback",
      finalText: "rollback ok",
    });
    const clients = [resumeClient];
    const runner = new CodexAppServerRunner({
      startClient: async () => clients.shift(),
    });

    const output = await runner.run({
      accountId: "wx",
      text: "schedule something",
      session: { accountId: "wx", threadId: "thread-rollback", model: "gpt-test" },
      config: appServerTestConfig(),
    });
    const resume = resumeClient.requests.find((request) => request.method === "thread/resume");

    assert.equal(output.text, "rollback ok");
    assert.equal(resume?.params.threadId, "thread-rollback");
    assert.equal(Object.hasOwn(resume.params, "config"), false);
  } finally {
    if (previous === undefined) delete process.env.CLAWGW_THREAD_MCP_ENABLED;
    else process.env.CLAWGW_THREAD_MCP_ENABLED = previous;
  }
});

test("CodexAppServerRunner uses Desktop dynamic tool injection when thread MCP is disabled", async () => {
  const previous = process.env.CLAWGW_THREAD_MCP_ENABLED;
  process.env.CLAWGW_THREAD_MCP_ENABLED = "0";
  try {
    const resumeClient = fakeAppServerClient("legacy-dynamic", {
      turnId: "turn-legacy-dynamic",
      finalText: "legacy dynamic ok",
    });
    const ensured = [];
    const runner = new CodexAppServerRunner({
      startClient: async () => resumeClient,
      ensureAutomationTool: (threadId) => {
        ensured.push(threadId);
        return true;
      },
    });

    const output = await runner.run({
      accountId: "wx",
      text: "schedule something",
      session: { accountId: "wx", threadId: "thread-legacy", model: "gpt-test" },
      config: appServerTestConfig(),
    });

    assert.equal(output.text, "legacy dynamic ok");
    assert.deepEqual(ensured, ["thread-legacy"]);
  } finally {
    if (previous === undefined) delete process.env.CLAWGW_THREAD_MCP_ENABLED;
    else process.env.CLAWGW_THREAD_MCP_ENABLED = previous;
  }
});

test("CodexAppServerRunner skips Desktop dynamic tool injection for fresh threads while thread MCP is enabled", async () => {
  const previous = process.env.CLAWGW_THREAD_MCP_ENABLED;
  delete process.env.CLAWGW_THREAD_MCP_ENABLED;
  try {
    const baseClient = fakeAppServerClient("thread-mcp-primary-start", {
      startThreadId: "thread-mcp-primary",
      finalText: "unused",
    });
    const resumeClient = fakeAppServerClient("thread-mcp-primary-resume", {
      turnId: "turn-thread-mcp-primary",
      finalText: "thread mcp ok",
    });
    const clients = [baseClient, resumeClient];
    const runner = new CodexAppServerRunner({
      startClient: async () => clients.shift(),
      ensureAutomationTool: () => {
        throw new Error("Desktop dynamic tool should not be ensured for fresh threads when thread MCP is enabled");
      },
    });

    const output = await runner.run({
      accountId: "wx",
      text: "schedule something",
      session: { accountId: "wx", model: "gpt-test" },
      config: appServerTestConfig(),
    });
    const resume = resumeClient.requests.find((request) => request.method === "thread/resume");

    assert.equal(output.text, "thread mcp ok");
    assert.deepEqual(Object.keys(resume.params.config.mcp_servers), [gatewayThreadMcpServerName]);
  } finally {
    if (previous === undefined) delete process.env.CLAWGW_THREAD_MCP_ENABLED;
    else process.env.CLAWGW_THREAD_MCP_ENABLED = previous;
  }
});

test("CodexAppServerRunner keeps Desktop dynamic fallback for existing threads while thread MCP is enabled", async () => {
  const previous = process.env.CLAWGW_THREAD_MCP_ENABLED;
  delete process.env.CLAWGW_THREAD_MCP_ENABLED;
  try {
    const resumeClient = fakeAppServerClient("existing-thread-hybrid-fallback", {
      turnId: "turn-existing-thread-hybrid-fallback",
      finalText: "existing hybrid ok",
    });
    const ensured = [];
    const runner = new CodexAppServerRunner({
      startClient: async () => resumeClient,
      ensureAutomationTool: (threadId) => {
        ensured.push(threadId);
        return true;
      },
    });

    const output = await runner.run({
      accountId: "wx",
      text: "schedule something",
      session: { accountId: "wx", threadId: "thread-existing-hybrid", model: "gpt-test" },
      config: appServerTestConfig(),
    });
    const resume = resumeClient.requests.find((request) => request.method === "thread/resume");

    assert.equal(output.text, "existing hybrid ok");
    assert.deepEqual(ensured, ["thread-existing-hybrid"]);
    assert.deepEqual(Object.keys(resume.params.config.mcp_servers), [gatewayThreadMcpServerName]);
  } finally {
    if (previous === undefined) delete process.env.CLAWGW_THREAD_MCP_ENABLED;
    else process.env.CLAWGW_THREAD_MCP_ENABLED = previous;
  }
});

test("CodexAppServerRunner reports unhealthy thread MCP startup status", async () => {
  const previous = process.env.CLAWGW_THREAD_MCP_ENABLED;
  delete process.env.CLAWGW_THREAD_MCP_ENABLED;
  try {
    const resumeClient = fakeAppServerClient("thread-mcp-failed-status", {
      turnId: "turn-thread-mcp-failed-status",
      finalText: "fallback explanation",
      mcpStatus: {
        serverName: gatewayThreadMcpServerName,
        status: "failed",
        message: "spawn ENOENT",
      },
    });
    const statuses = [];
    const runner = new CodexAppServerRunner({
      startClient: async () => resumeClient,
    });

    const output = await runner.run({
      accountId: "wx",
      text: "create automation",
      session: { accountId: "wx", threadId: "thread-mcp-failed", model: "gpt-test" },
      config: appServerTestConfig(),
      onThreadMcpStatus: async (status) => {
        statuses.push(status);
      },
    });

    assert.equal(output.text, "fallback explanation");
    assert.deepEqual(statuses, [
      {
        threadId: "thread-mcp-failed",
        serverName: gatewayThreadMcpServerName,
        status: "failed",
        message: "spawn ENOENT",
        action: "set_CLAWGW_THREAD_MCP_ENABLED_0",
      },
    ]);
  } finally {
    if (previous === undefined) delete process.env.CLAWGW_THREAD_MCP_ENABLED;
    else process.env.CLAWGW_THREAD_MCP_ENABLED = previous;
  }
});

test("CodexAppServerRunner resumes existing threads without starting an unused base client", async () => {
  const resumeClient = fakeAppServerClient("resume", {
    turnId: "turn-existing",
    finalText: "existing thread ok",
  });
  let startedClients = 0;
  const runner = new CodexAppServerRunner({
    startClient: async () => {
      startedClients += 1;
      if (startedClients > 1) throw new Error("unexpected extra app-server client");
      return resumeClient;
    },
  });

  const output = await runner.run({
    accountId: "wx",
    text: "use existing thread",
    session: { accountId: "wx", threadId: "thread-existing", model: "gpt-test" },
    config: appServerTestConfig(),
  });

  assert.equal(output.text, "existing thread ok");
  assert.equal(output.threadId, "thread-existing");
  assert.equal(startedClients, 1);
  assert.equal(resumeClient.requests.some((request) => request.method === "thread/start"), false);
  assert.equal(
    resumeClient.requests.find((request) => request.method === "thread/resume")?.params.threadId,
    "thread-existing",
  );
});

test("CodexAppServerRunner reports existing-thread resume failures before fresh fallback", async () => {
  const failingResumeClient = fakeAppServerClient("resume-fail", {
    failResume: "no rollout found for thread id thread-missing",
  });
  const baseClient = fakeAppServerClient("fallback-start", {
    startThreadId: "thread-fallback",
  });
  const fallbackResumeClient = fakeAppServerClient("fallback-resume", {
    turnId: "turn-fallback",
    finalText: "fallback ok",
  });
  const clients = [failingResumeClient, baseClient, fallbackResumeClient];
  const resumeFailures = [];
  const runner = new CodexAppServerRunner({
    startClient: async () => clients.shift(),
  });

  const output = await runner.run({
    accountId: "wx",
    text: "use existing thread",
    session: { accountId: "wx", threadId: "thread-missing", model: "gpt-test" },
    config: appServerTestConfig(),
    onThreadResumeFailed: async (event) => {
      resumeFailures.push(event);
    },
  });

  assert.equal(output.text, "fallback ok");
  assert.equal(output.threadId, "thread-fallback");
  assert.deepEqual(resumeFailures, [
    {
      threadId: "thread-missing",
      error: "no rollout found for thread id thread-missing",
    },
  ]);
  assert.equal(failingResumeClient.closeCalls > 0, true);
});

test("CodexAppServerRunner waits for a late final message after tool-only completion", async () => {
  const resumeClient = fakeAppServerClient("late-final", {
    turnId: "turn-late-final",
    finalText: "",
    listFinalText: "SMOKE_CREATED auto-1",
    listFinalTextAfterAttempts: 2,
  });
  const runner = new CodexAppServerRunner({
    startClient: async () => resumeClient,
    finalMessageRetryDelaysMs: [0, 0],
  });

  const output = await runner.run({
    accountId: "wx",
    text: "create automation",
    session: { accountId: "wx", threadId: "thread-existing", model: "gpt-test" },
    config: appServerTestConfig(),
  });

  const listCalls = resumeClient.requests.filter((request) => request.method === "thread/turns/items/list");
  assert.equal(output.text, "SMOKE_CREATED auto-1");
  assert.equal(listCalls.length, 2);
}
);

test("CodexAppServerRunner falls back to the session task_complete message when App Server items stay empty", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-session-final-"));
  const threadId = "thread-log-final";
  const turnId = "turn-log-final";
  const sessionDir = path.join(codexHome, "sessions", "2026", "06", "01");
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(
    path.join(sessionDir, `rollout-2026-06-01T00-00-00-${threadId}.jsonl`),
    `${JSON.stringify({
      timestamp: "2026-06-01T00:00:03.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: turnId,
        last_agent_message: "SMOKE_CREATED auto-log",
      },
    })}\n`,
    "utf8",
  );

  try {
    const resumeClient = fakeAppServerClient("session-final", {
      turnId,
      finalText: "",
      listFinalText: "",
    });
    const config = appServerTestConfig();
    config.codex.codexHome = codexHome;
    const runner = new CodexAppServerRunner({
      startClient: async () => resumeClient,
      finalMessageRetryDelaysMs: [0],
    });

    const output = await runner.run({
      accountId: "wx",
      text: "create automation",
      session: { accountId: "wx", threadId, model: "gpt-test" },
      config,
    });

    assert.equal(output.text, "SMOKE_CREATED auto-log");
  } finally {
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});

test("CodexAppServerRunner starts fresh threads then resumes with per-thread MCP config", async () => {
  const baseClient = fakeAppServerClient("base", { startThreadId: "thread-new" });
  const resumeClient = fakeAppServerClient("resume", {
    turnId: "turn-new",
    finalText: "new thread ok",
  });
  const clients = [baseClient, resumeClient];
  const runner = new CodexAppServerRunner({
    startClient: async () => clients.shift(),
  });

  const output = await runner.run({
    accountId: "wx-new",
    text: "create a recurring reminder",
    session: { accountId: "wx-new", model: "gpt-test" },
    config: appServerTestConfig(),
  });
  const start = baseClient.requests.find((request) => request.method === "thread/start");
  const resume = resumeClient.requests.find((request) => request.method === "thread/resume");

  assert.equal(output.text, "new thread ok");
  assert.equal(output.threadId, "thread-new");
  assert.equal(Object.hasOwn(start.params, "config"), false);
  assert.equal(resume.params.threadId, "thread-new");
  assert.deepEqual(Object.keys(resume.params.config.mcp_servers), [gatewayThreadMcpServerName]);
  assert.equal(
    resume.params.config.mcp_servers[gatewayThreadMcpServerName].env.CLAWGW_THREAD_ID,
    "thread-new",
  );
});

test("CodexAppServerRunner can start ephemeral fresh threads for diagnostics", async () => {
  const baseClient = fakeAppServerClient("ephemeral-base", { startThreadId: "thread-ephemeral" });
  const resumeClient = fakeAppServerClient("ephemeral-resume", {
    turnId: "turn-ephemeral",
    finalText: "ephemeral ok",
  });
  const clients = [baseClient, resumeClient];
  const runner = new CodexAppServerRunner({
    startClient: async () => clients.shift(),
    ephemeralThreads: true,
  });

  const output = await runner.run({
    accountId: "wx-smoke",
    text: "diagnostic task",
    session: { accountId: "wx-smoke", model: "gpt-test" },
    config: appServerTestConfig(),
  });
  const start = baseClient.requests.find((request) => request.method === "thread/start");

  assert.equal(output.text, "ephemeral ok");
  assert.equal(start.params.ephemeral, true);
});

function appServerTestConfig() {
  return {
    version: 1,
    baseUrl: "https://ilinkai.weixin.qq.com",
    endpointPrefix: "ilink/bot",
    botAgent: "test",
    codex: {
      codexHome: "C:/Users/Test/.codex",
      workspaceName: "clawbot-codex-gateway-project",
      workspacePath: "C:/Users/Test/.codex/clawbot-codex-gateway-project",
      modelMode: "auto",
      speedTier: "standard",
      permissionMode: "review",
      disableCodexMemories: true,
      runner: "app-server",
    },
  };
}

function fakeAppServerClient(label, options = {}) {
  let closeCalls = 0;
  let rejectWait;
  let rejectResume;
  let resumeStartedResolve;
  let turnStartedResolve;
  const resumeStarted = new Promise((resolve) => {
    resumeStartedResolve = resolve;
  });
  const turnStarted = new Promise((resolve) => {
    turnStartedResolve = resolve;
  });
  const requests = [];
  const turnId = options.turnId ?? `turn-${label}`;
  let listAttempts = 0;
  return {
    requests,
    resumeStarted,
    turnStarted,
    get closeCalls() {
      return closeCalls;
    },
    async request(method, params) {
      requests.push({ method, params });
      if (method === "thread/start" && options.startThreadId) {
        return { thread: { id: options.startThreadId, sessionId: options.startThreadId } };
      }
      if (method === "thread/resume") {
        resumeStartedResolve();
        if (options.failResume) throw new Error(options.failResume);
        if (options.hangResume) {
          return new Promise((_resolve, reject) => {
            rejectResume = reject;
          });
        }
        return { thread: { id: params.threadId, sessionId: params.threadId } };
      }
      if (method === "thread/name/set") return {};
      if (method === "turn/start") {
        turnStartedResolve();
        return { turn: { id: turnId } };
      }
      if (method === "turn/interrupt") {
        if (options.stuck) return new Promise(() => undefined);
        return {};
      }
      if (method === "turn/steer") {
        if (options.hangSteer) return new Promise(() => undefined);
        if (options.failSteer) throw new Error(options.failSteer);
        return {};
      }
      if (method === "thread/turns/items/list") {
        listAttempts += 1;
        const readyAt = options.listFinalTextAfterAttempts ?? 1;
        const text = listAttempts >= readyAt ? options.listFinalText : "";
        return {
          data: text ? [{ type: "agentMessage", id: `${turnId}-listed-final`, text, phase: "final_answer" }] : [],
        };
      }
      throw new Error(`Unexpected fake App Server request: ${method}`);
    },
    waitForTurn() {
      if (options.stuck) {
        return new Promise((_resolve, reject) => {
          rejectWait = reject;
        });
      }
      return Promise.resolve({
        id: turnId,
        status: "completed",
        items: options.finalText
          ? [{ type: "agentMessage", id: `${turnId}-final`, text: options.finalText, phase: "final_answer" }]
          : [],
      });
    },
    watchAgentMessages(_threadId, _turnId, handler) {
      for (const message of options.agentMessages ?? []) handler(message);
      return () => undefined;
    },
    watchMcpToolCalls(_threadId, _turnId, handler) {
      for (const call of options.mcpToolCalls ?? []) handler(call);
      return () => undefined;
    },
    mcpServerStatus(serverName) {
      if (options.mcpStatus?.serverName !== serverName) return undefined;
      return options.mcpStatus;
    },
    close() {
      closeCalls += 1;
      rejectResume?.(new Error("Codex App Server exited with code unknown."));
      rejectWait?.(new Error("Codex App Server exited with code unknown."));
    },
  };
}
