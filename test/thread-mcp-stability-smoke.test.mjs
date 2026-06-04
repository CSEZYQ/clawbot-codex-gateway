import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseThreadMcpStabilitySmokeArgs, runThreadMcpStabilitySmoke } from "../dist/thread-mcp-stability-smoke.js";

function runtime(pid) {
  return {
    pid,
    startedAt: "2026-06-01T00:00:00.000Z",
    script: "D:/app/dist/index.js",
    cwd: "D:/app",
  };
}

function smokeResult(threadId) {
  return {
    ok: true,
    message: "App Server automation smoke passed, including same-thread resume check.",
    threadId,
    createdAutomationIds: [`automation-${threadId}`],
    deletedAutomationIds: [`automation-${threadId}`],
    verifyResumeThreadMcp: true,
    observedThreadMcpToolCall: true,
    mcpToolCalls: [],
    resumeObservedThreadMcpToolCall: true,
    resumeMcpToolCalls: [],
  };
}

test("runThreadMcpStabilitySmoke stops runtime, runs resume smoke, and restarts each cycle", async () => {
  const events = [];
  const env = { CLAWGW_ALLOW_LIVE_APP_SERVER_SMOKE: "1" };
  const runtimes = [runtime(101), runtime(202)];
  const smokeInputs = [];

  const result = await runThreadMcpStabilitySmoke({
    cycles: 2,
    env,
    readRunningGateway: async () => {
      events.push("read");
      return runtimes.shift();
    },
    stopRuntime: async (running) => {
      events.push(`stop:${running.pid}`);
      return `Stopped pid ${running.pid}.`;
    },
    runSmoke: async (input) => {
      events.push(`smoke:${input.verifyResumeThreadMcp}`);
      smokeInputs.push(input);
      return smokeResult(`thread-${smokeInputs.length}`);
    },
    startGateway: async () => {
      events.push("start");
      return "Gateway started in background (pid 999).";
    },
    statusText: async () => {
      events.push("status");
      return "Gateway running pid=999; build=current; active accounts=2; total accounts=2.";
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.cycles, 2);
  assert.match(result.message, /passed/i);
  assert.deepEqual(events, [
    "read",
    "stop:101",
    "smoke:true",
    "start",
    "status",
    "read",
    "stop:202",
    "smoke:true",
    "start",
    "status",
  ]);
  assert.equal(smokeInputs.length, 2);
  assert.equal(smokeInputs[0].env, env);
  assert.equal(smokeInputs[0].verifyResumeThreadMcp, true);
  assert.equal(result.results[0].stoppedRuntimePid, 101);
  assert.equal(result.results[0].smoke?.threadId, "thread-1");
  assert.equal(result.results[1].stoppedRuntimePid, 202);
  assert.equal(result.results[1].smoke?.threadId, "thread-2");
});

test("runThreadMcpStabilitySmoke restarts gateway even when a cycle fails", async () => {
  const events = [];

  const result = await runThreadMcpStabilitySmoke({
    cycles: 1,
    readRunningGateway: async () => runtime(303),
    stopRuntime: async (running) => {
      events.push(`stop:${running.pid}`);
      return `Stopped pid ${running.pid}.`;
    },
    runSmoke: async () => {
      events.push("smoke");
      throw new Error("thread MCP did not start");
    },
    startGateway: async () => {
      events.push("start");
      return "Gateway started in background (pid 404).";
    },
    statusText: async () => {
      events.push("status");
      return "Gateway running pid=404; build=current; active accounts=2; total accounts=2.";
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /failed/i);
  assert.deepEqual(events, ["stop:303", "smoke", "start", "status"]);
  assert.equal(result.results[0].error, "thread MCP did not start");
  assert.equal(result.results[0].startMessage, "Gateway started in background (pid 404).");
  assert.match(result.results[0].statusText ?? "", /running pid=404/);
});

test("parseThreadMcpStabilitySmokeArgs clamps hidden smoke cycle count", () => {
  assert.deepEqual(parseThreadMcpStabilitySmokeArgs([]), { cycles: 2 });
  assert.deepEqual(parseThreadMcpStabilitySmokeArgs(["--cycles", "3"]), { cycles: 3 });
  assert.deepEqual(parseThreadMcpStabilitySmokeArgs(["--cycles", "0"]), { cycles: 1 });
  assert.deepEqual(parseThreadMcpStabilitySmokeArgs(["--cycles", "99"]), { cycles: 10 });
  assert.deepEqual(parseThreadMcpStabilitySmokeArgs(["--cycles", "nope"]), { cycles: 2 });
});

test("__thread-mcp-stability-smoke command returns JSON without live opt-in", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-thread-mcp-stability-cli-"));

  const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__thread-mcp-stability-smoke", "--cycles", "1"], {
    cwd: path.resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      CLAWGW_HOME: home,
    },
  });

  assert.notEqual(result.stdout.trim(), "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, false);
  assert.equal(output.cycles, 1);
  assert.equal(output.results.length, 1);
  assert.equal(output.results[0].smoke.verifyResumeThreadMcp, true);
  assert.match(output.message, /Live App Server automation smoke is disabled|requires Codex runner app-server/i);
});
