import assert from "node:assert/strict";
import test from "node:test";

import { buildCodexArgs } from "../dist/codex.js";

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

test("builds Codex exec args without placing approval flag under exec", () => {
  const args = buildCodexArgs(
    {
      accountId: "wx",
      text: "hello",
      session: { accountId: "wx", updatedAt: new Date().toISOString() },
      config,
    },
    { model: "gpt-5.5", reasoningEffort: "xhigh", source: "auto" },
    "out.txt",
  );

  assert.equal(args[0], "exec");
  assert.equal(args.includes("-a"), false);
  assert.equal(args.includes("--skip-git-repo-check"), true);
  assert.deepEqual(args.slice(-1), ["-"]);
});

test("builds Codex resume args without placing approval flag under exec resume", () => {
  const args = buildCodexArgs(
    {
      accountId: "wx",
      text: "hello",
      session: { accountId: "wx", sessionId: "session-1", updatedAt: new Date().toISOString() },
      config,
    },
    { model: "gpt-5.5", reasoningEffort: "xhigh", source: "auto" },
    "out.txt",
  );

  assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
  assert.equal(args.includes("-a"), false);
  assert.equal(args.includes("-C"), false);
  assert.equal(args.includes("-s"), false);
  assert.equal(args.includes("--skip-git-repo-check"), true);
  assert.deepEqual(args.slice(-2), ["session-1", "-"]);
});
