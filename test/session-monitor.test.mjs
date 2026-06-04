import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayStore } from "../dist/store.js";
import { deliverCompletedTurnIfNeeded, displayMessageFromCompletedTurn, extractCompletedTurns, findLatestCompletedTurn } from "../dist/session-monitor.js";

test("extractCompletedTurns returns only completed final messages", () => {
  const jsonl = [
    JSON.stringify({
      timestamp: "2026-05-29T01:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        phase: "commentary",
        content: [{ type: "output_text", text: "working" }],
      },
    }),
    JSON.stringify({
      timestamp: "2026-05-29T01:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-1",
        last_agent_message: "final reply",
      },
    }),
    "not json",
  ].join("\n");

  assert.deepEqual(extractCompletedTurns(jsonl), [
    {
      turnId: "turn-1",
      message: "final reply",
      timestamp: "2026-05-29T01:00:01.000Z",
    },
  ]);
});

test("extractCompletedTurns unwraps heartbeat notify messages", () => {
  const jsonl = [
    JSON.stringify({
      timestamp: "2026-05-29T15:08:27.155Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-heartbeat",
        last_agent_message: [
          "<heartbeat>",
          "  <automation_id>clawgw-mpr221or-bbefac2a</automation_id>",
          "  <decision>NOTIFY</decision>",
          "  <message>hi</message>",
          "</heartbeat>",
        ].join("\n"),
      },
    }),
  ].join("\n");

  assert.deepEqual(extractCompletedTurns(jsonl), [
    {
      turnId: "turn-heartbeat",
      message: "hi",
      automationId: "clawgw-mpr221or-bbefac2a",
      timestamp: "2026-05-29T15:08:27.155Z",
    },
  ]);
});

test("extractCompletedTurns skips silent heartbeat completions", () => {
  const jsonl = [
    JSON.stringify({
      timestamp: "2026-05-29T15:08:27.155Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-heartbeat",
        last_agent_message: [
          "<heartbeat>",
          "  <automation_id>clawgw-mpr221or-bbefac2a</automation_id>",
          "  <decision>SILENT</decision>",
          "  <message>internal status only</message>",
          "</heartbeat>",
        ].join("\n"),
      },
    }),
  ].join("\n");

  assert.deepEqual(extractCompletedTurns(jsonl), []);
});

test("completed turn display strips raw heartbeat directive blocks", () => {
  const message = [
    "<heartbeat>",
    "  <automation_id>clawgw-mpr221or-bbefac2a</automation_id>",
    "  <current_time_iso>2026-05-29T15:18:17.977Z</current_time_iso>",
    "  <instructions>",
    "Send exactly this message to the user: hi",
    "  </instructions>",
    "</heartbeat>",
  ].join("\n");

  assert.equal(displayMessageFromCompletedTurn(message), "");
});

test("completed turn display unwraps embedded heartbeat notify blocks without leaking XML", () => {
  const message = [
    "\u5b9a\u65f6\u7ed3\u679c\uff1a",
    "<heartbeat>",
    "  <automation_id>clawgw-mpr221or-bbefac2a</automation_id>",
    "  <decision>NOTIFY</decision>",
    "  <message>hi</message>",
    "</heartbeat>",
  ].join("\n");

  assert.equal(displayMessageFromCompletedTurn(message), "\u5b9a\u65f6\u7ed3\u679c\uff1a\nhi");
});

test("findLatestCompletedTurn reads the latest completed turn from the Codex session file", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-session-turn-"));
  const sessionsDir = path.join(home, "sessions", "2026", "05", "29");
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.writeFile(
    path.join(sessionsDir, "session-abc.jsonl"),
    [
      JSON.stringify({
        timestamp: "2026-05-29T01:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn-1",
          last_agent_message: "older reply",
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-29T01:05:00.000Z",
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn-2",
          last_agent_message: "newer reply",
        },
      }),
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(await findLatestCompletedTurn(home, "session-abc", "newer reply"), {
    turnId: "turn-2",
    message: "newer reply",
    timestamp: "2026-05-29T01:05:00.000Z",
  });
});

test("deliverCompletedTurnIfNeeded sends one final message once using latest context token", async () => {
  let deliveryState = { accounts: {} };
  const sent = [];
  const store = {
    loadDeliveryState: async () => deliveryState,
    saveDeliveryState: async (next) => {
      deliveryState = next;
    },
    loadContextTokens: async () => ({
      "wx:old": {
        key: "wx:old",
        accountId: "wx",
        peerId: "old",
        contextToken: "ctx-old",
        updatedAt: "2026-05-29T01:00:00.000Z",
      },
      "wx:new": {
        key: "wx:new",
        accountId: "wx",
        peerId: "new",
        contextToken: "ctx-new",
        updatedAt: "2026-05-29T02:00:00.000Z",
      },
    }),
    log: async () => undefined,
  };
  const sendText = async (peerId, text, contextToken) => {
    sent.push({ peerId, text, contextToken });
  };

  const delivered = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: { turnId: "turn-1", message: "final reply" },
    sendText,
  });
  const deliveredAgain = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: { turnId: "turn-1", message: "final reply" },
    sendText,
  });

  assert.equal(delivered, true);
  assert.equal(deliveredAgain, false);
  assert.deepEqual(sent, [{ peerId: "new", text: "final reply", contextToken: "ctx-new" }]);
  assert.equal(typeof deliveryState.accounts.wx.initializedAt, "string");
  assert.equal(deliveryState.accounts.wx.deliveredTurnIds["turn-1"].sessionId, "session-1");
});

test("deliverCompletedTurnIfNeeded drops no-target turns so they are not replayed later", async () => {
  let deliveryState = { accounts: {} };
  const sent = [];
  const logs = [];
  const store = {
    loadDeliveryState: async () => deliveryState,
    saveDeliveryState: async (next) => {
      deliveryState = next;
    },
    loadContextTokens: async () => ({}),
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };

  const handled = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: { turnId: "turn-no-target", message: "old reply" },
    sendText: async (peerId, text, contextToken) => {
      sent.push({ peerId, text, contextToken });
    },
  });
  const handledAgain = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: { turnId: "turn-no-target", message: "old reply" },
    sendText: async (peerId, text, contextToken) => {
      sent.push({ peerId, text, contextToken });
    },
  });

  assert.equal(handled, true);
  assert.equal(handledAgain, false);
  assert.deepEqual(sent, []);
  assert.equal(deliveryState.accounts.wx.deliveredTurnIds["turn-no-target"].sessionId, "session-1");
  assert.equal(logs[0].event, "session_monitor_no_target_dropped");
});

test("deliverCompletedTurnIfNeeded skips turns older than the monitor cursor", async () => {
  const deliveryState = {
    version: 1,
    accounts: {
      wx: {
        accountId: "wx",
        sessionId: "session-1",
        initializedAt: "2026-05-31T00:00:00.000Z",
        monitorCursorTimestamp: "2026-05-31T00:10:00.000Z",
        deliveredTurnIds: {},
      },
    },
  };
  let sendCount = 0;

  const handled = await deliverCompletedTurnIfNeeded({
    store: {
      loadDeliveryState: async () => deliveryState,
      saveDeliveryState: async () => undefined,
      loadContextTokens: async () => ({
        "wx:peer": {
          key: "wx:peer",
          accountId: "wx",
          peerId: "peer",
          contextToken: "ctx",
          updatedAt: "2026-05-31T00:11:00.000Z",
        },
      }),
      log: async () => undefined,
    },
    accountId: "wx",
    sessionId: "session-1",
    turn: {
      turnId: "old-turn",
      message: "old",
      timestamp: "2026-05-31T00:09:59.000Z",
    },
    sendText: async () => {
      sendCount += 1;
    },
  });

  assert.equal(handled, false);
  assert.equal(sendCount, 0);
  assert.equal(deliveryState.accounts.wx.deliveredTurnIds["old-turn"], undefined);
});

test("deliverCompletedTurnIfNeeded marks send failures before rethrowing", async () => {
  let deliveryState = { version: 1, accounts: {} };
  const logs = [];
  const store = {
    updateDeliveryState: async (update) => update(deliveryState),
    loadDeliveryState: async () => deliveryState,
    saveDeliveryState: async (next) => {
      deliveryState = next;
    },
    loadContextTokens: async () => ({
      "wx:peer": {
        key: "wx:peer",
        accountId: "wx",
        peerId: "peer",
        contextToken: "ctx",
        updatedAt: "2026-05-31T00:11:00.000Z",
      },
    }),
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };

  await assert.rejects(
    () =>
      deliverCompletedTurnIfNeeded({
        store,
        accountId: "wx",
        sessionId: "session-1",
        turn: {
          turnId: "turn-send-fail",
          message: "reply",
          timestamp: "2026-05-31T00:12:00.000Z",
        },
        sendText: async () => {
          throw new Error("iLink sendmessage returned -2");
        },
      }),
    /iLink sendmessage returned -2/,
  );

  assert.equal(deliveryState.accounts.wx.deliveredTurnIds["turn-send-fail"].sessionId, "session-1");
  assert.equal(deliveryState.accounts.wx.monitorCursorTimestamp, "2026-05-31T00:12:00.000Z");
  assert.equal(logs[0].event, "session_monitor_send_failed_dropped");

  const handledAgain = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: {
      turnId: "turn-send-fail",
      message: "reply",
      timestamp: "2026-05-31T00:12:00.000Z",
    },
    sendText: async () => {
      throw new Error("should not resend");
    },
  });

  assert.equal(handledAgain, false);
});

test("deliverCompletedTurnIfNeeded suppresses heartbeat backlog because direct bridge owns delivery", async () => {
  let deliveryState = { accounts: {} };
  const logs = [];
  const store = {
    loadDeliveryState: async () => deliveryState,
    saveDeliveryState: async (next) => {
      deliveryState = next;
    },
    loadContextTokens: async () => ({
      "wx:new": {
        key: "wx:new",
        accountId: "wx",
        peerId: "new",
        contextToken: "ctx-new",
        updatedAt: "2026-05-29T02:00:00.000Z",
      },
    }),
    log: async (event, data) => {
      logs.push({ event, data });
    },
  };

  const handled = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: {
      turnId: "turn-heartbeat",
      message: "hi",
      automationId: "clawgw-test",
    },
    sendText: async () => {
      throw new Error("heartbeat backlog should not be sent");
    },
  });
  const handledAgain = await deliverCompletedTurnIfNeeded({
    store,
    accountId: "wx",
    sessionId: "session-1",
    turn: {
      turnId: "turn-heartbeat",
      message: "hi",
      automationId: "clawgw-test",
    },
    sendText: async () => {
      throw new Error("should not retry");
    },
  });

  assert.equal(handled, true);
  assert.equal(handledAgain, false);
  assert.equal(deliveryState.accounts.wx.deliveredTurnIds["turn-heartbeat"].sessionId, "session-1");
  assert.equal(logs[0].event, "session_monitor_heartbeat_suppressed");
});

test("GatewayStore marks direct replies as delivered without leaving monitor uninitialized", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-delivery-state-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.markTurnDelivered("wx", "session-1", "turn-1");

  const state = await store.loadDeliveryState();
  assert.equal(typeof state.accounts.wx.initializedAt, "string");
  assert.equal(state.accounts.wx.deliveredTurnIds["turn-1"].sessionId, "session-1");
});

test("GatewayStore baselines an existing session without a monitor cursor", async () => {
  const store = new GatewayStore();
  const state = {
    version: 1,
    accounts: {
      wx: {
        accountId: "wx",
        sessionId: "session-1",
        initializedAt: "2026-05-30T00:00:00.000Z",
        deliveredTurnIds: {
          "turn-old": {
            turnId: "turn-old",
            sessionId: "session-1",
            deliveredAt: "2026-05-30T00:00:00.000Z",
          },
        },
      },
    },
  };
  store.loadDeliveryState = async () => state;
  store.saveDeliveryState = async (next) => {
    state.accounts = next.accounts;
  };

  const changed = await store.baselineDeliveredTurns("wx", "session-1", ["turn-old", "turn-current"], "2026-05-31T00:12:00.000Z");

  assert.equal(changed, true);
  assert.equal(state.accounts.wx.monitorCursorTimestamp, "2026-05-31T00:12:00.000Z");
  assert.equal(state.accounts.wx.deliveredTurnIds["turn-current"].sessionId, "session-1");
});

test("GatewayStore serializes concurrent delivery-state updates", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-delivery-race-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await Promise.all([
    store.baselineDeliveredTurns("wx-1", "session-1", ["turn-1"]),
    store.baselineDeliveredTurns("wx-2", "session-2", ["turn-2"]),
  ]);

  const state = await store.loadDeliveryState();
  assert.equal(state.accounts["wx-1"].deliveredTurnIds["turn-1"].sessionId, "session-1");
  assert.equal(state.accounts["wx-2"].deliveredTurnIds["turn-2"].sessionId, "session-2");
});

test("GatewayStore keeps only the latest pending message for each automation", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-automation-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old",
    runAtMs: 1,
    reason: "send_failed",
  });
  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });

  const pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");
  assert.equal(pending[0].runAtMs, 2);

  const removed = await store.removePendingAutomationDelivery("wx", "auto-1");
  assert.equal(removed, true);
  assert.deepEqual(await store.listPendingAutomationDeliveries("wx"), []);
});

test("GatewayStore does not replace a newer pending automation with an older run", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-older-run-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });
  const firstPending = (await store.listPendingAutomationDeliveries("wx"))[0];
  await new Promise((resolve) => setTimeout(resolve, 2));
  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old late result",
    runAtMs: 1,
    reason: "send_failed",
  });

  const pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");
  assert.equal(pending[0].runAtMs, 2);
  assert.equal(pending[0].updatedAt, firstPending.updatedAt);
});

test("GatewayStore does not remove a newer pending automation with a stale updatedAt", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-stale-remove-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old",
    runAtMs: 1,
    reason: "send_failed",
  });
  const oldUpdatedAt = (await store.listPendingAutomationDeliveries("wx"))[0].updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 2));
  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });

  const removed = await store.removePendingAutomationDelivery("wx", "auto-1", oldUpdatedAt);
  assert.equal(removed, false);

  const pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");
  assert.equal(pending[0].runAtMs, 2);
});

test("GatewayStore claims only the matching pending automation version", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-claim-version-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old",
    runAtMs: 1,
    reason: "send_failed",
  });
  const oldUpdatedAt = (await store.listPendingAutomationDeliveries("wx"))[0].updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 2));
  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });
  const newUpdatedAt = (await store.listPendingAutomationDeliveries("wx"))[0].updatedAt;

  assert.equal(await store.claimPendingAutomationDelivery("wx", "auto-1", oldUpdatedAt), undefined);

  let pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");

  const claimed = await store.claimPendingAutomationDelivery("wx", "auto-1", newUpdatedAt);
  assert.equal(claimed.message, "new");
  assert.equal(typeof claimed.claimId, "string");
  assert.equal(typeof claimed.claimedAt, "string");

  pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");
  assert.equal(pending[0].claimId, claimed.claimId);
  assert.equal(pending[0].claimedAt, claimed.claimedAt);

  assert.equal(await store.completePendingAutomationDeliveryClaim("wx", "auto-1", claimed.claimId), true);
  assert.deepEqual(await store.listPendingAutomationDeliveries("wx"), []);
});

test("GatewayStore restores a claimed pending automation claim only when no newer pending exists", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-restore-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old",
    runAtMs: 1,
    reason: "send_failed",
  });
  const oldPending = (await store.listPendingAutomationDeliveries("wx"))[0];
  const claimedOld = await store.claimPendingAutomationDelivery("wx", "auto-1", oldPending.updatedAt);

  assert.equal(await store.restorePendingAutomationDeliveryIfAbsent("wx", claimedOld), true);
  let pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending[0].message, "old");
  assert.equal(pending[0].claimId, undefined);
  assert.equal(pending[0].claimedAt, undefined);

  const claimedAgain = await store.claimPendingAutomationDelivery("wx", "auto-1", oldPending.updatedAt);
  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });

  assert.equal(await store.restorePendingAutomationDeliveryIfAbsent("wx", claimedAgain), false);

  pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");
  assert.equal(await store.completePendingAutomationDeliveryClaim("wx", "auto-1", claimedAgain.claimId), false);
});

test("GatewayStore does not restore an old claimed pending automation after a newer run was handled", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-restore-old-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old",
    runAtMs: 1,
    reason: "send_failed",
  });
  const oldPending = (await store.listPendingAutomationDeliveries("wx"))[0];
  const claimedOld = await store.claimPendingAutomationDelivery("wx", "auto-1", oldPending.updatedAt);

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });
  await store.markAutomationRunHandled({
    accountId: "wx",
    automationId: "auto-1",
    runAtMs: 2,
    sessionId: "session-2",
    turnId: "turn-2",
  });
  const newPending = (await store.listPendingAutomationDeliveries("wx"))[0];
  const claimedNew = await store.claimPendingAutomationDelivery("wx", "auto-1", newPending.updatedAt);
  assert.equal(await store.completePendingAutomationDeliveryClaim("wx", "auto-1", claimedNew.claimId), true);

  assert.equal(await store.restorePendingAutomationDeliveryIfAbsent("wx", claimedOld), false);
  assert.deepEqual(await store.listPendingAutomationDeliveries("wx"), []);
});

test("GatewayStore reports whether a pending automation claim is still current", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-pending-current-"));
  process.env.CLAWGW_HOME = home;
  const store = new GatewayStore();
  await store.init();

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "old",
    runAtMs: 1,
    reason: "send_failed",
  });
  const oldPending = (await store.listPendingAutomationDeliveries("wx"))[0];
  const claimedOld = await store.claimPendingAutomationDelivery("wx", "auto-1", oldPending.updatedAt);

  assert.equal(await store.isPendingAutomationDeliveryClaimCurrent("wx", "auto-1", claimedOld.claimId), true);

  await store.upsertPendingAutomationDelivery({
    accountId: "wx",
    automationId: "auto-1",
    message: "new",
    runAtMs: 2,
    reason: "send_failed",
  });

  assert.equal(await store.isPendingAutomationDeliveryClaimCurrent("wx", "auto-1", claimedOld.claimId), false);
  const pending = await store.listPendingAutomationDeliveries("wx");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, "new");
});
