import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

import { GatewayRuntime, clearStaleInFlightSessions } from "../dist/runtime.js";
import { gatewayThreadMcpServerName } from "../dist/thread-mcp.js";
import { WeixinClient } from "../dist/weixin.js";

const config = {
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
  },
};

const account = {
  accountId: "wx",
  token: "token",
  label: "wx",
  enabled: true,
  authStatus: "ok",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function message(text) {
  return {
    from_user_id: "peer",
    context_token: "ctx",
    item_list: [{ text_item: { text } }],
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function createHeartbeatAutomation(codexHome, input = {}) {
  const automationId = input.automationId ?? "clawgw-test";
  const runAtMs = 1780070000000;
  const targetThreadId = input.targetThreadId ?? "thread-1";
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
  ).run(automationId, "Send hi", "Send exactly this message to the user: hi", "ACTIVE", runAtMs + 60_000, runAtMs, "[]", "FREQ=MINUTELY;INTERVAL=1", runAtMs - 60_000, runAtMs);
  db.close();
  const automationDir = path.join(codexHome, "automations", automationId);
  await fs.mkdir(automationDir, { recursive: true });
  await fs.writeFile(
    path.join(automationDir, "automation.toml"),
    [
      "version = 1",
      `id = "${automationId}"`,
      'kind = "heartbeat"',
      'name = "Send hi"',
      'prompt = "Send exactly this message to the user: hi"',
      'status = "ACTIVE"',
      'rrule = "FREQ=MINUTELY;INTERVAL=1"',
      `target_thread_id = "${targetThreadId}"`,
      "",
    ].join("\n"),
    "utf8",
  );
  return { automationId, runAtMs };
}

test("first Codex turn does not block later intervention polling", async () => {
  const runtime = new GatewayRuntime();
  const pending = createDeferred();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.runCodexTurn = async function (_config, accountForTurn) {
    this.abortControllers.set(accountForTurn.accountId, new AbortController());
    await pending.promise;
    this.abortControllers.delete(accountForTurn.accountId);
  };

  const first = runtime.handleMessage(config, account, message("first task"));
  const firstResult = await Promise.race([first.then(() => "returned"), sleep(30).then(() => "blocked")]);
  assert.equal(firstResult, "returned");

  await runtime.handleMessage(config, account, message("second task"));
  assert.deepEqual(replies, []);
  assert.deepEqual(session.pendingNotes, ["second task"]);

  pending.resolve();
  await first;
});

test("busy account steers follow-up without queuing or gateway reply", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const steered = [];
  const logs = [];
  runtime.abortControllers.set("wx", new AbortController());
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.codex = {
    steer: async (accountId, text) => {
      steered.push({ accountId, text });
      return true;
    },
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };

  await runtime.handleMessage(config, account, message("correct the running task"));

  assert.deepEqual(steered, [{ accountId: "wx", text: "correct the running task" }]);
  assert.equal(session.pendingNotes, undefined);
  assert.deepEqual(replies, []);
  assert.deepEqual(logs.map((entry) => entry.event), ["codex_turn_steer"]);
});

test("busy account queues follow-up silently when steering is unavailable", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.abortControllers.set("wx", new AbortController());
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };

  await runtime.handleMessage(config, account, message("second thought"));

  assert.deepEqual(session.pendingNotes, ["second thought"]);
  assert.deepEqual(replies, []);
});

test("busy account queues follow-up and logs fallback when steering is rejected", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const logs = [];
  runtime.abortControllers.set("wx", new AbortController());
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.codex = {
    steer: async () => false,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };

  await runtime.handleMessage(config, account, message("second thought"));

  assert.deepEqual(session.pendingNotes, ["second thought"]);
  assert.deepEqual(replies, []);
  assert.deepEqual(logs, [
    {
      event: "codex_turn_steer_failed_fallback",
      data: { accountId: "wx", reason: "not_accepted" },
    },
  ]);
});

test("busy account queues follow-up and logs fallback when steering throws", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const logs = [];
  runtime.abortControllers.set("wx", new AbortController());
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.codex = {
    steer: async () => {
      throw new Error("steer rpc failed");
    },
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };

  await runtime.handleMessage(config, account, message("correct the running task"));

  assert.deepEqual(session.pendingNotes, ["correct the running task"]);
  assert.deepEqual(replies, []);
  assert.deepEqual(logs, [
    {
      event: "codex_turn_steer_failed_fallback",
      data: { accountId: "wx", error: "steer rpc failed" },
    },
  ]);
});

test("stop only triggers on exact stop commands", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  let stopped = false;
  runtime.abortControllers.set("wx", new AbortController());
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
  };
  runtime.codex = {
    stop: () => {
      stopped = true;
      return true;
    },
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };

  await runtime.handleMessage(config, account, message("\u8bf7\u4e0d\u8981\u505c\u6b62"));

  assert.equal(stopped, false);
  assert.deepEqual(session.pendingNotes, ["\u8bf7\u4e0d\u8981\u505c\u6b62"]);
  assert.deepEqual(replies, []);
});

test("pending follow-ups are preserved and processed after current turn", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const prompts = [];
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      prompts.push(input.text);
      if (prompts.length === 1) {
        session = {
          ...session,
          pendingNotes: ["follow-up while busy"],
        };
      }
      return {
        text: `reply ${prompts.length}`,
        sessionId: "session-1",
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "first task", "ctx");

  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /follow-up while busy/);
  assert.equal(session.pendingNotes.length, 0);
  assert.deepEqual(replies, ["reply 1", "reply 2"]);
});

test("long Codex turn sends no gateway-authored progress text", async () => {
  const runtime = new GatewayRuntime();
  const pending = createDeferred();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async () => {
      await pending.promise;
      return {
        text: "done",
        sessionId: "session-1",
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  const turn = runtime.runCodexTurn(config, account, {}, "peer", "long task", "ctx");
  await sleep(30);

  assert.deepEqual(replies, []);

  pending.resolve();
  await turn;

  assert.deepEqual(replies, ["done"]);
});

test("streamed App Server assistant messages are delivered without duplicate final reply", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      assert.equal(typeof input.onAgentMessage, "function");
      await input.onAgentMessage({
        text: "hi",
        turnId: "turn-1",
        itemId: "item-1",
      });
      return {
        text: "hi",
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        streamedMessageCount: 1,
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "repeat hi", "ctx");

  assert.deepEqual(replies, ["hi"]);
  assert.equal(session.inFlightSince, undefined);
});

test("streamed commentary does not suppress the final App Server reply", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      await input.onAgentMessage({
        text: "working",
        turnId: "turn-1",
        itemId: "commentary-1",
      });
      return {
        text: "done",
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        streamedMessageCount: 1,
        streamedFinalMessageCount: 0,
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx");

  assert.deepEqual(replies, ["working", "done"]);
  assert.equal(session.inFlightSince, undefined);
});

test("App Server streaming delivery can be disabled as a conservative rollback", async () => {
  const previous = process.env.CLAWGW_APP_SERVER_STREAMING_DELIVERY;
  process.env.CLAWGW_APP_SERVER_STREAMING_DELIVERY = "0";
  try {
    const runtime = new GatewayRuntime();
    let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
    const replies = [];
    runtime.store = {
      getSession: async () => session,
      saveSession: async (next) => {
        session = next;
      },
      log: async () => undefined,
    };
    runtime.reply = async (_client, _peerId, text) => {
      replies.push(text);
    };
    runtime.codex = {
      run: async (input) => {
        assert.equal(input.onAgentMessage, undefined);
        return {
          text: "final only",
          sessionId: "thread-1",
          threadId: "thread-1",
          turnId: "turn-1",
          streamedMessageCount: 0,
          streamedFinalMessageCount: 0,
          model: { model: "gpt-5.5", source: "auto" },
        };
      },
      stop: () => false,
    };

    await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx");

    assert.deepEqual(replies, ["final only"]);
    assert.equal(session.inFlightSince, undefined);
  } finally {
    if (previous === undefined) delete process.env.CLAWGW_APP_SERVER_STREAMING_DELIVERY;
    else process.env.CLAWGW_APP_SERVER_STREAMING_DELIVERY = previous;
  }
});

test("streamed App Server heartbeat notify messages are unwrapped before delivery", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      await input.onAgentMessage({
        text: [
          "<heartbeat>",
          "  <automation_id>clawgw-test</automation_id>",
          "  <decision>NOTIFY</decision>",
          "  <message>hi</message>",
          "</heartbeat>",
        ].join("\n"),
        turnId: "turn-1",
        itemId: "item-1",
      });
      return {
        text: [
          "<heartbeat>",
          "  <automation_id>clawgw-test</automation_id>",
          "  <decision>NOTIFY</decision>",
          "  <message>hi</message>",
          "</heartbeat>",
        ].join("\n"),
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        streamedMessageCount: 1,
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "heartbeat", "ctx");

  assert.deepEqual(replies, ["hi"]);
});

test("streamed App Server silent heartbeat messages are not delivered", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      await input.onAgentMessage({
        text: [
          "<heartbeat>",
          "  <automation_id>clawgw-test</automation_id>",
          "  <decision>SILENT</decision>",
          "  <message>internal only</message>",
          "</heartbeat>",
        ].join("\n"),
        turnId: "turn-1",
        itemId: "item-1",
      });
      return {
        text: [
          "<heartbeat>",
          "  <automation_id>clawgw-test</automation_id>",
          "  <decision>SILENT</decision>",
          "  <message>internal only</message>",
          "</heartbeat>",
        ].join("\n"),
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        streamedMessageCount: 1,
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "heartbeat", "ctx");

  assert.deepEqual(replies, []);
});

test("automation bridge does not mark a failed heartbeat run handled", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-claim-"));
  const automation = await createHeartbeatAutomation(codexHome);
  const runtime = new GatewayRuntime();
  const calls = [];
  const logs = [];
  let deliveryState = { version: 1, accounts: {} };
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  runtime.store = {
    listAccounts: async () => [account],
    getSession: async () => ({ accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() }),
    loadDeliveryState: async () => deliveryState,
    loadContextTokens: async () => ({
      "wx:peer": {
        key: "wx:peer",
        accountId: "wx",
        peerId: "peer",
        contextToken: "ctx",
        updatedAt: new Date().toISOString(),
      },
    }),
    markAutomationRunHandled: async (input) => {
      calls.push("mark");
      deliveryState.accounts.wx = {
        accountId: "wx",
        deliveredTurnIds: {},
        handledAutomationRuns: {
          [`${input.automationId}:${input.runAtMs}`]: {
            automationId: input.automationId,
            runAtMs: input.runAtMs,
            handledAt: new Date().toISOString(),
          },
        },
      };
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.runCodexTurn = async () => {
    calls.push("run");
    throw new Error("iLink sendmessage returned -2");
  };

  await assert.rejects(() => runtime.processAutomationBridgeRuns(bridgeConfig, account), /iLink sendmessage returned -2/);

  assert.deepEqual(calls, ["run"]);
  assert.deepEqual(deliveryState, { version: 1, accounts: {} });
  assert.equal(logs.some((entry) => entry.event === "automation_bridge_turn_failed"), true);
  const failure = logs.find((entry) => entry.event === "automation_bridge_turn_failed");
  assert.equal(failure.data.automationId, automation.automationId);
  assert.equal(failure.data.error, "iLink sendmessage returned -2");
  assert.equal(logs.some((entry) => entry.event === "automation_bridge_turn_done"), false);
});

test("automation bridge runs with a stale cached target and defers delivery", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-stale-token-"));
  const automation = await createHeartbeatAutomation(codexHome);
  const runtime = new GatewayRuntime();
  let deliveryState = { version: 1, accounts: {} };
  let session = { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() };
  const calls = [];
  const pending = [];
  const logs = [];
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  runtime.store = {
    listAccounts: async () => [account],
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    loadDeliveryState: async () => deliveryState,
    loadContextTokens: async () => ({
      "wx:peer": {
        key: "wx:peer",
        accountId: "wx",
        peerId: "peer",
        contextToken: "old-ctx",
        updatedAt: "2026-05-29T02:00:00.000Z",
      },
    }),
    upsertPendingAutomationDelivery: async (record) => {
      pending.push(record);
    },
    markAutomationRunHandled: async () => {
      calls.push("mark");
      deliveryState.accounts.wx = {
        accountId: "wx",
        deliveredTurnIds: {},
        handledAutomationRuns: {
          [`${automation.automationId}:${automation.runAtMs + 60_000}`]: {
            automationId: automation.automationId,
            runAtMs: automation.runAtMs + 60_000,
            handledAt: new Date().toISOString(),
          },
        },
      };
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => {
    throw new Error("stale context should not be used for direct WeChat send");
  };
  runtime.codex = {
    run: async () => {
      calls.push("run");
      return {
        text: "scheduled result",
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  const processed = await runtime.processAutomationBridgeRuns(bridgeConfig, account);

  assert.equal(processed, 1);
  assert.deepEqual(calls, ["run", "mark"]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].automationId, automation.automationId);
  assert.equal(pending[0].message, "scheduled result");
  assert.equal(pending[0].reason, "stale_or_missing_context_token");
  assert.equal(logs.some((entry) => entry.event === "automation_bridge_no_target"), false);
  assert.equal(logs.some((entry) => entry.event === "automation_delivery_deferred"), true);
});

test("automation bridge logs a missing context token once for the same due run", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-no-target-dedupe-"));
  await createHeartbeatAutomation(codexHome);
  const runtime = new GatewayRuntime();
  const logs = [];
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  runtime.store = {
    getSession: async () => ({ accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() }),
    loadDeliveryState: async () => ({ version: 1, accounts: {} }),
    loadContextTokens: async () => ({}),
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.runCodexTurn = async () => {
    throw new Error("should not run without a context token");
  };

  const first = await runtime.processAutomationBridgeRuns(bridgeConfig, account);
  const second = await runtime.processAutomationBridgeRuns(bridgeConfig, account);

  assert.equal(first, 0);
  assert.equal(second, 0);
  assert.deepEqual(logs.map((entry) => entry.event), ["automation_bridge_no_target"]);
});

test("automation bridge logs active automations left on replaced threads once", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-replaced-thread-"));
  const automation = await createHeartbeatAutomation(codexHome, { targetThreadId: "thread-old" });
  const runtime = new GatewayRuntime();
  const logs = [];
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  runtime.store = {
    getSession: async () => ({
      accountId: "wx",
      sessionId: "thread-new",
      threadId: "thread-new",
      replacedThreadIds: ["thread-old"],
      updatedAt: new Date().toISOString(),
    }),
    loadDeliveryState: async () => ({ version: 1, accounts: {} }),
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };

  const first = await runtime.processAutomationBridgeRuns(bridgeConfig, account);
  const second = await runtime.processAutomationBridgeRuns(bridgeConfig, account);

  assert.equal(first, 0);
  assert.equal(second, 0);
  assert.equal(logs.filter((entry) => entry.event === "automation_bridge_replaced_thread_skipped").length, 1);
  const skipped = logs.find((entry) => entry.event === "automation_bridge_replaced_thread_skipped");
  assert.deepEqual(skipped?.data, {
    accountId: "wx",
    automationId: automation.automationId,
    oldThreadId: "thread-old",
    currentThreadId: "thread-new",
    reason: "target_thread_replaced",
    action: "recreate_or_rebind_automation",
  });
});

test("automation bridge skips a heartbeat run deleted before claim", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-delete-race-"));
  const automation = await createHeartbeatAutomation(codexHome);
  const runtime = new GatewayRuntime();
  const calls = [];
  let deliveryState = { version: 1, accounts: {} };
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  runtime.store = {
    listAccounts: async () => [account],
    getSession: async () => ({ accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() }),
    loadDeliveryState: async () => deliveryState,
    loadContextTokens: async () => {
      const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
      db.prepare("delete from automations where id=?").run(automation.automationId);
      db.close();
      return {
        "wx:peer": {
          key: "wx:peer",
          accountId: "wx",
          peerId: "peer",
          contextToken: "ctx",
          updatedAt: new Date().toISOString(),
        },
      };
    },
    markAutomationRunHandled: async (input) => {
      calls.push("mark");
      deliveryState.accounts.wx = {
        accountId: "wx",
        deliveredTurnIds: {},
        handledAutomationRuns: {
          [`${input.automationId}:${input.runAtMs}`]: {
            automationId: input.automationId,
            runAtMs: input.runAtMs,
            handledAt: new Date().toISOString(),
          },
        },
      };
    },
    log: async () => undefined,
  };
  runtime.runCodexTurn = async () => {
    calls.push("run");
  };

  const processed = await runtime.processAutomationBridgeRuns(bridgeConfig, account);

  assert.equal(processed, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(deliveryState, { version: 1, accounts: {} });
  const db = new DatabaseSync(path.join(codexHome, "sqlite", "codex-dev.db"));
  const row = db.prepare("select * from automations where id=?").get(automation.automationId);
  db.close();
  assert.equal(row, undefined);
});

test("automation bridge sends heartbeat with the latest cached context token", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-context-"));
  await createHeartbeatAutomation(codexHome);
  const runtime = new GatewayRuntime();
  let deliveryState = { version: 1, accounts: {} };
  let capturedContextToken = "not-called";
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  runtime.store = {
    listAccounts: async () => [account],
    getSession: async () => ({ accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() }),
    loadDeliveryState: async () => deliveryState,
    loadContextTokens: async () => ({
      "wx:peer": {
        key: "wx:peer",
        accountId: "wx",
        peerId: "peer",
        contextToken: "stale-ctx",
        updatedAt: new Date().toISOString(),
      },
    }),
    markAutomationRunHandled: async (input) => {
      deliveryState.accounts.wx = {
        accountId: "wx",
        deliveredTurnIds: {},
        handledAutomationRuns: {
          [`${input.automationId}:${input.runAtMs}`]: {
            automationId: input.automationId,
            runAtMs: input.runAtMs,
            handledAt: new Date().toISOString(),
          },
        },
      };
    },
    log: async () => undefined,
  };
  runtime.runCodexTurn = async (_config, _account, _client, _peerId, _text, contextToken) => {
    capturedContextToken = contextToken;
  };

  const processed = await runtime.processAutomationBridgeRuns(bridgeConfig, account);

  assert.equal(processed, 1);
  assert.equal(capturedContextToken, "stale-ctx");
});

test("automation bridge uses injected store codex runner and WeChat client factory", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-bridge-injected-deps-"));
  const automation = await createHeartbeatAutomation(codexHome);
  let deliveryState = { version: 1, accounts: {} };
  let session = { accountId: "wx", sessionId: "thread-1", threadId: "thread-1", updatedAt: new Date().toISOString() };
  const clientFactoryCalls = [];
  const typingCalls = [];
  const sentTexts = [];
  const codexInputs = [];
  const bridgeConfig = {
    ...config,
    codex: {
      ...config.codex,
      codexHome,
      workspacePath: path.join(codexHome, "workspace"),
      runner: "app-server",
    },
  };
  const runtime = new GatewayRuntime({
    store: {
      listAccounts: async () => [account],
      getSession: async () => session,
      saveSession: async (next) => {
        session = next;
      },
      loadDeliveryState: async () => deliveryState,
      loadContextTokens: async () => ({
        "wx:peer": {
          key: "wx:peer",
          accountId: "wx",
          peerId: "peer",
          contextToken: "ctx",
          updatedAt: new Date().toISOString(),
        },
      }),
      markAutomationRunHandled: async (input) => {
        deliveryState.accounts.wx = {
          accountId: "wx",
          deliveredTurnIds: {},
          handledAutomationRuns: {
            [`${input.automationId}:${input.runAtMs}`]: {
              automationId: input.automationId,
              runAtMs: input.runAtMs,
              handledAt: new Date().toISOString(),
            },
          },
        };
      },
      markTurnDelivered: async () => undefined,
      log: async () => undefined,
    },
    codex: {
      run: async (input) => {
        codexInputs.push(input);
        return {
          text: "smoke result",
          sessionId: "thread-1",
          threadId: "thread-1",
          turnId: "turn-1",
          model: { model: "gpt-5.5", source: "auto" },
        };
      },
      stop: () => false,
    },
    createClient: (_config, clientAccount) => {
      clientFactoryCalls.push(clientAccount.accountId);
      return {
        sendTyping: async (peerId, active, contextToken) => {
          typingCalls.push({ peerId, active, contextToken });
        },
        sendText: async (peerId, text, contextToken) => {
          sentTexts.push({ peerId, text, contextToken });
        },
      };
    },
  });

  const processed = await runtime.processAutomationBridgeRuns(bridgeConfig, account);

  assert.equal(processed, 1);
  assert.deepEqual(clientFactoryCalls, ["wx"]);
  assert.equal(codexInputs.length, 1);
  assert.match(codexInputs[0].text, new RegExp(automation.automationId));
  assert.deepEqual(typingCalls.map((call) => call.active), [true, false]);
  assert.deepEqual(sentTexts, [{ peerId: "peer", text: "smoke result", contextToken: "ctx" }]);
});

test("iLink -2 send failure clears cached context tokens", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() };
  let clearedAccountId;
  const logs = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    clearContextTokensForAccount: async (accountId) => {
      clearedAccountId = accountId;
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => {
    throw new Error("iLink sendmessage returned -2");
  };
  runtime.codex = {
    run: async () => ({
      text: "done",
      sessionId: "session-1",
      turnId: "turn-1",
      model: { model: "gpt-5.5", source: "auto" },
    }),
    stop: () => false,
  };

  await assert.rejects(() => runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx"), /iLink sendmessage returned -2/);

  assert.equal(clearedAccountId, "wx");
  assert.equal(logs.some((entry) => entry.event === "context_tokens_cleared"), true);
  assert.equal(session.inFlightSince, undefined);
});

test("automation delivery send failure stores latest pending message instead of failing the turn", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() };
  const pending = [];
  const logs = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    clearContextTokensForAccount: async () => undefined,
    upsertPendingAutomationDelivery: async (record) => {
      pending.push(record);
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => {
    throw new Error("iLink sendmessage returned -2");
  };
  runtime.codex = {
    run: async () => ({
      text: "scheduled result",
      sessionId: "session-1",
      turnId: "turn-1",
      model: { model: "gpt-5.5", source: "auto" },
    }),
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx", {
    automationId: "auto-1",
    runAtMs: 1780070000000,
  });

  assert.equal(pending.length, 1);
  assert.equal(pending[0].automationId, "auto-1");
  assert.equal(pending[0].message, "scheduled result");
  assert.equal(logs.some((entry) => entry.event === "automation_delivery_deferred"), true);
  assert.equal(session.inFlightSince, undefined);
});

test("automation delivery without a usable context token does not send typing state", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() };
  const pending = [];
  const typingCalls = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    upsertPendingAutomationDelivery: async (record) => {
      pending.push(record);
    },
    log: async () => undefined,
  };
  runtime.codex = {
    run: async () => ({
      text: "scheduled result",
      sessionId: "session-1",
      turnId: "turn-1",
      model: { model: "gpt-5.5", source: "auto" },
    }),
    stop: () => false,
  };
  const client = {
    sendTyping: async (peerId, active, contextToken) => {
      typingCalls.push({ peerId, active, contextToken });
    },
  };

  await runtime.runCodexTurn(config, account, client, "peer", "task", undefined, {
    automationId: "auto-1",
    runAtMs: 1780070000000,
  });

  assert.deepEqual(typingCalls, []);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].reason, "stale_or_missing_context_token");
});

test("streamed automation send failure is not logged as delivered", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() };
  const pending = [];
  const logs = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    clearContextTokensForAccount: async () => undefined,
    upsertPendingAutomationDelivery: async (record) => {
      pending.push(record);
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => {
    throw new Error("iLink sendmessage returned -2");
  };
  runtime.codex = {
    run: async (input) => {
      await input.onAgentMessage({
        text: "streamed scheduled result",
        turnId: "turn-1",
        itemId: "item-1",
      });
      return {
        text: "streamed scheduled result",
        sessionId: "session-1",
        turnId: "turn-1",
        streamedMessageCount: 1,
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx", {
    automationId: "auto-1",
    runAtMs: 1780070000000,
  });

  assert.equal(pending.length, 1);
  assert.equal(logs.some((entry) => entry.event === "automation_delivery_deferred"), true);
  assert.equal(logs.some((entry) => entry.event === "codex_agent_message_delivered"), false);
});

test("new WeChat message flushes pending automation deliveries with the fresh context token", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const claimed = [];
  const completedClaims = [];
  let startedText;
  const delivery = {
    automationId: "auto-1",
    message: "latest scheduled result",
    runAtMs: 1780070000000,
    deferredAt: "2026-05-31T00:00:00.000Z",
    updatedAt: "2026-05-31T00:00:00.000Z",
    claimId: "claim-1",
    claimedAt: "2026-05-31T00:00:01.000Z",
  };
  runtime.store = {
    saveContextToken: async () => undefined,
    listPendingAutomationDeliveries: async () => [delivery],
    claimPendingAutomationDelivery: async (_accountId, automationId, updatedAt) => {
      claimed.push({ automationId, updatedAt });
      return delivery;
    },
    completePendingAutomationDeliveryClaim: async (_accountId, automationId, claimId) => {
      completedClaims.push({ automationId, claimId });
      return true;
    },
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, peerId, text, contextToken) => {
    replies.push({ peerId, text, contextToken });
  };
  runtime.startCodexTurn = function (_config, _account, _client, _peerId, text) {
    startedText = text;
  };

  await runtime.handleMessage(config, account, message("new user message"));

  assert.deepEqual(replies, [{ peerId: "peer", text: "latest scheduled result", contextToken: "ctx" }]);
  assert.deepEqual(claimed, [{ automationId: "auto-1", updatedAt: "2026-05-31T00:00:00.000Z" }]);
  assert.deepEqual(completedClaims, [{ automationId: "auto-1", claimId: "claim-1" }]);
  assert.equal(startedText, "new user message");
});

test("new WeChat message flushes only the latest pending automation delivery", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const claimed = [];
  const removed = [];
  const completedClaims = [];
  const logs = [];
  let startedText;
  const olderDelivery = {
    automationId: "auto-old",
    message: "older scheduled result",
    runAtMs: 1780070000000,
    deferredAt: "2026-05-31T00:00:00.000Z",
    updatedAt: "2026-05-31T00:00:00.000Z",
  };
  const latestDelivery = {
    automationId: "auto-new",
    message: "latest scheduled result",
    runAtMs: 1780070060000,
    deferredAt: "2026-05-31T00:01:00.000Z",
    updatedAt: "2026-05-31T00:01:00.000Z",
    claimId: "claim-new",
    claimedAt: "2026-05-31T00:01:01.000Z",
  };
  runtime.store = {
    saveContextToken: async () => undefined,
    listPendingAutomationDeliveries: async () => [olderDelivery, latestDelivery],
    removePendingAutomationDelivery: async (_accountId, automationId, updatedAt) => {
      removed.push({ automationId, updatedAt });
      return true;
    },
    claimPendingAutomationDelivery: async (_accountId, automationId, updatedAt) => {
      claimed.push({ automationId, updatedAt });
      return automationId === "auto-new" ? latestDelivery : undefined;
    },
    completePendingAutomationDeliveryClaim: async (_accountId, automationId, claimId) => {
      completedClaims.push({ automationId, claimId });
      return true;
    },
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async (_client, peerId, text, contextToken) => {
    replies.push({ peerId, text, contextToken });
  };
  runtime.startCodexTurn = function (_config, _account, _client, _peerId, text) {
    startedText = text;
  };

  await runtime.handleMessage(config, account, message("new user message"));

  assert.deepEqual(replies, [{ peerId: "peer", text: "latest scheduled result", contextToken: "ctx" }]);
  assert.deepEqual(removed, [{ automationId: "auto-old", updatedAt: "2026-05-31T00:00:00.000Z" }]);
  assert.deepEqual(claimed, [{ automationId: "auto-new", updatedAt: "2026-05-31T00:01:00.000Z" }]);
  assert.deepEqual(completedClaims, [{ automationId: "auto-new", claimId: "claim-new" }]);
  assert.equal(logs.some((entry) => entry.event === "automation_delivery_flushed"), true);
  const staleLog = logs.find((entry) => entry.event === "automation_delivery_flush_stale");
  assert.equal(staleLog?.data.automationId, "auto-old");
  assert.equal(staleLog?.data.phase, "superseded_by_latest");
  assert.equal(startedText, "new user message");
});

test("stale pending automation flush skips the old message and keeps the user prompt flowing", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const logs = [];
  let startedText;
  runtime.store = {
    saveContextToken: async () => undefined,
    listPendingAutomationDeliveries: async () => [
      {
        automationId: "auto-1",
        message: "stale scheduled result",
        runAtMs: 1780070000000,
        deferredAt: "2026-05-31T00:00:00.000Z",
        updatedAt: "2026-05-31T00:00:00.000Z",
      },
    ],
    claimPendingAutomationDelivery: async () => undefined,
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async (_client, peerId, text, contextToken) => {
    replies.push({ peerId, text, contextToken });
  };
  runtime.startCodexTurn = function (_config, _account, _client, _peerId, text) {
    startedText = text;
  };

  await runtime.handleMessage(config, account, message("new user message"));

  assert.deepEqual(replies, []);
  assert.equal(logs.some((entry) => entry.event === "automation_delivery_flushed"), false);
  const staleLog = logs.find((entry) => entry.event === "automation_delivery_flush_stale");
  assert.equal(staleLog?.data.automationId, "auto-1");
  assert.equal(staleLog?.data.runAtMs, 1780070000000);
  assert.equal(startedText, "new user message");
});

test("pending automation flush does not send a claim that has stopped being current", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  const completedClaims = [];
  const logs = [];
  let startedText;
  const delivery = {
    automationId: "auto-1",
    message: "superseded scheduled result",
    runAtMs: 1780070000000,
    deferredAt: "2026-05-31T00:00:00.000Z",
    updatedAt: "2026-05-31T00:00:00.000Z",
    claimId: "claim-1",
    claimedAt: "2026-05-31T00:00:01.000Z",
  };
  runtime.store = {
    saveContextToken: async () => undefined,
    listPendingAutomationDeliveries: async () => [delivery],
    claimPendingAutomationDelivery: async () => delivery,
    isPendingAutomationDeliveryClaimCurrent: async () => false,
    completePendingAutomationDeliveryClaim: async (_accountId, automationId, claimId) => {
      completedClaims.push({ automationId, claimId });
      return true;
    },
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async (_client, peerId, text, contextToken) => {
    replies.push({ peerId, text, contextToken });
  };
  runtime.startCodexTurn = function (_config, _account, _client, _peerId, text) {
    startedText = text;
  };

  await runtime.handleMessage(config, account, message("new user message"));

  assert.deepEqual(replies, []);
  assert.deepEqual(completedClaims, []);
  const staleLog = logs.find((entry) => entry.event === "automation_delivery_flush_stale");
  assert.equal(staleLog?.data.automationId, "auto-1");
  assert.equal(staleLog?.data.claimId, "claim-1");
  assert.equal(staleLog?.data.phase, "pre_send");
  assert.equal(startedText, "new user message");
});

test("pending automation flush restores a claimed delivery when WeChat send fails", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const restored = [];
  const cleared = [];
  const logs = [];
  const delivery = {
    automationId: "auto-1",
    message: "scheduled result",
    runAtMs: 1780070000000,
    deferredAt: "2026-05-31T00:00:00.000Z",
    updatedAt: "2026-05-31T00:00:00.000Z",
    claimId: "claim-1",
    claimedAt: "2026-05-31T00:00:01.000Z",
  };
  runtime.store = {
    saveContextToken: async () => undefined,
    listPendingAutomationDeliveries: async () => [delivery],
    claimPendingAutomationDelivery: async () => delivery,
    restorePendingAutomationDeliveryIfAbsent: async (_accountId, restoredDelivery) => {
      restored.push(restoredDelivery);
      return true;
    },
    clearContextTokensForAccount: async (accountId) => {
      cleared.push(accountId);
    },
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => {
    throw new Error("iLink sendmessage returned -2");
  };
  runtime.startCodexTurn = function () {
    throw new Error("new user prompt should not start after a context-token send failure");
  };

  await runtime.handleMessage(config, account, message("new user message"));

  assert.deepEqual(restored, [delivery]);
  assert.deepEqual(cleared, ["wx"]);
  assert.equal(logs.some((entry) => entry.event === "automation_delivery_flush_failed"), true);
});

test("streamed App Server assistant message is the only progress output", async () => {
  const runtime = new GatewayRuntime();
  const pending = createDeferred();
  let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      await input.onAgentMessage({
        text: "hi",
        turnId: "turn-1",
        itemId: "item-1",
      });
      await pending.promise;
      return {
        text: "hi",
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        streamedMessageCount: 1,
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  const turn = runtime.runCodexTurn(config, account, {}, "peer", "repeat hi", "ctx");
  await sleep(30);

  assert.deepEqual(replies, ["hi"]);

  pending.resolve();
  await turn;
});

test("direct Codex turn marks the reply delivered before clearing in-flight state", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() };
  let inFlightWhenMarked;
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async () => undefined;
  runtime.markTurnDelivered = async () => {
    inFlightWhenMarked = session.inFlightSince;
  };
  runtime.codex = {
    run: async () => ({
      text: "done",
      sessionId: "session-1",
      turnId: "turn-1",
      model: { model: "gpt-5.5", source: "auto" },
    }),
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx");

  assert.equal(typeof inFlightWhenMarked, "string");
  assert.equal(session.inFlightSince, undefined);
});

test("stop aborts the running task without sending a Codex failed reply", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    saveContextToken: async () => undefined,
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      if (!input.signal.aborted) {
        await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
      }
      throw new Error("Codex task was stopped.");
    },
    stop: () => true,
  };

  const turn = runtime.runCodexTurn(config, account, {}, "peer", "long task", "ctx");
  while (!runtime.abortControllers.has("wx")) {
    await sleep(1);
  }

  await runtime.handleMessage(config, account, message("stop"));
  await turn;

  assert.equal(replies.length, 1);
  assert.match(replies[0], /\u5df2\u505c\u6b62/);
  assert.equal(session.inFlightSince, undefined);
});

test("stopped first App Server turn preserves the fresh thread id for recovery", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", updatedAt: new Date().toISOString() };
  const replies = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    log: async () => undefined,
  };
  runtime.reply = async (_client, _peerId, text) => {
    replies.push(text);
  };
  runtime.codex = {
    run: async (input) => {
      await input.onThreadReady({ threadId: "thread-fresh", sessionId: "thread-fresh" });
      throw new Error("Codex task was stopped.");
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "first task", "ctx");

  assert.equal(session.threadId, "thread-fresh");
  assert.equal(session.sessionId, "thread-fresh");
  assert.equal(session.inFlightSince, undefined);
  assert.deepEqual(replies, []);
});

test("runtime logs existing Codex thread resume fallback before saving the new thread", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", threadId: "thread-old", sessionId: "thread-old", updatedAt: new Date().toISOString() };
  const logs = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    markTurnDelivered: async () => undefined,
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => undefined;
  runtime.codex = {
    run: async (input) => {
      await input.onThreadResumeFailed({
        threadId: "thread-old",
        error: "no rollout found for thread id thread-old",
      });
      await input.onThreadReady({ threadId: "thread-new", sessionId: "thread-new" });
      return {
        text: "new thread reply",
        sessionId: "thread-new",
        threadId: "thread-new",
        turnId: "turn-new",
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx");

  assert.equal(session.threadId, "thread-new");
  assert.deepEqual(session.replacedThreadIds, ["thread-old"]);
  const fallbackLog = logs.find((entry) => entry.event === "codex_thread_resume_failed_fallback");
  assert.deepEqual(fallbackLog?.data, {
    accountId: "wx",
    threadId: "thread-old",
    error: "no rollout found for thread id thread-old",
    action: "start_fresh_thread",
  });
  const recoveredLog = logs.find((entry) => entry.event === "codex_thread_resume_fallback_recovered");
  assert.deepEqual(recoveredLog?.data, {
    accountId: "wx",
    oldThreadId: "thread-old",
    newThreadId: "thread-new",
    error: "no rollout found for thread id thread-old",
    action: "start_fresh_thread",
  });
});

test("runtime logs unhealthy thread MCP startup status", async () => {
  const runtime = new GatewayRuntime();
  let session = { accountId: "wx", threadId: "thread-1", sessionId: "thread-1", updatedAt: new Date().toISOString() };
  const logs = [];
  runtime.store = {
    getSession: async () => session,
    saveSession: async (next) => {
      session = next;
    },
    markTurnDelivered: async () => undefined,
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };
  runtime.reply = async () => undefined;
  runtime.codex = {
    run: async (input) => {
      await input.onThreadMcpStatus?.({
        threadId: "thread-1",
        serverName: gatewayThreadMcpServerName,
        status: "failed",
        message: "spawn ENOENT",
        action: "set_CLAWGW_THREAD_MCP_ENABLED_0",
      });
      return {
        text: "reply",
        sessionId: "thread-1",
        threadId: "thread-1",
        turnId: "turn-1",
        model: { model: "gpt-5.5", source: "auto" },
      };
    },
    stop: () => false,
  };

  await runtime.runCodexTurn(config, account, {}, "peer", "task", "ctx");

  const mcpLog = logs.find((entry) => entry.event === "codex_thread_mcp_unhealthy");
  assert.deepEqual(mcpLog?.data, {
    accountId: "wx",
    threadId: "thread-1",
    serverName: gatewayThreadMcpServerName,
    status: "failed",
    message: "spawn ENOENT",
    action: "set_CLAWGW_THREAD_MCP_ENABLED_0",
  });
});

test("account loop reloads latest config before starting Codex turn", async () => {
  const runtime = new GatewayRuntime();
  const latestConfig = {
    ...config,
    codex: {
      ...config.codex,
      permissionMode: "danger",
    },
  };
  let capturedConfig;
  const originalGetUpdates = WeixinClient.prototype.getUpdates;
  WeixinClient.prototype.getUpdates = async () => ({
    msgs: [message("needs shell")],
    longpolling_timeout_ms: 0,
  });
  runtime.running = true;
  runtime.store = {
    loadConfig: async () => latestConfig,
    getSession: async () => ({ accountId: "wx", updatedAt: new Date().toISOString() }),
    saveContextToken: async () => undefined,
    updateAccount: async () => undefined,
    log: async () => undefined,
  };
  runtime.startCodexTurn = function (configForTurn) {
    capturedConfig = configForTurn;
    this.running = false;
  };

  try {
    await runtime.runAccount(config, account);
  } finally {
    WeixinClient.prototype.getUpdates = originalGetUpdates;
  }

  assert.equal(capturedConfig.codex.permissionMode, "danger");
});

test("runtime startup treats persisted in-flight markers as stale", async () => {
  const sessions = {
    wx: {
      accountId: "wx",
      sessionId: "session-1",
      inFlightSince: "2026-05-29T14:44:33.621Z",
      updatedAt: new Date().toISOString(),
    },
  };
  const logs = [];
  const cleared = await clearStaleInFlightSessions(
    {
      getSession: async (accountId) => sessions[accountId],
      saveSession: async (session) => {
        sessions[session.accountId] = session;
      },
      log: async (event, data) => {
        logs.push({ event, data });
      },
    },
    [{ accountId: "wx" }],
  );

  assert.equal(cleared, 1);
  assert.equal(sessions.wx.inFlightSince, undefined);
  assert.deepEqual(logs, [{ event: "stale_inflight_cleared", data: { accounts: 1 } }]);
});
