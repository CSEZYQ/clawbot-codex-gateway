import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { formatAutomationStatusLines, loadAutomationStatus } from "../dist/automation-status.js";

const nowMs = new Date("2026-05-31T14:10:00.000Z").getTime();

const account = {
  accountId: "wx-1",
  token: "token",
  label: "WeChat One",
  enabled: true,
  authStatus: "ok",
  createdAt: new Date(nowMs).toISOString(),
  updatedAt: new Date(nowMs).toISOString(),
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
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
      modelMode: "auto",
      speedTier: "standard",
      permissionMode: "review",
      disableCodexMemories: true,
    },
  };
}

async function createAutomation(codexHome, input) {
  const dbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table if not exists automations (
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
    input.id,
    input.name,
    input.prompt ?? "Send hi",
    input.status,
    input.nextRunAtMs ?? null,
    input.lastRunAtMs ?? null,
    "[]",
    input.rrule ?? "FREQ=MINUTELY;INTERVAL=1",
    nowMs - 60_000,
    nowMs,
  );
  db.close();
  const dir = path.join(codexHome, "automations", input.id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "automation.toml"),
    [
      "version = 1",
      `id = "${input.id}"`,
      `kind = "${input.kind ?? "heartbeat"}"`,
      `name = "${input.name}"`,
      `prompt = "${input.prompt ?? "Send hi"}"`,
      `status = "${input.status}"`,
      `rrule = "${input.rrule ?? "FREQ=MINUTELY;INTERVAL=1"}"`,
      `target_thread_id = "${input.targetThreadId}"`,
      "",
    ].join("\n"),
    "utf8",
  );
}

test("loadAutomationStatus summarizes automations by bound WeChat account", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-status-"));
  await createAutomation(codexHome, {
    id: "auto-active",
    name: "Active task",
    status: "ACTIVE",
    targetThreadId: "thread-1",
    nextRunAtMs: nowMs - 1000,
  });
  await createAutomation(codexHome, {
    id: "auto-paused",
    name: "Paused task",
    status: "PAUSED",
    targetThreadId: "thread-1",
  });
  await createAutomation(codexHome, {
    id: "auto-other",
    name: "Other task",
    status: "ACTIVE",
    targetThreadId: "thread-2",
  });

  const status = await loadAutomationStatus({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      "wx-1": { accountId: "wx-1", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date(nowMs).toISOString() },
    },
    deliveryState: {
      version: 1,
      accounts: {
        "wx-1": {
          accountId: "wx-1",
          deliveredTurnIds: {},
          pendingAutomationDeliveries: {
            "auto-active": {
              automationId: "auto-active",
              message: "latest",
              runAtMs: nowMs - 5000,
              sessionId: "thread-1",
              turnId: "turn-1",
              reason: "send_failed",
              deferredAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
            },
          },
        },
      },
    },
    contextTokens: {
      "wx-1:peer": {
        key: "wx-1:peer",
        accountId: "wx-1",
        peerId: "peer",
        contextToken: "ctx",
        updatedAt: new Date(nowMs).toISOString(),
      },
    },
    nowMs,
  });

  assert.equal(status.total.active, 1);
  assert.equal(status.total.paused, 1);
  assert.equal(status.total.pendingDeliveries, 1);
  assert.equal(status.total.unbound, 1);
  assert.equal(status.accounts[0].freshContextToken, true);
  assert.equal(status.accounts[0].automations.length, 2);
  assert.equal(status.accounts[0].dueCount, 1);
  assert.equal(status.accounts[0].pendingDeliveryItems.length, 1);
  assert.equal(status.accounts[0].pendingDeliveryItems[0].automationId, "auto-active");

  const lines = formatAutomationStatusLines(status).join("\n");
  assert.match(lines, /context=fresh last=2026-05-31T14:10:00.000Z safe_until=2026-06-01T13:10:00.000Z/);
  assert.match(lines, /Automation warning: 1 automation\(s\) are not bound to a WeChat thread/);
  assert.match(lines, /Unbound automation: auto-other: Other task; status=ACTIVE; kind=heartbeat; target=thread-2/);
  assert.match(lines, /Pending delivery: auto-active; reason=send_failed; run=2026-05-31T14:09:55.000Z; updated=2026-05-31T14:10:00.000Z; session=thread-1; turn=turn-1/);
});

test("formatAutomationStatusLines explains how to recover missing context tokens when delivery is blocked", async () => {
  const status = {
    total: { active: 1, paused: 0, pendingDeliveries: 0, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 1,
        paused: 0,
        pendingDeliveries: 0,
        dueCount: 1,
        freshContextToken: false,
        contextStatus: "missing",
        automations: [{ id: "auto-active", name: "Active task", status: "ACTIVE", kind: "heartbeat", targetThreadId: "thread-1" }],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status);

  assert.match(lines.join("\n"), /Automations: active=1 paused=0 pending=0 unbound=0/);
  assert.match(lines.join("\n"), /context=missing/);
  assert.match(lines.join("\n"), /send a WeChat message to refresh context_token/);
  assert.match(lines.join("\n"), /Active task/);
});

test("formatAutomationStatusLines does not warn about context tokens when automation is idle", () => {
  const status = {
    total: { active: 0, paused: 2, pendingDeliveries: 0, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 0,
        paused: 2,
        pendingDeliveries: 0,
        dueCount: 0,
        freshContextToken: false,
        contextStatus: "missing",
        automations: [
          { id: "auto-paused-1", name: "Paused hi", status: "PAUSED", kind: "heartbeat", targetThreadId: "thread-1" },
          { id: "auto-paused-2", name: "Paused hello", status: "PAUSED", kind: "heartbeat", targetThreadId: "thread-1" },
        ],
      },
      {
        accountId: "wx-2",
        label: "WeChat Two",
        threadId: "thread-2",
        active: 0,
        paused: 0,
        pendingDeliveries: 0,
        dueCount: 0,
        freshContextToken: false,
        contextStatus: "missing",
        automations: [],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status).join("\n");

  assert.match(lines, /Automation readiness: idle - no active automations/);
  assert.doesNotMatch(lines, /Delivery warning:/);
  assert.doesNotMatch(lines, /action=send a WeChat message/);
});

test("formatAutomationStatusLines explains stale context as deferred delivery, not blocked execution", () => {
  const status = {
    total: { active: 1, paused: 0, pendingDeliveries: 0, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 1,
        paused: 0,
        pendingDeliveries: 0,
        dueCount: 1,
        freshContextToken: false,
        contextStatus: "stale",
        contextUpdatedAt: "2026-05-30T14:10:00.000Z",
        automations: [{ id: "auto-active", name: "Active task", status: "ACTIVE", kind: "heartbeat", targetThreadId: "thread-1" }],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status).join("\n");

  assert.match(lines, /Automation readiness: waiting - 1 account\(s\) can run due automations, but WeChat delivery waits for a fresh context_token/);
  assert.match(lines, /Delivery waiting: 1 account\(s\) have cached WeChat targets but need a fresh context_token before push or backfill can reach WeChat/);
  assert.doesNotMatch(lines, /Automation readiness: blocked/);
});

test("formatAutomationStatusLines warns when active automations have no WeChat target", () => {
  const status = {
    total: { active: 1, paused: 0, pendingDeliveries: 1, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 1,
        paused: 0,
        pendingDeliveries: 1,
        dueCount: 1,
        freshContextToken: false,
        contextStatus: "missing",
        automations: [{ id: "auto-active", name: "Active task", status: "ACTIVE", kind: "heartbeat", targetThreadId: "thread-1" }],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status).join("\n");

  assert.match(lines, /Automation readiness: blocked - active automations or pending backfill exist but 1 account\(s\) have no cached WeChat target/);
  assert.match(lines, /Delivery warning: 1 account\(s\) need a WeChat message before active push or pending backfill can reach WeChat/);
  assert.match(lines, /Pending backfill: 1 latest automation result\(s\) waiting for a fresh WeChat context_token/);
});

test("formatAutomationStatusLines warns when pending backfill cannot deliver without active automations", () => {
  const status = {
    total: { active: 0, paused: 0, pendingDeliveries: 1, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 0,
        paused: 0,
        pendingDeliveries: 1,
        dueCount: 0,
        freshContextToken: false,
        contextStatus: "missing",
        automations: [],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status).join("\n");

  assert.match(lines, /Automation readiness: blocked - active automations or pending backfill exist but 1 account\(s\) have no cached WeChat target/);
  assert.match(lines, /Delivery warning: 1 account\(s\) need a WeChat message before active push or pending backfill can reach WeChat/);
  assert.match(lines, /Pending backfill: 1 latest automation result\(s\) waiting for a fresh WeChat context_token/);
});

test("formatAutomationStatusLines does not ask for a fresh token when pending backfill already has one", () => {
  const status = {
    total: { active: 0, paused: 0, pendingDeliveries: 1, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 0,
        paused: 0,
        pendingDeliveries: 1,
        dueCount: 0,
        freshContextToken: true,
        contextStatus: "fresh",
        automations: [],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status).join("\n");

  assert.match(lines, /Automation readiness: ready - pending backfill has usable context_token/);
  assert.match(lines, /Pending backfill: 1 latest automation result\(s\) ready to flush/);
  assert.doesNotMatch(lines, /waiting for a fresh WeChat context_token/);
  assert.doesNotMatch(lines, /Delivery warning:/);
});

test("loadAutomationStatus reports Desktop automation DB and TOML mismatches", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-automation-storage-"));
  await createAutomation(codexHome, {
    id: "db-without-toml",
    name: "DB only",
    status: "ACTIVE",
    targetThreadId: "thread-1",
    nextRunAtMs: nowMs - 1000,
  });
  await fs.rm(path.join(codexHome, "automations", "db-without-toml"), { recursive: true, force: true });

  await fs.mkdir(path.join(codexHome, "automations", "toml-without-db"), { recursive: true });
  await fs.writeFile(
    path.join(codexHome, "automations", "toml-without-db", "automation.toml"),
    [
      "version = 1",
      'id = "toml-without-db"',
      'kind = "heartbeat"',
      'name = "TOML only"',
      'status = "ACTIVE"',
      'rrule = "FREQ=MINUTELY;INTERVAL=1"',
      'target_thread_id = "thread-1"',
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(path.join(codexHome, "automations", ".run-jitter-salt"), "ignored\n", "utf8");

  const status = await loadAutomationStatus({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      "wx-1": { accountId: "wx-1", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date(nowMs).toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    contextTokens: {},
    nowMs,
  });
  const lines = formatAutomationStatusLines(status).join("\n");

  assert.equal(status.total.storageIssues, 2);
  assert.match(lines, /Automations: active=0 paused=0 pending=0 unbound=1 storage_issues=2/);
  assert.match(lines, /Automation readiness: attention - Desktop automation storage has 2 issue\(s\)/);
  assert.deepEqual(status.storageIssues.map((issue) => issue.kind).sort(), ["missing_toml", "orphan_toml"]);
  assert.match(lines, /Automation storage warning: 1 Desktop DB row\(s\) missing automation\.toml: db-without-toml/);
  assert.match(lines, /Automation storage warning: 1 automation\.toml file\(s\) have no Desktop DB row: toml-without-db/);
  assert.doesNotMatch(lines, /\.run-jitter-salt/);
});

test("loadAutomationStatus explains automations left on a replaced Codex thread", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-replaced-thread-automation-"));
  await createAutomation(codexHome, {
    id: "auto-old-thread",
    name: "Old thread task",
    status: "ACTIVE",
    targetThreadId: "thread-old",
    nextRunAtMs: nowMs - 1000,
  });

  const status = await loadAutomationStatus({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      "wx-1": {
        accountId: "wx-1",
        threadId: "thread-new",
        sessionId: "thread-new",
        replacedThreadIds: ["thread-old"],
        updatedAt: new Date(nowMs).toISOString(),
      },
    },
    deliveryState: { version: 1, accounts: {} },
    contextTokens: {},
    nowMs,
  });
  const lines = formatAutomationStatusLines(status).join("\n");

  assert.equal(status.total.unbound, 1);
  assert.equal(status.accounts[0].replacedThreadAutomations.length, 1);
  assert.match(lines, /Automation warning: 1 automation\(s\) still target replaced Codex thread\(s\); recreate or rebind them on the current WeChat thread/);
  assert.match(lines, /Replaced-thread automation: auto-old-thread: Old thread task; status=ACTIVE; kind=heartbeat; old_thread=thread-old; current_thread=thread-new/);
});

test("formatAutomationStatusLines warns about stale claimed pending backfill", () => {
  const status = {
    total: { active: 0, paused: 0, pendingDeliveries: 1, unbound: 0 },
    accounts: [
      {
        accountId: "wx-1",
        label: "WeChat One",
        threadId: "thread-1",
        active: 0,
        paused: 0,
        pendingDeliveries: 1,
        pendingDeliveryItems: [
          {
            automationId: "auto-1",
            message: "latest",
            runAtMs: nowMs - 60_000,
            sessionId: "thread-1",
            turnId: "turn-1",
            reason: "send_failed",
            deferredAt: new Date(nowMs - 600_000).toISOString(),
            updatedAt: new Date(nowMs - 600_000).toISOString(),
            claimId: "claim-1",
            claimedAt: new Date(nowMs - 10 * 60_000).toISOString(),
          },
        ],
        dueCount: 0,
        freshContextToken: true,
        contextStatus: "fresh",
        automations: [],
      },
    ],
  };

  const lines = formatAutomationStatusLines(status, nowMs).join("\n");

  assert.match(lines, /Pending delivery: auto-1; .*claim=claim-1; claimed=2026-05-31T14:00:00.000Z/);
  assert.match(lines, /Pending backfill warning: 1 claimed delivery\(ies\) look stale/);
});

test("loadAutomationStatus distinguishes stale context tokens from missing ones", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-context-status-"));
  const status = await loadAutomationStatus({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      "wx-1": { accountId: "wx-1", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date(nowMs).toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    contextTokens: {
      "wx-1:peer": {
        key: "wx-1:peer",
        accountId: "wx-1",
        peerId: "peer",
        contextToken: "ctx",
        updatedAt: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
      },
    },
    nowMs,
  });

  assert.equal(status.accounts[0].freshContextToken, false);
  assert.equal(status.accounts[0].contextStatus, "stale");
  assert.equal(status.accounts[0].contextUpdatedAt, new Date(nowMs - 24 * 60 * 60 * 1000).toISOString());
});

test("loadAutomationStatus warns when a context token is close to the safe expiry window", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-context-expiring-"));
  await createAutomation(codexHome, {
    id: "auto-active",
    name: "Active task",
    status: "ACTIVE",
    targetThreadId: "thread-1",
    nextRunAtMs: nowMs + 60_000,
  });
  const contextUpdatedAt = new Date(nowMs - 22.5 * 60 * 60 * 1000).toISOString();
  const status = await loadAutomationStatus({
    config: config(codexHome),
    accounts: [account],
    sessions: {
      "wx-1": { accountId: "wx-1", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date(nowMs).toISOString() },
    },
    deliveryState: { version: 1, accounts: {} },
    contextTokens: {
      "wx-1:peer": {
        key: "wx-1:peer",
        accountId: "wx-1",
        peerId: "peer",
        contextToken: "ctx",
        updatedAt: contextUpdatedAt,
      },
    },
    nowMs,
  });
  const lines = formatAutomationStatusLines(status).join("\n");

  assert.equal(status.accounts[0].freshContextToken, true);
  assert.equal(status.accounts[0].contextStatus, "expiring");
  assert.equal(status.accounts[0].contextUpdatedAt, contextUpdatedAt);
  assert.match(lines, /context=expiring/);
  assert.match(lines, /action=send a WeChat message soon to refresh context_token/);
});
