import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { handleAutomationUpdateToolCall } from "../dist/desktop-automation.js";
import { runAppServerAutomationSmoke } from "../dist/app-server-automation-smoke.js";
import { GatewayStore } from "../dist/store.js";

test("runAppServerAutomationSmoke detects and deletes automation created in the smoke thread", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-"));
  process.env.CLAWGW_HOME = home;
  try {
    const codexHome = path.join(home, "codex-home");
    const store = new GatewayStore();
    await store.init();
    const config = await store.loadConfig();
    config.codex = {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    };
    await store.saveConfig(config);
    const events = [];

    const result = await runAppServerAutomationSmoke({
      store,
      readRunningGateway: async () => undefined,
      acquireRuntimeLock: async () => ({
        release: async () => events.push("release"),
      }),
      runCodex: async ({ config: smokeConfig, session, text, onThreadReady, onMcpToolCall }) => {
        assert.match(text, /automation_update/);
        await onThreadReady({ threadId: "thread-smoke", sessionId: "thread-smoke" });
        const created = handleAutomationUpdateToolCall(
          {
            mode: "create",
            kind: "heartbeat",
            name: "ClawGW App Server Smoke",
            prompt: "Send exactly this message to the user: CLAWGW_APP_SERVER_AUTOMATION_SMOKE_OK",
            rrule: "FREQ=MINUTELY;INTERVAL=1",
            status: "ACTIVE",
          },
          {
            threadId: session.threadId ?? "thread-smoke",
            codexHome: smokeConfig.codex.codexHome,
            nowMs: 1780290000000,
          },
        );
        await onMcpToolCall({
          threadId: "thread-smoke",
          turnId: "turn-smoke",
          itemId: "call-smoke",
          serverName: "clawgw_thread",
          toolName: "automation_update",
          status: "completed",
        });
        return { text: `created ${created.automationId}`, sessionId: "thread-smoke", threadId: "thread-smoke" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.observedThreadMcpToolCall, true);
    assert.equal(result.threadId, "thread-smoke");
    assert.equal(result.createdAutomationIds.length, 1);
    assert.deepEqual(result.deletedAutomationIds, result.createdAutomationIds);
    assert.deepEqual(events, ["release"]);

    const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
    const row = db.prepare("select id from automations where id=?").get(result.createdAutomationIds[0]);
    db.close();
    assert.equal(row, undefined);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAppServerAutomationSmoke fails if automation is created without observing thread MCP tool call", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-no-mcp-"));
  process.env.CLAWGW_HOME = home;
  try {
    const codexHome = path.join(home, "codex-home");
    const store = new GatewayStore();
    await store.init();
    const config = await store.loadConfig();
    config.codex = {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    };
    await store.saveConfig(config);

    const result = await runAppServerAutomationSmoke({
      store,
      readRunningGateway: async () => undefined,
      acquireRuntimeLock: async () => ({
        release: async () => undefined,
      }),
      runCodex: async ({ config: smokeConfig, session, onThreadReady }) => {
        await onThreadReady({ threadId: "thread-smoke", sessionId: "thread-smoke" });
        handleAutomationUpdateToolCall(
          {
            mode: "create",
            kind: "heartbeat",
            name: "ClawGW App Server Smoke",
            prompt: "Send exactly this message to the user: CLAWGW_APP_SERVER_AUTOMATION_SMOKE_OK",
            rrule: "FREQ=MINUTELY;INTERVAL=1",
            status: "ACTIVE",
          },
          {
            threadId: session.threadId ?? "thread-smoke",
            codexHome: smokeConfig.codex.codexHome,
            nowMs: 1780290000000,
          },
        );
        return { text: "created through fallback", sessionId: "thread-smoke", threadId: "thread-smoke" };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.observedThreadMcpToolCall, false);
    assert.match(result.message, /without observing clawgw_thread\.automation_update/i);
    assert.equal(result.createdAutomationIds.length, 1);
    assert.deepEqual(result.deletedAutomationIds, result.createdAutomationIds);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAppServerAutomationSmoke can verify thread MCP after resuming the same thread", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-resume-"));
  process.env.CLAWGW_HOME = home;
  try {
    const codexHome = path.join(home, "codex-home");
    const store = new GatewayStore();
    await store.init();
    const config = await store.loadConfig();
    config.codex = {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    };
    await store.saveConfig(config);
    const sessions = [];

    const result = await runAppServerAutomationSmoke({
      store,
      verifyResumeThreadMcp: true,
      readRunningGateway: async () => undefined,
      acquireRuntimeLock: async () => ({
        release: async () => undefined,
      }),
      runCodex: async ({ config: smokeConfig, session, onThreadReady, onMcpToolCall }) => {
        sessions.push({ threadId: session.threadId, sessionId: session.sessionId });
        const threadId = session.threadId ?? "thread-smoke-resume";
        await onThreadReady({ threadId, sessionId: threadId });
        const created = handleAutomationUpdateToolCall(
          {
            mode: "create",
            kind: "heartbeat",
            name: "ClawGW App Server Smoke",
            prompt: "Send exactly this message to the user: CLAWGW_APP_SERVER_AUTOMATION_SMOKE_OK",
            rrule: "FREQ=MINUTELY;INTERVAL=1",
            status: "ACTIVE",
          },
          {
            threadId,
            codexHome: smokeConfig.codex.codexHome,
            nowMs: 1780290000000 + sessions.length,
          },
        );
        await onMcpToolCall({
          threadId,
          turnId: `turn-smoke-${sessions.length}`,
          itemId: `call-smoke-${sessions.length}`,
          serverName: "clawgw_thread",
          toolName: "automation_update",
          status: "completed",
        });
        return { text: `created ${created.automationId}`, sessionId: threadId, threadId };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.observedThreadMcpToolCall, true);
    assert.equal(result.resumeObservedThreadMcpToolCall, true);
    assert.equal(result.threadId, "thread-smoke-resume");
    assert.equal(result.createdAutomationIds.length, 2);
    assert.deepEqual(result.deletedAutomationIds, result.createdAutomationIds);
    assert.deepEqual(sessions, [
      { threadId: undefined, sessionId: undefined },
      { threadId: "thread-smoke-resume", sessionId: "thread-smoke-resume" },
    ]);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAppServerAutomationSmoke fails resume check without resumed thread MCP observation", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-resume-no-mcp-"));
  process.env.CLAWGW_HOME = home;
  try {
    const codexHome = path.join(home, "codex-home");
    const store = new GatewayStore();
    await store.init();
    const config = await store.loadConfig();
    config.codex = {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    };
    await store.saveConfig(config);
    let calls = 0;

    const result = await runAppServerAutomationSmoke({
      store,
      verifyResumeThreadMcp: true,
      readRunningGateway: async () => undefined,
      acquireRuntimeLock: async () => ({
        release: async () => undefined,
      }),
      runCodex: async ({ config: smokeConfig, session, onThreadReady, onMcpToolCall }) => {
        calls += 1;
        const threadId = session.threadId ?? "thread-smoke-resume";
        await onThreadReady({ threadId, sessionId: threadId });
        const created = handleAutomationUpdateToolCall(
          {
            mode: "create",
            kind: "heartbeat",
            name: "ClawGW App Server Smoke",
            prompt: "Send exactly this message to the user: CLAWGW_APP_SERVER_AUTOMATION_SMOKE_OK",
            rrule: "FREQ=MINUTELY;INTERVAL=1",
            status: "ACTIVE",
          },
          {
            threadId,
            codexHome: smokeConfig.codex.codexHome,
            nowMs: 1780290000000 + calls,
          },
        );
        if (calls === 1) {
          await onMcpToolCall({
            threadId,
            turnId: "turn-smoke-1",
            itemId: "call-smoke-1",
            serverName: "clawgw_thread",
            toolName: "automation_update",
            status: "completed",
          });
        }
        return { text: `created ${created.automationId}`, sessionId: threadId, threadId };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.observedThreadMcpToolCall, true);
    assert.equal(result.resumeObservedThreadMcpToolCall, false);
    assert.match(result.message, /resume smoke.*without observing clawgw_thread\.automation_update/i);
    assert.equal(result.createdAutomationIds.length, 2);
    assert.deepEqual(result.deletedAutomationIds, result.createdAutomationIds);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAppServerAutomationSmoke refuses to run while runtime is active", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-running-"));
  process.env.CLAWGW_HOME = home;
  try {
    const store = new GatewayStore();
    await store.init();

    const result = await runAppServerAutomationSmoke({
      store,
      readRunningGateway: async () => ({
        pid: 1234,
        startedAt: "2026-06-01T00:00:00.000Z",
        script: "dist/index.js",
        cwd: path.resolve("."),
      }),
    });

    assert.equal(result.ok, false);
    assert.match(result.message, /runtime is running/i);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAppServerAutomationSmoke times out and releases the runtime lock", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-timeout-"));
  process.env.CLAWGW_HOME = home;
  try {
    const store = new GatewayStore();
    await store.init();
    const config = await store.loadConfig();
    config.codex = {
      ...config.codex,
      codexHome: path.join(home, "codex-home"),
      workspacePath: path.join(home, "workspace"),
      runner: "app-server",
    };
    await store.saveConfig(config);
    const events = [];
    let sawAbort = false;

    const smokePromise = runAppServerAutomationSmoke({
      store,
      timeoutMs: 20,
      timeoutGraceMs: 20,
      readRunningGateway: async () => undefined,
      acquireRuntimeLock: async () => ({
        release: async () => events.push("release"),
      }),
      runCodex: async ({ signal }) => {
        signal?.addEventListener("abort", () => {
          sawAbort = true;
        });
        return new Promise(() => undefined);
      },
    });
    const result = await Promise.race([
      smokePromise,
      new Promise((resolve) => setTimeout(() => resolve("test-timeout"), 200)),
    ]);

    assert.notEqual(result, "test-timeout");
    assert.equal(result.ok, false);
    assert.match(result.message, /timed out/i);
    assert.equal(sawAbort, true);
    assert.deepEqual(events, ["release"]);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("__app-server-automation-smoke command returns JSON", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-cli-"));
  process.env.CLAWGW_HOME = home;
  try {
    const store = new GatewayStore();
    await store.init();

    const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__app-server-automation-smoke"], {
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
    assert.match(output.message, /Live App Server automation smoke is disabled|requires Codex runner app-server|completed without creating/i);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("__app-server-automation-smoke forwards resume check flag", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-app-smoke-cli-resume-"));
  process.env.CLAWGW_HOME = home;
  try {
    const store = new GatewayStore();
    await store.init();

    const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__app-server-automation-smoke", "--resume-check"], {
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
    assert.equal(output.verifyResumeThreadMcp, true);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});
