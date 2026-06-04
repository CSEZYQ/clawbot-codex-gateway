import assert from "node:assert/strict";
import test from "node:test";

import { handleCommand } from "../dist/commands.js";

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

test("wechat slash-prefixed messages are never intercepted", async () => {
  const messages = [
    "/help",
    "/status",
    "/model set gpt-5.5",
    "/reasoning xhigh",
    "/permission review",
    "/reset",
    "/stop",
    "/usr/bin \u8fd9\u4e2a\u8def\u5f84\u662f\u4ec0\u4e48",
    "/\u72b6\u6001",
  ];

  for (const text of messages) {
    assert.equal(
      await handleCommand({
        text,
        accountLabel: "main",
        config,
        session: { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() },
      }),
      undefined,
      `${text} should pass through to Codex`,
    );
  }
});
