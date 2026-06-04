import assert from "node:assert/strict";
import test from "node:test";

import {
  AppServerEventState,
  appServerEventStateOptionsFromEnv,
  normalizeAppServerNotification,
} from "../dist/app-server-events.js";

test("AppServerEventState buffers new item/completed messages and dedupes by turn item phase", () => {
  const state = new AppServerEventState();
  const first = state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "msg-1", text: "working", phase: "commentary" },
    },
  });
  const duplicate = state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "msg-1", text: "working", phase: "commentary" },
    },
  });

  assert.deepEqual(first.agentMessages.map((message) => message.item.text), ["working"]);
  assert.deepEqual(duplicate.agentMessages, []);
  assert.deepEqual(state.itemsForTurn("thread-1", "turn-1").map((item) => item.id), ["msg-1"]);
});

test("AppServerEventState treats the same item id with a different phase as a distinct update", () => {
  const state = new AppServerEventState();
  state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "msg-1", text: "draft", phase: "commentary" },
    },
  });

  const next = state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "msg-1", text: "final", phase: "final_answer" },
    },
  });

  assert.deepEqual(next.agentMessages.map((message) => [message.item.text, message.item.phase]), [["final", "final_answer"]]);
  assert.deepEqual(state.itemsForTurn("thread-1", "turn-1").map((item) => item.text), ["draft", "final"]);
});

test("AppServerEventState stores item/started without emitting assistant messages", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "item/started",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "commandExecution", id: "cmd-1", command: "npm test", status: "running" },
    },
  });

  assert.equal(result.normalized.kind, "item");
  assert.deepEqual(result.agentMessages, []);
  assert.deepEqual(
    state.itemsForTurn("thread-1", "turn-1").map((item) => [item.id, item.lifecyclePhase, item.status]),
    [["cmd-1", "started", "running"]],
  );
});

test("AppServerEventState keeps item started and completed lifecycle phases distinct", () => {
  const state = new AppServerEventState();
  state.applyNotification({
    method: "item/started",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "mcpToolCall", id: "call-1", server: "clawgw_thread", tool: "automation_update", status: "running" },
    },
  });
  const completed = state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "mcpToolCall", id: "call-1", server: "clawgw_thread", tool: "automation_update", status: "completed" },
    },
  });

  assert.equal(completed.normalized.kind, "mcpToolCall");
  assert.deepEqual(
    state.itemsForTurn("thread-1", "turn-1").map((item) => [item.id, item.lifecyclePhase, item.status]),
    [
      ["call-1", "started", "running"],
      ["call-1", "completed", "completed"],
    ],
  );
});

test("AppServerEventState tracks turn start and idle completion from raw notifications", () => {
  const state = new AppServerEventState();
  const started = state.applyNotification({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "turn-1" } },
  });
  state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "final-1", text: "done", phase: "final_answer" },
    },
  });
  const idle = state.applyNotification({
    method: "thread/status/changed",
    params: { threadId: "thread-1", status: { type: "idle" } },
  });

  assert.equal(started.normalized.kind, "turnStarted");
  assert.equal(state.turnSnapshot("thread-1", "turn-1").status, "completed");
  assert.equal(idle.completedTurn?.id, "turn-1");
  assert.equal(idle.completedTurn?.items?.at(-1)?.text, "done");
});

test("AppServerEventState can disable idle completion synthesis as a rollback path", () => {
  const state = new AppServerEventState({ synthesizeIdleCompletion: false });
  state.applyNotification({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "turn-1" } },
  });
  state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "final-1", text: "done", phase: "final_answer" },
    },
  });
  const idle = state.applyNotification({
    method: "thread/status/changed",
    params: { threadId: "thread-1", status: { type: "idle" } },
  });

  assert.equal(idle.completedTurn, undefined);
  assert.equal(state.turnSnapshot("thread-1", "turn-1").status, "running");
});

test("appServerEventStateOptionsFromEnv exposes an idle completion rollback switch", () => {
  assert.deepEqual(appServerEventStateOptionsFromEnv({ CLAWGW_APP_SERVER_SYNTHESIZE_IDLE_COMPLETION: "0" }), {
    synthesizeIdleCompletion: false,
  });
  assert.deepEqual(appServerEventStateOptionsFromEnv({}), {});
});

test("AppServerEventState distinguishes aborted turns from completed turns", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: { id: "turn-2", status: "cancelled", error: { message: "stopped" } },
    },
  });

  assert.equal(result.normalized.kind, "turnAborted");
  assert.equal(result.completedTurn?.status, "cancelled");
  assert.equal(state.turnSnapshot("thread-1", "turn-2").status, "aborted");
});

test("AppServerEventState tracks MCP server startup status", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "mcpServer/startupStatus/updated",
    params: { serverName: "clawgw_thread", status: "ready" },
  });

  assert.equal(result.normalized.kind, "mcpStartupStatus");
  assert.deepEqual(state.mcpServerStatus("clawgw_thread"), {
    serverName: "clawgw_thread",
    status: "ready",
  });
});

test("AppServerEventState normalizes legacy codex/event agent messages", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "codex/event",
    params: {
      threadId: "thread-old",
      turnId: "turn-old",
      event: {
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: "legacy progress",
          phase: "commentary",
        },
      },
    },
  });

  assert.equal(result.agentMessages.length, 1);
  assert.equal(result.agentMessages[0].threadId, "thread-old");
  assert.equal(result.agentMessages[0].turnId, "turn-old");
  assert.equal(result.agentMessages[0].item.text, "legacy progress");
  assert.equal(result.agentMessages[0].item.phase, "commentary");
});

test("AppServerEventState normalizes legacy codex/event slash agent messages", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "codex/event/agent_message",
    params: {
      threadId: "thread-old",
      msg: {
        type: "agent_message",
        turn_id: "turn-old",
        message: "slash legacy progress",
        item_id: "legacy-item-1",
        phase: "commentary",
      },
    },
  });

  assert.equal(result.agentMessages.length, 1);
  assert.equal(result.agentMessages[0].threadId, "thread-old");
  assert.equal(result.agentMessages[0].turnId, "turn-old");
  assert.equal(result.agentMessages[0].item.id, "legacy-item-1");
  assert.equal(result.agentMessages[0].item.text, "slash legacy progress");
  assert.equal(result.agentMessages[0].item.phase, "commentary");
});

test("AppServerEventState normalizes legacy task_complete into a completed turn", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "codex/event",
    params: {
      threadId: "thread-old",
      event: {
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn-old",
          last_agent_message: "legacy final",
        },
      },
    },
  });

  assert.equal(result.completedTurn?.id, "turn-old");
  assert.equal(result.completedTurn?.status, "completed");
  assert.equal(result.completedTurn?.items?.at(-1)?.text, "legacy final");
});

test("AppServerEventState normalizes legacy codex/event slash task_complete messages", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "codex/event/task_complete",
    params: {
      threadId: "thread-old",
      msg: {
        type: "task_complete",
        turn_id: "turn-old",
        last_agent_message: "slash legacy final",
      },
    },
  });

  assert.equal(result.completedTurn?.id, "turn-old");
  assert.equal(result.completedTurn?.status, "completed");
  assert.equal(result.completedTurn?.items?.at(-1)?.text, "slash legacy final");
  assert.equal(state.completedTurn("thread-old", "turn-old")?.items?.at(-1)?.text, "slash legacy final");
});

test("AppServerEventState keeps legacy task_complete without thread id addressable by turn id", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "codex/event",
    params: {
      event: {
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn-old",
          last_agent_message: "legacy final",
        },
      },
    },
  });

  assert.equal(result.completedTurn?.id, "turn-old");
  assert.equal(state.completedTurn("thread-later", "turn-old")?.items?.at(-1)?.text, "legacy final");
});

test("AppServerEventState does not expose a known-thread completion to another thread", () => {
  const state = new AppServerEventState();
  state.applyNotification({
    method: "turn/completed",
    params: {
      threadId: "thread-a",
      turn: {
        id: "turn-shared",
        status: "completed",
        items: [{ type: "agentMessage", id: "final-a", text: "thread A final", phase: "final_answer" }],
      },
    },
  });

  assert.equal(state.completedTurn("thread-b", "turn-shared"), undefined);
  assert.deepEqual(state.turnSnapshot("thread-b", "turn-shared"), {
    threadId: "thread-b",
    turnId: "turn-shared",
    status: "running",
    items: [],
  });
});

test("AppServerEventState does not expose an idle-synthesized completion to another thread", () => {
  const state = new AppServerEventState();
  state.applyNotification({
    method: "turn/started",
    params: { threadId: "thread-a", turn: { id: "turn-idle" } },
  });
  state.applyNotification({
    method: "item/completed",
    params: {
      threadId: "thread-a",
      turnId: "turn-idle",
      item: { type: "agentMessage", id: "final-idle", text: "idle final", phase: "final_answer" },
    },
  });
  const idle = state.applyNotification({
    method: "thread/status/changed",
    params: { threadId: "thread-a", status: "idle" },
  });

  assert.equal(idle.completedTurn?.items?.at(-1)?.text, "idle final");
  assert.equal(state.completedTurn("thread-b", "turn-idle"), undefined);
});

test("AppServerEventState normalizes legacy turn_aborted events", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "codex/event",
    params: {
      threadId: "thread-old",
      event: {
        type: "event_msg",
        payload: {
          type: "turn_aborted",
          turn_id: "turn-old",
          reason: "user_stop",
        },
      },
    },
  });

  assert.equal(result.normalized.kind, "turnAborted");
  assert.equal(result.completedTurn?.status, "aborted");
  assert.equal(state.turnSnapshot("thread-old", "turn-old").status, "aborted");
});

test("normalizeAppServerNotification classifies approval and MCP tool events", () => {
  assert.equal(
    normalizeAppServerNotification({
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "cmd-1" },
    })?.kind,
    "approval",
  );
  assert.equal(
    normalizeAppServerNotification({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { type: "mcpToolCall", id: "call-1", server: "clawgw_thread", tool: "automation_update", status: "completed" },
      },
    })?.kind,
    "mcpToolCall",
  );
});

test("AppServerEventState recognizes agent message deltas without delivering them", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "item/agentMessage/delta",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "msg-1",
      delta: "<heartbeat>",
    },
  });

  assert.equal(result.normalized.kind, "itemDelta");
  assert.equal(result.normalized.itemType, "agentMessage");
  assert.equal(result.normalized.delta, "<heartbeat>");
  assert.deepEqual(result.agentMessages, []);
  assert.deepEqual(state.itemsForTurn("thread-1", "turn-1"), []);
});

test("AppServerEventState recognizes MCP tool progress without delivering it", () => {
  const state = new AppServerEventState();
  const result = state.applyNotification({
    method: "item/mcpToolCall/progress",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "call-1",
      progress: { message: "halfway" },
    },
  });

  assert.equal(result.normalized.kind, "mcpToolProgress");
  assert.equal(result.normalized.itemId, "call-1");
  assert.deepEqual(result.agentMessages, []);
  assert.deepEqual(state.itemsForTurn("thread-1", "turn-1"), []);
});
