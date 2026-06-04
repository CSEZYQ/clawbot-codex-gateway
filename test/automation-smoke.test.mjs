import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { runAutomationBridgeSmoke } from "../dist/automation-smoke.js";
import { GatewayStore } from "../dist/store.js";

test("runAutomationBridgeSmoke creates a due Desktop heartbeat and restores gateway state", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-"));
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
    await store.saveAccounts([
      {
        accountId: "wx",
        token: "token",
        label: "WeChat Smoke",
        enabled: true,
        authStatus: "ok",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
    ]);
    await store.saveSession({
      accountId: "wx",
      sessionId: "thread-1",
      threadId: "thread-1",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });
    await store.saveDeliveryState({
      version: 1,
      accounts: {
        wx: {
          accountId: "wx",
          deliveredTurnIds: {
            existing: {
              turnId: "existing",
              sessionId: "thread-1",
              deliveredAt: "2026-06-01T00:00:00.000Z",
            },
          },
        },
      },
    });
    await store.saveContextToken("wx", "existing-peer", "existing-token");
    const beforeDelivery = await fs.readFile(store.paths.deliveryState, "utf8");
    const beforeContext = await fs.readFile(store.paths.contextTokens, "utf8");

    const result = await runAutomationBridgeSmoke({
      store,
      nowMs: 1780290000000,
      peerId: "smoke-peer",
      contextToken: "smoke-context",
    });

    assert.equal(result.ok, true);
    assert.equal(result.processed, 1);
    assert.match(result.automationId, /^clawgw-/);
    assert.equal(result.codexPromptIncludesHeartbeat, true);
    assert.deepEqual(result.sentTexts, ["CLAWGW_AUTOMATION_SMOKE_OK"]);
    assert.deepEqual(result.typingStates, [true, false]);
    assert.equal(await fs.readFile(store.paths.deliveryState, "utf8"), beforeDelivery);
    assert.equal(await fs.readFile(store.paths.contextTokens, "utf8"), beforeContext);

    const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
    const row = db.prepare("select id from automations where id=?").get(result.automationId);
    db.close();
    assert.equal(row, undefined);
    await assert.rejects(
      () => fs.stat(path.join(codexHome, "automations", result.automationId, "automation.toml")),
      /ENOENT/,
    );
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAutomationBridgeSmoke defers delivery when cached context token is stale", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-stale-"));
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
    await store.saveAccounts([
      {
        accountId: "wx",
        token: "token",
        label: "WeChat Smoke",
        enabled: true,
        authStatus: "ok",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
    ]);
    await store.saveSession({
      accountId: "wx",
      sessionId: "thread-1",
      threadId: "thread-1",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });

    const result = await runAutomationBridgeSmoke({
      store,
      peerId: "stale-peer",
      contextToken: "stale-context",
      staleContextToken: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.processed, 1);
    assert.equal(result.deferred, true);
    assert.deepEqual(result.sentTexts, []);
    assert.deepEqual(result.typingStates, []);
    assert.deepEqual(result.pendingTexts, ["CLAWGW_AUTOMATION_SMOKE_OK"]);

    const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
    const row = db.prepare("select id from automations where id=?").get(result.automationId);
    db.close();
    assert.equal(row, undefined);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAutomationBridgeSmoke holds the runtime lock while mutating automation storage", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-lock-"));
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
    await store.saveAccounts([
      {
        accountId: "wx",
        token: "token",
        label: "WeChat Smoke",
        enabled: true,
        authStatus: "ok",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
    ]);
    await store.saveSession({
      accountId: "wx",
      sessionId: "thread-1",
      threadId: "thread-1",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });
    const events = [];

    const result = await runAutomationBridgeSmoke({
      store,
      acquireRuntimeLock: async () => {
        events.push("lock");
        return {
          release: async () => {
            events.push("release");
          },
        };
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(events, ["lock", "release"]);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAutomationBridgeSmoke reports missing bound account without creating automation", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-no-thread-"));
  process.env.CLAWGW_HOME = home;
  try {
    const store = new GatewayStore();
    await store.init();

    const result = await runAutomationBridgeSmoke({ store });

    assert.equal(result.ok, false);
    assert.match(result.message, /No active account with a bound Codex thread/);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("runAutomationBridgeSmoke refuses to mutate automation storage while runtime is running", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-running-"));
  process.env.CLAWGW_HOME = home;
  try {
    const store = new GatewayStore();
    await store.init();

    const result = await runAutomationBridgeSmoke({
      store,
      readRunningGateway: async () => ({
        pid: 1234,
        startedAt: "2026-06-01T00:00:00.000Z",
        script: "dist/index.js",
        cwd: path.resolve("."),
      }),
    });

    assert.equal(result.ok, false);
    assert.match(result.message, /gateway runtime is running/i);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("__automation-smoke command runs the internal smoke and returns JSON", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-cli-"));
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
    await store.saveAccounts([
      {
        accountId: "wx",
        token: "token",
        label: "WeChat Smoke",
        enabled: true,
        authStatus: "ok",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
    ]);
    await store.saveSession({
      accountId: "wx",
      sessionId: "thread-1",
      threadId: "thread-1",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });

    const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__automation-smoke"], {
      cwd: path.resolve("."),
      encoding: "utf8",
      env: {
        ...process.env,
        CLAWGW_HOME: home,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.processed, 1);
    assert.deepEqual(output.sentTexts, ["CLAWGW_AUTOMATION_SMOKE_OK"]);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});

test("__automation-smoke --stale-context returns deferred JSON", async () => {
  const previousHome = process.env.CLAWGW_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-smoke-cli-stale-"));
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
    await store.saveAccounts([
      {
        accountId: "wx",
        token: "token",
        label: "WeChat Smoke",
        enabled: true,
        authStatus: "ok",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
    ]);
    await store.saveSession({
      accountId: "wx",
      sessionId: "thread-1",
      threadId: "thread-1",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });

    const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "__automation-smoke", "--stale-context"], {
      cwd: path.resolve("."),
      encoding: "utf8",
      env: {
        ...process.env,
        CLAWGW_HOME: home,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.deferred, true);
    assert.deepEqual(output.sentTexts, []);
    assert.deepEqual(output.pendingTexts, ["CLAWGW_AUTOMATION_SMOKE_OK"]);
  } finally {
    if (previousHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = previousHome;
  }
});
