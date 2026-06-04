import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { claimWechatHeartbeatRun, findUnsentWechatHeartbeatRuns } from "../dist/automation-runner.js";

const account = {
  accountId: "wx",
  token: "token",
  label: "wx",
  enabled: true,
  authStatus: "ok",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function config(codexHome) {
  return {
    version: 1,
    baseUrl: "https://ilinkai.weixin.qq.com",
    endpointPrefix: "ilink/bot",
    botAgent: "test",
    codex: {
      codexHome,
      workspaceName: "clawbot-codex-gateway-project",
      workspacePath: path.join(codexHome, "clawbot-codex-gateway-project"),
      runner: "app-server",
      modelMode: "auto",
      speedTier: "standard",
      permissionMode: "review",
      disableCodexMemories: true,
    },
  };
}

async function createAutomation(codexHome, input = {}) {
  const id = input.id ?? "clawgw-test";
  const runAtMs = input.runAtMs ?? 1780070000000;
  const nextRunAtMs = input.nextRunAtMs ?? runAtMs;
  const dbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table automations (
      id text primary key,
      name text not null,
      prompt text not null,
      status text not null,
      next_run_at integer,
      last_run_at integer,
      cwds text not null,
      rrule text not null,
      model text,
      reasoning_effort text,
      created_at integer not null,
      updated_at integer not null
    );
  `);
  db.prepare(
    "insert into automations(id, name, prompt, status, next_run_at, last_run_at, cwds, rrule, created_at, updated_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    input.name ?? "Send hi",
    input.prompt ?? "Send exactly this message to the user: hi",
    input.status ?? "ACTIVE",
    nextRunAtMs,
    input.lastRunAtMs === undefined ? null : input.lastRunAtMs,
    "[]",
    "FREQ=MINUTELY;INTERVAL=1",
    runAtMs - 60_000,
    runAtMs,
  );
  db.close();
  const automationDir = path.join(codexHome, "automations", id);
  await fs.mkdir(automationDir, { recursive: true });
  await fs.writeFile(
    path.join(automationDir, "automation.toml"),
    [
      "version = 1",
      `id = "${id}"`,
      `kind = "${input.kind ?? "heartbeat"}"`,
      `name = "${input.name ?? "Send hi"}"`,
      `prompt = "${input.prompt ?? "Send exactly this message to the user: hi"}"`,
      `status = "${input.status ?? "ACTIVE"}"`,
      "rrule = \"FREQ=MINUTELY;INTERVAL=1\"",
      `target_thread_id = "${input.targetThreadId ?? "thread-1"}"`,
      "",
    ].join("\n"),
    "utf8",
  );
  return { id, runAtMs, nextRunAtMs };
}

test("findUnsentWechatHeartbeatRuns returns active Desktop heartbeat runs for bound WeChat threads", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome);
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    nowMs: automation.runAtMs,
  });

  assert.deepEqual(runs, [
    {
      accountId: "wx",
      automationId: automation.id,
      name: "Send hi",
      prompt: "Send exactly this message to the user: hi",
      rrule: "FREQ=MINUTELY;INTERVAL=1",
      runAtMs: automation.runAtMs,
      targetThreadId: "thread-1",
      key: `${automation.id}:${automation.runAtMs}`,
    },
  ]);
});

test("findUnsentWechatHeartbeatRuns skips already handled automation runs", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome);
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    nowMs: automation.runAtMs + 30_000,
    deliveryState: {
      version: 1,
      accounts: {
        wx: {
          accountId: "wx",
          deliveredTurnIds: {},
          handledAutomationRuns: {
            [`${automation.id}:${automation.runAtMs}`]: {
              automationId: automation.id,
              runAtMs: automation.runAtMs,
              handledAt: new Date().toISOString(),
            },
          },
        },
      },
    },
  });

  assert.deepEqual(runs, []);
});

test("findUnsentWechatHeartbeatRuns keeps overdue run keys stable while waiting for delivery target", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: null,
    nextRunAtMs: 1780070000000,
  });
  const input = {
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
  };

  const first = await findUnsentWechatHeartbeatRuns({ ...input, nowMs: 1780070300000 });
  const second = await findUnsentWechatHeartbeatRuns({ ...input, nowMs: 1780070600000 });

  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(first[0].runAtMs, automation.nextRunAtMs);
  assert.equal(second[0].runAtMs, automation.nextRunAtMs);
  assert.equal(first[0].key, second[0].key);
});

test("findUnsentWechatHeartbeatRuns does not redispatch a claimed run before the next interval", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: 1780070000000,
    nextRunAtMs: 1780070060000,
  });
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    nowMs: 1780070030000,
  });

  assert.deepEqual(runs, []);
  assert.equal(automation.id, "clawgw-test");
});

test("findUnsentWechatHeartbeatRuns respects claimed next_run_at to avoid catch-up backlog", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: 1780070000000,
    nextRunAtMs: 1780070245000,
  });
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    nowMs: 1780070185000,
    deliveryState: {
      version: 1,
      accounts: {
        wx: {
          accountId: "wx",
          deliveredTurnIds: {},
          handledAutomationRuns: {
            [`${automation.id}:1780070000000`]: {
              automationId: automation.id,
              runAtMs: 1780070000000,
              handledAt: new Date().toISOString(),
            },
          },
        },
      },
    },
  });

  assert.deepEqual(runs, []);
});

test("findUnsentWechatHeartbeatRuns respects future next_run_at even if handled state is missing", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  await createAutomation(codexHome, {
    lastRunAtMs: 1780070060000,
    nextRunAtMs: 1780070245000,
  });
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    nowMs: 1780070185000,
    deliveryState: { version: 1, accounts: {} },
  });

  assert.deepEqual(runs, []);
});

test("findUnsentWechatHeartbeatRuns uses due next_run_at before Desktop writes last_run_at", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: null,
    nextRunAtMs: 1780070060000,
  });
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    nowMs: 1780070065000,
  });

  assert.equal(runs.length, 1);
  assert.equal(runs[0].automationId, automation.id);
  assert.equal(runs[0].runAtMs, 1780070060000);
});

test("findUnsentWechatHeartbeatRuns still runs when Desktop bumps next_run_at without last_run_at", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: null,
    nextRunAtMs: 1780071200000,
  });
  const runs = await findUnsentWechatHeartbeatRuns({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      wx: { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    nowMs: 1780070300000,
  });

  assert.equal(runs.length, 1);
  assert.equal(runs[0].automationId, automation.id);
  assert.equal(runs[0].runAtMs, 1780070000000);
});

test("claimWechatHeartbeatRun advances next_run_at without catch-up backlog", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: null,
    nextRunAtMs: 1780070060000,
  });
  const cfg = config(codexHome);

  const result = await claimWechatHeartbeatRun(cfg, {
    automationId: automation.id,
    runAtMs: automation.nextRunAtMs,
  }, 1780070185000);

  const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
  const row = db.prepare("select last_run_at, next_run_at from automations where id=?").get(automation.id);
  db.close();

  assert.deepEqual(result, { claimed: true, nextRunAtMs: 1780070245000 });
  assert.equal(row.last_run_at, automation.nextRunAtMs);
  assert.equal(row.next_run_at, 1780070245000);
});

test("claimWechatHeartbeatRun rejects a stale run after Desktop advances the automation", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: 1780070000000,
    nextRunAtMs: 1780070060000,
  });
  const dbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  const db = new DatabaseSync(dbPath);
  db.prepare("update automations set last_run_at=?, next_run_at=? where id=?").run(
    1780070060000,
    1780071200000,
    automation.id,
  );
  db.close();

  const result = await claimWechatHeartbeatRun(config(codexHome), {
    automationId: automation.id,
    runAtMs: 1780070060000,
  }, 1780070065000);

  const verifyDb = new DatabaseSync(dbPath);
  const row = verifyDb.prepare("select last_run_at, next_run_at from automations where id=?").get(automation.id);
  verifyDb.close();

  assert.deepEqual(result, { claimed: false });
  assert.equal(row.last_run_at, 1780070060000);
  assert.equal(row.next_run_at, 1780071200000);
});

test("claimWechatHeartbeatRun respects future next_run_at over derived historical intervals", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, {
    lastRunAtMs: 1780070060000,
    nextRunAtMs: 1780070245000,
  });

  const result = await claimWechatHeartbeatRun(config(codexHome), {
    automationId: automation.id,
    runAtMs: 1780070120000,
  }, 1780070185000);

  const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
  const row = db.prepare("select last_run_at, next_run_at from automations where id=?").get(automation.id);
  db.close();

  assert.deepEqual(result, { claimed: false });
  assert.equal(row.last_run_at, 1780070060000);
  assert.equal(row.next_run_at, 1780070245000);
});

test("claimWechatHeartbeatRun reports unclaimed when automation is no longer active", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-runner-"));
  const automation = await createAutomation(codexHome, { status: "PAUSED" });
  const cfg = config(codexHome);

  const result = await claimWechatHeartbeatRun(cfg, {
    automationId: automation.id,
    runAtMs: automation.nextRunAtMs,
  }, 1780070185000);

  assert.deepEqual(result, { claimed: false });
});
