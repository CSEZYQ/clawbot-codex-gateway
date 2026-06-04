import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayStore } from "../dist/store.js";
import { WeixinAuthExpiredError, isWeixinAuthExpiredError } from "../dist/weixin.js";

test("detects WeChat/iLink auth expiration errors", () => {
  assert.equal(isWeixinAuthExpiredError(new WeixinAuthExpiredError("token expired")), true);
  assert.equal(isWeixinAuthExpiredError(new Error("iLink getupdates failed: HTTP 401 unauthorized")), true);
  assert.equal(isWeixinAuthExpiredError(new Error("iLink getupdates returned 0")), false);
});

test("re-login refreshes WeChat auth state without resetting Codex session", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-auth-expiry-"));
  process.env.CLAWGW_HOME = home;

  const store = new GatewayStore();
  await store.init();
  await store.upsertAccount({
    accountId: "wx-1",
    token: "old-token",
    label: "main",
  });
  await store.updateAccount({
    accountId: "wx-1",
    token: "old-token",
    label: "main",
    enabled: true,
    getUpdatesBuf: "stale-buf",
    authStatus: "ok",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await store.saveContextToken("wx-1", "peer-1", "stale-context");
  await store.saveSession({
    accountId: "wx-1",
    sessionId: "codex-session-1",
    updatedAt: new Date().toISOString(),
  });

  await store.markAccountExpired("wx-1", "token expired");
  await store.upsertAccount({
    accountId: "wx-1",
    token: "new-token",
    label: "main",
  });

  const [account] = await store.listAccounts();
  const session = await store.getSession("wx-1");
  const contextTokens = await store.loadContextTokens();

  assert.equal(account.token, "new-token");
  assert.equal(account.authStatus, "ok");
  assert.equal(account.getUpdatesBuf, undefined);
  assert.equal(account.expiredAt, undefined);
  assert.equal(account.reauthReason, undefined);
  assert.equal(session.sessionId, "codex-session-1");
  assert.deepEqual(contextTokens, {});
});
