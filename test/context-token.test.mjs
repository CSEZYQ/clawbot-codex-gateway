import assert from "node:assert/strict";
import test from "node:test";

import { contextTokenMaxAgeMs, latestContextToken, latestUsableContextToken } from "../dist/context-token.js";

test("latestUsableContextToken ignores context tokens older than the safe lease window", () => {
  const nowMs = Date.parse("2026-05-31T12:00:00.000Z");
  const records = {
    "wx:old": {
      key: "wx:old",
      accountId: "wx",
      peerId: "old-peer",
      contextToken: "old-token",
      updatedAt: new Date(nowMs - contextTokenMaxAgeMs - 1).toISOString(),
    },
    "wx:new": {
      key: "wx:new",
      accountId: "wx",
      peerId: "new-peer",
      contextToken: "new-token",
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  };

  assert.equal(latestUsableContextToken(records, "wx", nowMs).contextToken, "new-token");
});

test("latestUsableContextToken returns undefined when every cached token is expired", () => {
  const nowMs = Date.parse("2026-05-31T12:00:00.000Z");
  const records = {
    "wx:old": {
      key: "wx:old",
      accountId: "wx",
      peerId: "old-peer",
      contextToken: "old-token",
      updatedAt: new Date(nowMs - contextTokenMaxAgeMs - 1).toISOString(),
    },
  };

  assert.equal(latestUsableContextToken(records, "wx", nowMs), undefined);
});

test("latestContextToken returns the newest cached target even when it is expired", () => {
  const nowMs = Date.parse("2026-05-31T12:00:00.000Z");
  const records = {
    "wx:old": {
      key: "wx:old",
      accountId: "wx",
      peerId: "old-peer",
      contextToken: "old-token",
      updatedAt: new Date(nowMs - contextTokenMaxAgeMs - 1).toISOString(),
    },
    "wx:older": {
      key: "wx:older",
      accountId: "wx",
      peerId: "older-peer",
      contextToken: "older-token",
      updatedAt: new Date(nowMs - contextTokenMaxAgeMs - 60_000).toISOString(),
    },
  };

  assert.equal(latestContextToken(records, "wx").peerId, "old-peer");
});
