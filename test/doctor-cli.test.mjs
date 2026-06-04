import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("doctor includes automation readiness and thread MCP diagnostics", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-doctor-"));
  const codexHome = path.join(home, "codex-home");
  const fakeCodex = path.join(home, "codex.js");
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(
    fakeCodex,
    [
      "#!/usr/bin/env node",
      "if (process.argv.includes('--version')) { console.log('codex-cli test'); process.exit(0); }",
      "console.log(JSON.stringify({ models: [] }));",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    path.join(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        baseUrl: "https://ilinkai.weixin.qq.com",
        endpointPrefix: "ilink/bot",
        botAgent: "test",
        codex: {
          codexHome,
          workspaceName: "clawbot-codex-gateway-project",
          workspacePath: path.join(codexHome, "clawbot-codex-gateway-project"),
          runner: "app-server",
          modelMode: "manual",
          model: "gpt-test",
          reasoningEffort: "xhigh",
          speedTier: "standard",
          permissionMode: "review",
          disableCodexMemories: true,
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(
    path.join(home, "accounts.json"),
    JSON.stringify(
      [
        {
          accountId: "wx-1",
          token: "token",
          label: "WeChat One",
          enabled: true,
          authStatus: "ok",
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(
    path.join(home, "sessions.json"),
    JSON.stringify(
      {
        "wx-1": {
          accountId: "wx-1",
          sessionId: "thread-1",
          threadId: "thread-1",
          updatedAt: "2026-06-01T00:00:00.000Z",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.mkdir(path.join(home, "logs"), { recursive: true });
  await fs.writeFile(
    path.join(home, "logs", "gateway.jsonl"),
    [
      JSON.stringify({
        ts: "2026-06-01T00:05:00.000Z",
        event: "automation_bridge_turn_failed",
        accountId: "wx-1",
        automationId: "auto-1",
        runAtMs: 1780272300000,
        error: "Codex turn failed",
      }),
      JSON.stringify({
        ts: "2026-06-01T00:06:00.000Z",
        event: "automation_bridge_no_target",
        accountId: "wx-1",
        automationId: "auto-2",
        runAtMs: 1780272360000,
        reason: "stale_or_missing_context_token",
      }),
      JSON.stringify({
        ts: "2026-06-01T00:07:00.000Z",
        event: "codex_thread_resume_failed_fallback",
        accountId: "wx-1",
        threadId: "thread-old",
        error: "no rollout found for thread id thread-old",
        action: "start_fresh_thread",
      }),
      JSON.stringify({
        ts: "2026-06-01T00:08:00.000Z",
        event: "codex_thread_resume_fallback_recovered",
        accountId: "wx-1",
        oldThreadId: "thread-old",
        newThreadId: "thread-new",
        error: "no rollout found for thread id thread-old",
        action: "start_fresh_thread",
      }),
      JSON.stringify({
        ts: "2026-06-01T00:09:00.000Z",
        event: "codex_thread_mcp_unhealthy",
        accountId: "wx-1",
        threadId: "thread-new",
        serverName: "clawgw_thread",
        status: "failed",
        message: "spawn ENOENT",
        action: "set_CLAWGW_THREAD_MCP_ENABLED_0",
      }),
      "",
    ].join("\n"),
    "utf8",
  );

  const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__doctor"], {
    cwd: path.resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      CLAWGW_HOME: home,
      CODEX_HOME: codexHome,
      CODEX_CLI_PATH: fakeCodex,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Runtime: stopped/);
  assert.match(result.stdout, /App Server stop policy: interrupt grace=3000ms; force restart=enabled; rollback=CLAWGW_APP_SERVER_FORCE_RESTART_ON_STOP=0/);
  assert.match(result.stdout, /App Server streaming delivery: enabled; rollback=CLAWGW_APP_SERVER_STREAMING_DELIVERY=0/);
  assert.match(result.stdout, /Thread MCP: enabled; rollback=CLAWGW_THREAD_MCP_ENABLED=0/);
  assert.match(result.stdout, /Automation tool path: fresh threads=Thread MCP; existing threads=Desktop dynamic fallback \+ Thread MCP/);
  assert.match(result.stdout, /Automations: active=0 paused=0 pending=0 unbound=0/);
  assert.match(result.stdout, /Automation readiness: idle - no active automations/);
  assert.doesNotMatch(result.stdout, /Delivery warning:/);
  assert.doesNotMatch(result.stdout, /Automation delivery issues:/);
  assert.doesNotMatch(result.stdout, /auto-1/);
  assert.doesNotMatch(result.stdout, /auto-2/);
  assert.match(result.stdout, /Codex thread issues: recent=3/);
  assert.match(result.stdout, /codex_thread_mcp_unhealthy: account=wx-1 thread=thread-new at=2026-06-01T00:09:00.000Z detail=server=clawgw_thread status=failed message=spawn ENOENT action=set_CLAWGW_THREAD_MCP_ENABLED_0/);
  assert.match(result.stdout, /codex_thread_resume_fallback_recovered: account=wx-1 thread=thread-old new_thread=thread-new at=2026-06-01T00:08:00.000Z detail=error=no rollout found for thread id thread-old action=start_fresh_thread/);
  assert.match(result.stdout, /codex_thread_resume_failed_fallback: account=wx-1 thread=thread-old at=2026-06-01T00:07:00.000Z detail=error=no rollout found for thread id thread-old action=start_fresh_thread/);

  const disabledResult = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__doctor"], {
    cwd: path.resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      CLAWGW_HOME: home,
      CODEX_HOME: codexHome,
      CODEX_CLI_PATH: fakeCodex,
      CLAWGW_THREAD_MCP_ENABLED: "0",
    },
  });

  assert.equal(disabledResult.status, 0, disabledResult.stderr);
  assert.match(disabledResult.stdout, /Thread MCP: disabled by CLAWGW_THREAD_MCP_ENABLED; fallback=Desktop dynamic-tool path/);
  assert.match(disabledResult.stdout, /Automation tool path: Desktop dynamic-tool fallback only/);

  const gentleStopResult = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__doctor"], {
    cwd: path.resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      CLAWGW_HOME: home,
      CODEX_HOME: codexHome,
      CODEX_CLI_PATH: fakeCodex,
      CLAWGW_APP_SERVER_FORCE_RESTART_ON_STOP: "0",
      CLAWGW_APP_SERVER_INTERRUPT_GRACE_MS: "5000",
    },
  });

  assert.equal(gentleStopResult.status, 0, gentleStopResult.stderr);
  assert.match(gentleStopResult.stdout, /App Server stop policy: interrupt grace=5000ms; force restart=disabled; fallback=gentle interrupt only/);

  const finalOnlyResult = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__doctor"], {
    cwd: path.resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      CLAWGW_HOME: home,
      CODEX_HOME: codexHome,
      CODEX_CLI_PATH: fakeCodex,
      CLAWGW_APP_SERVER_STREAMING_DELIVERY: "0",
    },
  });

  assert.equal(finalOnlyResult.status, 0, finalOnlyResult.stderr);
  assert.match(finalOnlyResult.stdout, /App Server streaming delivery: disabled; fallback=final reply only/);
});

test("doctor warns when the running gateway started before its script changed", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-doctor-stale-"));
  const codexHome = path.join(home, "codex-home");
  const fakeCodex = path.join(home, "codex.js");
  const runtimeScript = path.join(home, "runtime.js");
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(fakeCodex, "if (process.argv.includes('--version')) console.log('codex-cli test'); else console.log(JSON.stringify({ models: [] }));\n", "utf8");
  await fs.writeFile(runtimeScript, "console.log('runtime');\n", "utf8");
  await fs.writeFile(
    path.join(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        baseUrl: "https://ilinkai.weixin.qq.com",
        endpointPrefix: "ilink/bot",
        botAgent: "test",
        codex: {
          codexHome,
          workspaceName: "clawbot-codex-gateway-project",
          workspacePath: path.join(codexHome, "clawbot-codex-gateway-project"),
          runner: "app-server",
          modelMode: "manual",
          model: "gpt-test",
          speedTier: "standard",
          permissionMode: "review",
          disableCodexMemories: true,
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    stdio: "ignore",
    windowsHide: true,
  });
  try {
    await fs.writeFile(
      path.join(home, "runtime.json"),
      JSON.stringify(
        {
          pid: child.pid,
          startedAt: "2000-01-01T00:00:00.000Z",
          script: runtimeScript,
          cwd: home,
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__doctor"], {
      cwd: path.resolve("."),
      encoding: "utf8",
      env: {
        ...process.env,
        CLAWGW_HOME: home,
        CODEX_HOME: codexHome,
        CODEX_CLI_PATH: fakeCodex,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Runtime: running pid=${child.pid}`));
    assert.match(result.stdout, /Runtime build: stale; action=restart gateway/);
  } finally {
    child.kill();
  }
});
