import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as menu from "../dist/menu.js";

const { formatMainMenu, menuDivider, normalizeMainMenuChoice, shouldAutoStartBackground } = menu;

test("main menu exposes all user operations under clawgw", () => {
  const menu = formatMainMenu({
    accountCount: 1,
    expiredAccountCount: 0,
    runningPid: 1234,
    model: "gpt-5.5 / xhigh",
    modelSelection: "auto",
    reasoning: "xhigh",
    permission: "review",
  });

  assert.match(menu, /clawgw/i);
  assert.ok(menu.startsWith(`\n${menuDivider()}\nclawgw\n${menuDivider()}\n`));
  assert.match(menu, /\u8fd0\u884c\u72b6\u6001 \/ Runtime/);
  assert.match(menu, /\u601d\u8003 \/ Reasoning: xhigh/);
  assert.match(menu, /1\. \u626b\u7801\u767b\u5f55\u6216\u5237\u65b0\u5fae\u4fe1 \/ Scan \/ refresh WeChat login/);
  assert.match(menu, /2\. \u67e5\u770b\u72b6\u6001 \/ Status/);
  assert.match(menu, /3\. \u6a21\u578b\u8bbe\u7f6e \/ Model settings/);
  assert.match(menu, /4\. \u601d\u8003\u8bbe\u7f6e \/ Reasoning settings/);
  assert.match(menu, /5\. \u6743\u9650\u8bbe\u7f6e \/ Permission settings/);
  assert.match(menu, /0\. \u9000\u51fa \/ Exit/);
  assert.doesNotMatch(menu, /Codex MCP \u81ea\u542f\u52a8 \/ Codex MCP bootstrap/);
  assert.doesNotMatch(menu, /\u542f\u52a8\u540e\u53f0\u7f51\u5173 \/ Start background gateway/);
  assert.doesNotMatch(menu, /\u505c\u6b62\u540e\u53f0\u7f51\u5173 \/ Stop background gateway/);
  assert.doesNotMatch(menu, /\u524d\u53f0\u8c03\u8bd5\u8fd0\u884c \/ Foreground debug run/);
  assert.ok(menu.trimEnd().endsWith(menuDivider()));
});

test("main menu surfaces runtime build diagnostics", () => {
  const menu = formatMainMenu({
    accountCount: 1,
    expiredAccountCount: 0,
    runningPid: 1234,
    runtimeBuild: "build=unknown reason=invalid startedAt",
    model: "gpt-5.5 / xhigh",
    modelSelection: "auto",
    reasoning: "xhigh",
    permission: "review",
  });

  assert.match(menu, /running pid=1234/);
  assert.match(menu, /build=unknown reason=invalid startedAt/);
});

test("main menu accepts numeric choices and short aliases", () => {
  assert.equal(normalizeMainMenuChoice("1"), "login");
  assert.equal(normalizeMainMenuChoice("login"), "login");
  assert.equal(normalizeMainMenuChoice("2"), "status");
  assert.equal(normalizeMainMenuChoice("3"), "model");
  assert.equal(normalizeMainMenuChoice("4"), "reasoning");
  assert.equal(normalizeMainMenuChoice("5"), "permission");
  assert.equal(normalizeMainMenuChoice("6"), undefined);
  assert.equal(normalizeMainMenuChoice("mcp"), undefined);
  assert.equal(normalizeMainMenuChoice("bootstrap"), undefined);
  assert.equal(normalizeMainMenuChoice("q"), "exit");
  assert.equal(normalizeMainMenuChoice("start"), undefined);
  assert.equal(normalizeMainMenuChoice("stop"), undefined);
  assert.equal(normalizeMainMenuChoice("debug"), undefined);
  assert.equal(normalizeMainMenuChoice("unknown"), undefined);
});

test("background starts automatically when an account exists", () => {
  assert.equal(shouldAutoStartBackground({ accountCount: 1, runningPid: undefined }), true);
  assert.equal(shouldAutoStartBackground({ accountCount: 1, runningPid: 1234 }), false);
  assert.equal(shouldAutoStartBackground({ accountCount: 0, runningPid: undefined }), false);
});

test("background startup action restarts stale running gateway", () => {
  assert.equal(menu.backgroundStartupAction?.({ accountCount: 1, runningPid: undefined }), "launch");
  assert.equal(menu.backgroundStartupAction?.({ accountCount: 1, runningPid: 1234, buildState: "current" }), "none");
  assert.equal(menu.backgroundStartupAction?.({ accountCount: 1, runningPid: 1234, buildState: "stale" }), "restart");
  assert.equal(menu.backgroundStartupAction?.({ accountCount: 1, runningPid: 1234, buildState: "unknown" }), "none");
  assert.equal(menu.backgroundStartupAction?.({ accountCount: 0, runningPid: undefined }), "none");
});

test("non-interactive clawgw menu includes runtime build diagnostics", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-menu-cli-"));
  const codexHome = path.join(home, "codex-home");
  const workspacePath = path.join(codexHome, "clawbot-codex-gateway-project");
  const script = path.resolve("dist/index.js");
  await fs.writeFile(
    path.join(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        baseUrl: "https://ilinkai.weixin.qq.com",
        endpointPrefix: "ilink/bot",
        botAgent: "ClawBotCodexGateway/0.1.0",
        codex: {
          codexHome,
          workspaceName: "clawbot-codex-gateway-project",
          workspacePath,
          runner: "app-server",
          modelMode: "manual",
          model: "gpt-test",
          reasoningEffort: "xhigh",
          speedTier: "standard",
          permissionMode: "review",
          disableCodexMemories: true,
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(
    path.join(home, "accounts.json"),
    JSON.stringify([{ accountId: "acct-1", token: "token", label: "acct-1", enabled: true, authStatus: "ok" }], null, 2),
    "utf8",
  );
  await fs.writeFile(
    path.join(home, "runtime.json"),
    JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() + 60_000).toISOString(), script, cwd: process.cwd() }, null, 2),
    "utf8",
  );

  const result = spawnSync(process.execPath, [script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CLAWGW_HOME: home,
      CODEX_HOME: codexHome,
    },
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Runtime:/);
  assert.match(result.stdout, /running pid=/);
  assert.match(result.stdout, /build=current/);

  const codexConfig = await fs.readFile(path.join(codexHome, "config.toml"), "utf8");
  assert.match(codexConfig, /\[mcp_servers\.clawgw\]/);
  assert.match(codexConfig, /__mcp/);
});
