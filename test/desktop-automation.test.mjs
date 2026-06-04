import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  ensureAutomationDynamicTool,
  handleAutomationUpdateToolCall,
} from "../dist/desktop-automation.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clawgw-desktop-automation-"));
}

function createStateDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    create table threads (id text primary key);
    create table thread_dynamic_tools (
      thread_id text not null,
      position integer not null,
      name text not null,
      description text not null,
      input_schema text not null,
      defer_loading integer not null default 0,
      namespace text,
      primary key(thread_id, position),
      foreign key(thread_id) references threads(id) on delete cascade
    );
    insert into threads(id) values('thread-1');
  `);
  db.close();
}

function createAutomationDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    create table automations (
      id text primary key,
      name text not null,
      prompt text not null,
      status text not null default 'ACTIVE',
      next_run_at integer,
      last_run_at integer,
      cwds text not null default '[]',
      rrule text not null default 'FREQ=HOURLY;INTERVAL=24;BYMINUTE=0',
      model text,
      reasoning_effort text,
      created_at integer not null,
      updated_at integer not null
    );
    create table automation_runs (
      thread_id text primary key,
      automation_id text not null,
      status text not null,
      read_at integer,
      thread_title text,
      source_cwd text,
      inbox_title text,
      inbox_summary text,
      created_at integer not null,
      updated_at integer not null,
      archived_user_message text,
      archived_assistant_message text,
      archived_reason text
    );
    create table inbox_items (
      id text primary key,
      title text,
      description text,
      thread_id text,
      read_at integer,
      created_at integer
    );
  `);
  db.close();
}

test("ensureAutomationDynamicTool inserts the Desktop automation dynamic tool once", () => {
  const root = tempDir();
  const stateDbPath = path.join(root, "state_5.sqlite");
  createStateDb(stateDbPath);

  assert.equal(ensureAutomationDynamicTool("thread-1", { stateDbPath }), true);
  assert.equal(ensureAutomationDynamicTool("thread-1", { stateDbPath }), false);

  const db = new DatabaseSync(stateDbPath, { readOnly: true });
  const rows = db.prepare("select namespace, name, input_schema from thread_dynamic_tools").all();
  db.close();

  assert.equal(rows.length, 1);
  assert.equal(rows[0].namespace, "codex_app");
  assert.equal(rows[0].name, "automation_update");
  assert.match(rows[0].input_schema, /heartbeat/);
});

test("ensureAutomationDynamicTool refreshes stale tool metadata", () => {
  const root = tempDir();
  const stateDbPath = path.join(root, "state_5.sqlite");
  createStateDb(stateDbPath);
  const db = new DatabaseSync(stateDbPath);
  db.prepare(
    "insert into thread_dynamic_tools(thread_id, position, namespace, name, description, input_schema, defer_loading) values(?, ?, ?, ?, ?, ?, ?)",
  ).run("thread-1", 0, "codex_app", "automation_update", "old description", '{"old":true}', 0);
  db.close();

  assert.equal(ensureAutomationDynamicTool("thread-1", { stateDbPath }), true);
  assert.equal(ensureAutomationDynamicTool("thread-1", { stateDbPath }), false);

  const read = new DatabaseSync(stateDbPath, { readOnly: true });
  const row = read.prepare("select description, input_schema from thread_dynamic_tools where thread_id='thread-1'").get();
  read.close();
  assert.match(row.description, /list/);
  assert.match(row.input_schema, /suggested_update/);
});

test("handleAutomationUpdateToolCall creates and deletes a thread heartbeat automation", () => {
  const codexHome = tempDir();
  const automationDbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  createAutomationDb(automationDbPath);

  const created = handleAutomationUpdateToolCall(
    {
      mode: "create",
      kind: "heartbeat",
      name: "Daily DNS Check",
      prompt: "Check the configured domains and report only when there is a hit.",
      rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      destination: "thread",
      status: "ACTIVE",
    },
    {
      codexHome,
      threadId: "thread-1",
      nowMs: new Date("2026-05-29T08:00:00+08:00").getTime(),
    },
  );

  assert.equal(created.success, true);
  assert.equal(created.automationId.startsWith("clawgw-"), true);

  const tomlPath = path.join(codexHome, "automations", created.automationId, "automation.toml");
  const toml = fs.readFileSync(tomlPath, "utf8");
  assert.match(toml, /kind = "heartbeat"/);
  assert.match(toml, /target_thread_id = "thread-1"/);

  const db = new DatabaseSync(automationDbPath);
  const row = db.prepare("select * from automations where id=?").get(created.automationId);
  assert.equal(row.name, "Daily DNS Check");
  assert.equal(row.status, "ACTIVE");
  assert.equal(row.next_run_at, new Date("2026-05-29T09:00:00+08:00").getTime());

  const deleted = handleAutomationUpdateToolCall(
    { mode: "delete", id: created.automationId },
    { codexHome, threadId: "thread-1", nowMs: Date.now() },
  );
  assert.equal(deleted.success, true);
  assert.equal(db.prepare("select count(*) as count from automations").get().count, 0);
  db.close();
  assert.equal(fs.existsSync(tomlPath), false);
});

test("handleAutomationUpdateToolCall forces heartbeat automations onto the current thread", () => {
  const codexHome = tempDir();
  const automationDbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  createAutomationDb(automationDbPath);

  const created = handleAutomationUpdateToolCall(
    {
      mode: "create",
      kind: "heartbeat",
      name: "Thread-bound task",
      prompt: "Send hi.",
      rrule: "FREQ=MINUTELY;INTERVAL=1",
      targetThreadId: "other-thread",
      status: "ACTIVE",
    },
    { codexHome, threadId: "thread-1", nowMs: new Date("2026-05-31T08:00:00Z").getTime() },
  );

  assert.equal(created.success, true);
  const tomlPath = path.join(codexHome, "automations", created.automationId, "automation.toml");
  const toml = fs.readFileSync(tomlPath, "utf8");
  assert.match(toml, /target_thread_id = "thread-1"/);
  assert.doesNotMatch(toml, /target_thread_id = "other-thread"/);
});

test("handleAutomationUpdateToolCall blocks cross-thread heartbeat view update and delete", () => {
  const codexHome = tempDir();
  const automationDbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  createAutomationDb(automationDbPath);
  const foreign = handleAutomationUpdateToolCall(
    {
      mode: "create",
      kind: "heartbeat",
      name: "Foreign task",
      prompt: "Send hello.",
      rrule: "FREQ=MINUTELY;INTERVAL=1",
      status: "ACTIVE",
    },
    { codexHome, threadId: "thread-2", nowMs: new Date("2026-05-31T08:00:00Z").getTime() },
  );
  assert.equal(foreign.success, true);

  const viewed = handleAutomationUpdateToolCall(
    { mode: "view", id: foreign.automationId },
    { codexHome, threadId: "thread-1", nowMs: Date.now() },
  );
  const updated = handleAutomationUpdateToolCall(
    { mode: "update", id: foreign.automationId, status: "PAUSED" },
    { codexHome, threadId: "thread-1", nowMs: Date.now() },
  );
  const deleted = handleAutomationUpdateToolCall(
    { mode: "delete", id: foreign.automationId },
    { codexHome, threadId: "thread-1", nowMs: Date.now() },
  );

  assert.equal(viewed.success, false);
  assert.equal(updated.success, false);
  assert.equal(deleted.success, false);
  const db = new DatabaseSync(automationDbPath);
  const row = db.prepare("select status from automations where id=?").get(foreign.automationId);
  db.close();
  assert.equal(row.status, "ACTIVE");
  assert.equal(fs.existsSync(path.join(codexHome, "automations", foreign.automationId, "automation.toml")), true);
});

test("handleAutomationUpdateToolCall lists only current-thread automations", () => {
  const codexHome = tempDir();
  const automationDbPath = path.join(codexHome, "sqlite", "codex-dev.db");
  createAutomationDb(automationDbPath);

  const current = handleAutomationUpdateToolCall(
    {
      mode: "create",
      kind: "heartbeat",
      name: "Every minute hi",
      prompt: "Send hi.",
      rrule: "FREQ=MINUTELY;INTERVAL=1",
      status: "ACTIVE",
    },
    { codexHome, threadId: "thread-1", nowMs: new Date("2026-05-31T08:00:00Z").getTime() },
  );
  assert.equal(current.success, true);
  handleAutomationUpdateToolCall(
    { mode: "update", id: current.automationId, status: "PAUSED" },
    { codexHome, threadId: "thread-1", nowMs: new Date("2026-05-31T08:05:00Z").getTime() },
  );
  handleAutomationUpdateToolCall(
    {
      mode: "create",
      kind: "heartbeat",
      name: "Other thread task",
      prompt: "Send hello.",
      rrule: "FREQ=MINUTELY;INTERVAL=2",
      status: "ACTIVE",
    },
    { codexHome, threadId: "thread-2", nowMs: new Date("2026-05-31T08:00:00Z").getTime() },
  );

  const listed = handleAutomationUpdateToolCall(
    { mode: "list" },
    { codexHome, threadId: "thread-1", nowMs: Date.now() },
  );
  const text = listed.contentItems[0].text;
  assert.equal(listed.success, true);
  assert.match(text, /Found 1 Codex automation/);
  assert.match(text, /Every minute hi/);
  assert.match(text, /status PAUSED/);
  assert.doesNotMatch(text, /Other thread task/);
});
