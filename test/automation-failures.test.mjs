import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatAutomationFailureLines, loadRecentAutomationFailures } from "../dist/automation-failures.js";

test("loadRecentAutomationFailures reads only the log tail when max bytes is small", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-failures-"));
  const logFile = path.join(dir, "gateway.jsonl");
  const oldFailure = {
    ts: "2026-06-01T00:00:00.000Z",
    event: "automation_bridge_turn_failed",
    accountId: "wx-old",
    automationId: "auto-old",
    runAtMs: 1780272000000,
    error: "old failure",
  };
  const recentFailure = {
    ts: "2026-06-01T00:10:00.000Z",
    event: "automation_bridge_turn_failed",
    accountId: "wx-new",
    automationId: "auto-new",
    runAtMs: 1780272600000,
    error: "new failure",
  };
  await fs.writeFile(
    logFile,
    [
      JSON.stringify(oldFailure),
      "x".repeat(4096),
      JSON.stringify(recentFailure),
      "",
    ].join("\n"),
    "utf8",
  );

  const failures = await loadRecentAutomationFailures(logFile, 5, 1024);

  assert.equal(failures.length, 1);
  assert.equal(failures[0].automationId, "auto-new");
  assert.equal(failures[0].error, "new failure");
});

test("loadRecentAutomationFailures includes delivery deferrals and missing context-token runs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-delivery-issues-"));
  const logFile = path.join(dir, "gateway.jsonl");
  await fs.writeFile(
    logFile,
    [
      JSON.stringify({
        ts: "2026-06-01T01:00:00.000Z",
        event: "automation_bridge_no_target",
        accountId: "wx-1",
        automationId: "auto-no-token",
        runAtMs: 1780275600000,
        reason: "stale_or_missing_context_token",
      }),
      JSON.stringify({
        ts: "2026-06-01T01:01:00.000Z",
        event: "automation_delivery_deferred",
        accountId: "wx-1",
        automationId: "auto-deferred",
        runAtMs: 1780275660000,
        turnId: "turn-1",
      }),
      "",
    ].join("\n"),
    "utf8",
  );

  const failures = await loadRecentAutomationFailures(logFile, 5, 4096);
  const lines = formatAutomationFailureLines(failures).join("\n");

  assert.equal(failures.length, 2);
  assert.deepEqual(failures.map((failure) => failure.event), ["automation_delivery_deferred", "automation_bridge_no_target"]);
  assert.match(lines, /Automation delivery issues: recent=2/);
  assert.match(lines, /automation_delivery_deferred auto-deferred: account=wx-1 run=2026-06-01T01:01:00.000Z at=2026-06-01T01:01:00.000Z detail=turn=turn-1/);
  assert.match(lines, /automation_bridge_no_target auto-no-token: account=wx-1 run=2026-06-01T01:00:00.000Z at=2026-06-01T01:00:00.000Z detail=reason=stale_or_missing_context_token/);
});

test("formatAutomationFailureLines hides deleted automation issues when current ids are supplied", () => {
  const failures = [
    {
      event: "automation_delivery_deferred",
      accountId: "wx-1",
      automationId: "deleted-auto",
      runAtMs: 1780275660000,
      turnId: "turn-deleted",
    },
    {
      event: "automation_bridge_turn_failed",
      accountId: "wx-1",
      automationId: "current-auto",
      runAtMs: 1780275720000,
      error: "Codex turn failed",
    },
  ];

  const lines = formatAutomationFailureLines(failures, { currentAutomationIds: new Set(["current-auto"]) }).join("\n");

  assert.match(lines, /Automation delivery issues: recent=1/);
  assert.match(lines, /automation_bridge_turn_failed current-auto/);
  assert.doesNotMatch(lines, /deleted-auto/);
});
