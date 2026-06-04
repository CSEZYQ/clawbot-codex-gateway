#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createInterface, type Interface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { promisify } from "node:util";
import { launchBackgroundGateway, readRunningGateway, restartBackgroundGateway, runtimeBuildState } from "./background.js";
import { formatAppServerStopPolicyLine } from "./app-server-stop.js";
import { runAppServerAutomationSmoke } from "./app-server-automation-smoke.js";
import { runAutomationBridgeSmoke } from "./automation-smoke.js";
import { formatAutomationStatusLines, loadAutomationStatus, type AutomationStatusSummary } from "./automation-status.js";
import { formatAutomationFailureLines, loadRecentAutomationFailures } from "./automation-failures.js";
import { formatCodexThreadIssueLines, loadRecentCodexThreadIssues } from "./codex-thread-issues.js";
import { codexExecSpec } from "./codex-command.js";
import { formatDoctorModelLines, formatModelShowLines } from "./display.js";
import { backgroundStartupAction, bi, formatMainMenu, formatModelChoice, menuDivider, normalizeMainMenuChoice } from "./menu.js";
import { formatMcpBootstrapStatus, getMcpBootstrapStatus, setMcpBootstrap } from "./mcp-config.js";
import { runMcpServer } from "./mcp.js";
import { detectBestModel, listTopModels } from "./models.js";
import { appDataDir } from "./paths.js";
import { renderLoginQr } from "./qr.js";
import { formatAppServerStreamingDeliveryLine, GatewayRuntime } from "./runtime.js";
import { GatewayStore } from "./store.js";
import { formatAutomationToolPathLine, formatThreadMcpStatusLine, gatewayThreadMcpCommand, runThreadMcpServer } from "./thread-mcp.js";
import { parseThreadMcpStabilitySmokeArgs, runThreadMcpStabilitySmoke } from "./thread-mcp-stability-smoke.js";
import type { PermissionMode, ReasoningEffort } from "./types.js";
import { WeixinClient } from "./weixin.js";

const execFileAsync = promisify(execFile);

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const store = new GatewayStore();

  if (command === "__run") {
    await new GatewayRuntime().start();
    return;
  }
  if (command === "__mcp") {
    await runMcpServer();
    return;
  }
  if (command === gatewayThreadMcpCommand) {
    await runThreadMcpServer();
    return;
  }
  if (command === "__doctor") {
    await doctor(store);
    return;
  }
  if (command === "__automation-smoke") {
    const result = await runAutomationBridgeSmoke({ store, staleContextToken: args.includes("--stale-context") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "__app-server-automation-smoke") {
    const result = await runAppServerAutomationSmoke({ store, env: process.env, verifyResumeThreadMcp: args.includes("--resume-check") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "__thread-mcp-stability-smoke") {
    const result = await runThreadMcpStabilitySmoke({
      store,
      env: process.env,
      ...parseThreadMcpStabilitySmokeArgs(args),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }
  if (command) {
    console.log(bi("\u73b0\u5728\u53ea\u9700\u8981\u4e00\u4e2a\u7528\u6237\u547d\u4ee4\uff1a\u8fd0\u884c `clawgw` \u540e\u4ece\u83dc\u5355\u9009\u62e9\u3002", "clawgw now uses one user command. Run `clawgw` and choose from the menu."));
    if (!process.stdin.isTTY) return;
  }

  await runMenu(store, args);
}

async function runMenu(store: GatewayStore, _args: string[]): Promise<void> {
  await store.init();
  await ensureMandatoryMcpBootstrap();
  if (!process.stdin.isTTY) {
    console.log(await mainMenuText(store));
    return;
  }

  const rl = createInterface({ input, output });
  try {
    await autoStartBackgroundIfReady(store);
    while (true) {
      console.log(await mainMenuText(store));
      const action = normalizeMainMenuChoice(await rl.question(`${bi("\u8bf7\u9009\u62e9", "Choose")}: `));
      if (!action) {
        console.log(bi("\u672a\u77e5\u9009\u9879\u3002", "Unknown choice."));
        await pause(rl);
        continue;
      }
      if (action === "exit") return;
      if (action === "login") {
        await login(store, []);
        console.log(await restartBackgroundGateway());
        return;
      }
      if (action === "status") {
        await status(store);
        await pause(rl);
        continue;
      }
      if (action === "model") {
        await modelMenu(store, rl);
        await pause(rl);
        continue;
      }
      if (action === "reasoning") {
        await reasoningMenu(store, rl);
        await pause(rl);
        continue;
      }
      if (action === "permission") {
        await permissionMenu(store, rl);
        await pause(rl);
        continue;
      }
    }
  } finally {
    rl.close();
  }
}

async function autoStartBackgroundIfReady(store: GatewayStore): Promise<void> {
  const accounts = await store.listAccounts();
  const activeAccounts = accounts.filter((account) => account.enabled && account.authStatus !== "expired");
  const runtime = await readRunningGateway();
  const action = backgroundStartupAction({
    accountCount: activeAccounts.length,
    runningPid: runtime?.pid,
    buildState: runtime ? (await runtimeBuildState(runtime)).state : undefined,
  });
  if (action === "launch") {
    console.log(await launchBackgroundGateway());
  }
  if (action === "restart") {
    console.log(await restartBackgroundGateway({ reason: "script change" }));
  }
}

async function ensureMandatoryMcpBootstrap(): Promise<void> {
  await setMcpBootstrap(true);
}

async function mainMenuText(store: GatewayStore): Promise<string> {
  const config = await store.loadConfig();
  const accounts = await store.listAccounts();
  const runtime = await readRunningGateway();
  const runtimeBuild = runtime ? formatMenuRuntimeBuildState(await runtimeBuildState(runtime)) : undefined;
  const model = await detectBestModel(config);
  return formatMainMenu({
    accountCount: accounts.length,
    expiredAccountCount: accounts.filter((account) => account.authStatus === "expired").length,
    runningPid: runtime?.pid,
    runtimeBuild,
    model: formatModelChoice(model),
    modelSelection: model.source,
    reasoning: model.reasoningEffort ?? config.codex.reasoningEffort ?? "auto",
    permission: config.codex.permissionMode,
  });
}

async function doctor(store: GatewayStore): Promise<void> {
  await store.init();
  const config = await store.loadConfig();
  const accounts = await store.listAccounts();
  const expiredAccounts = accounts.filter((account) => account.authStatus === "expired").length;
  const runtime = await readRunningGateway();
  const automationStatus = await loadAutomationStatus({
    config,
    accounts,
    sessions: await store.loadSessions(),
    deliveryState: await store.loadDeliveryState(),
    contextTokens: await store.loadContextTokens(),
  });
  const automationFailures = await loadRecentAutomationFailures(store.paths.gatewayLog);
  const codexThreadIssues = await loadRecentCodexThreadIssues(store.paths.gatewayLog);
  const codexVersion = await commandVersion(["--version"]);
  const nodeVersion = process.version;
  let modelLines: string[];
  try {
    const best = await detectBestModel(config);
    modelLines = formatDoctorModelLines(best);
  } catch (error) {
    modelLines = [`Default model: failed: ${(error as Error).message}`];
  }
  console.log(
    [
      `Node: ${nodeVersion}`,
      `Codex: ${codexVersion}`,
      `${bi("\u72b6\u6001\u76ee\u5f55", "State")}: ${appDataDir()}`,
      `${bi("\u5de5\u4f5c\u533a", "Workspace")}: ${config.codex.workspacePath}`,
      `${bi("\u5fae\u4fe1\u8d26\u53f7", "Accounts")}: ${accounts.length}${expiredAccounts ? ` (${expiredAccounts} ${bi("\u5df2\u8fc7\u671f", "expired")})` : ""}`,
      `Runtime: ${runtime ? `running pid=${runtime.pid} script=${runtime.script}` : "stopped"}`,
      ...(runtime ? [await runtimeBuildLine(runtime)] : []),
      `Codex runner: ${config.codex.runner}`,
      ...(config.codex.runner === "app-server" ? [formatAppServerStopPolicyLine()] : []),
      ...(config.codex.runner === "app-server" ? [formatAppServerStreamingDeliveryLine()] : []),
      ...modelLines,
      `${bi("\u6743\u9650", "Permission")}: ${config.codex.permissionMode}`,
      `Codex MCP bootstrap: ${formatMcpBootstrapStatus(await getMcpBootstrapStatus(config.codex.codexHome))}`,
      formatThreadMcpStatusLine(),
      formatAutomationToolPathLine(),
      ...formatAutomationStatusLines(automationStatus),
      ...formatAutomationFailureLines(automationFailures, {
        currentAutomationIds: currentAutomationIssueIds(automationStatus),
      }),
      ...formatCodexThreadIssueLines(codexThreadIssues),
      `${bi("Codex \u8bb0\u5fc6\u5728\u7f51\u5173\u8fd0\u884c\u4e2d\u5df2\u7981\u7528", "Codex memories disabled for gateway runs")}: ${config.codex.disableCodexMemories}`,
    ].join("\n"),
  );
}

async function runtimeBuildLine(runtime: { startedAt: string; script: string }): Promise<string> {
  return `Runtime build: ${formatRuntimeBuildState(await runtimeBuildState(runtime))}`;
}

function formatRuntimeBuildState(state: Awaited<ReturnType<typeof runtimeBuildState>>): string {
  if (state.state === "stale") return `stale; action=${state.action}`;
  if (state.state === "unknown") return `unknown; reason=${state.reason}`;
  return "current";
}

function formatMenuRuntimeBuildState(state: Awaited<ReturnType<typeof runtimeBuildState>>): string {
  if (state.state === "stale") return `build=stale; action=${state.action}`;
  if (state.state === "unknown") return `build=unknown; reason=${state.reason}`;
  return "build=current";
}

async function login(store: GatewayStore, args: string[]): Promise<void> {
  await store.init();
  const config = await store.loadConfig();
  const label = option(args, "--label") ?? option(args, "-l");
  const manualId = option(args, "--id");
  const manualToken = option(args, "--token");
  if (manualId && manualToken) {
    const account = await store.upsertAccount({
      accountId: manualId,
      token: manualToken,
      label,
      baseUrl: option(args, "--base-url"),
    });
    console.log(`${bi("\u8d26\u53f7\u5df2\u4fdd\u5b58", "Account saved")}: ${account.label} (${account.accountId})`);
    return;
  }

  const client = new WeixinClient(config);
  console.log(bi("\u6b63\u5728\u8bf7\u6c42 ClawBot/iLink \u767b\u5f55\u4e8c\u7ef4\u7801\u2026", "Requesting ClawBot/iLink QR code..."));
  const qr = await client.getQRCode();
  const qrCode = qr.qrcode;
  const qrUrl = qr.qrcode_img_content;
  const displayValue = qrUrl || qrCode;
  if (!qrCode || !displayValue) {
    throw new Error("QR response did not include both a qrcode id and displayable QR content.");
  }
  const terminalQr = renderLoginQr(displayValue);
  console.log(`${bi("\u8bf7\u7528\u5fae\u4fe1\u626b\u63cf\u8fd9\u4e2a\u4e8c\u7ef4\u7801", "Scan this QR code with WeChat")}:`);
  console.log(terminalQr);
  console.log(bi("\u7b49\u5f85\u626b\u7801\u786e\u8ba4\u2026", "Waiting for scan confirmation..."));
  const result = await client.pollLogin(qrCode);
  const account = await store.upsertAccount({
    accountId: result.accountId,
    token: result.token,
    label,
    baseUrl: result.baseUrl,
  });
  console.log(`${bi("\u767b\u5f55\u5b8c\u6210", "Login complete")}: ${account.label} (${account.accountId})`);
}

async function status(store: GatewayStore): Promise<void> {
  await store.init();
  const config = await store.loadConfig();
  const accounts = await store.listAccounts();
  const sessions = await store.loadSessions();
  const runtime = await readRunningGateway();
  const automationStatus = await loadAutomationStatus({
    config,
    accounts,
    sessions,
    deliveryState: await store.loadDeliveryState(),
    contextTokens: await store.loadContextTokens(),
  });
  console.log(`${bi("\u72b6\u6001\u76ee\u5f55", "State")}: ${appDataDir()}`);
  console.log(`${bi("\u5de5\u4f5c\u533a", "Workspace")}: ${config.codex.workspacePath}`);
  console.log(`${bi("\u8fd0\u884c\u72b6\u6001", "Runtime")}: ${runtime ? `${bi("\u8fd0\u884c\u4e2d", "running")} pid=${runtime.pid}` : bi("\u5df2\u505c\u6b62", "stopped")}`);
  console.log(`${bi("\u6743\u9650", "Permission")}: ${config.codex.permissionMode}`);
  console.log(`Codex runner: ${config.codex.runner}`);
  if (config.codex.runner === "app-server") console.log(formatAppServerStopPolicyLine());
  console.log(`Codex MCP bootstrap: ${formatMcpBootstrapStatus(await getMcpBootstrapStatus(config.codex.codexHome))}`);
  console.log(formatThreadMcpStatusLine());
  console.log(formatAutomationToolPathLine());
  console.log(formatAutomationStatusLines(automationStatus).join("\n"));
  const automationFailures = await loadRecentAutomationFailures(store.paths.gatewayLog);
  const failureLines = formatAutomationFailureLines(automationFailures, {
    currentAutomationIds: currentAutomationIssueIds(automationStatus),
  });
  if (failureLines.length > 0) console.log(failureLines.join("\n"));
  const codexThreadIssueLines = formatCodexThreadIssueLines(await loadRecentCodexThreadIssues(store.paths.gatewayLog));
  if (codexThreadIssueLines.length > 0) console.log(codexThreadIssueLines.join("\n"));
  for (const account of accounts) {
    const session = sessions[account.accountId];
    const marker = account.authStatus === "expired" ? "!" : account.enabled ? "+" : "-";
    const auth = account.authStatus === "expired" ? ` auth=${bi("\u5df2\u8fc7\u671f", "expired")} reason=${account.reauthReason ?? "-"}` : ` auth=${bi("\u6b63\u5e38", "ok")}`;
    console.log(`${marker} ${account.label} ${account.accountId} session=${session?.sessionId ?? "-"}${auth}`);
  }
}

function currentAutomationIssueIds(summary: AutomationStatusSummary): Set<string> {
  const ids = new Set<string>();
  for (const account of summary.accounts) {
    for (const automation of account.automations ?? []) ids.add(automation.id);
    for (const pending of account.pendingDeliveryItems ?? []) ids.add(pending.automationId);
  }
  for (const automation of summary.unboundAutomations ?? []) ids.add(automation.id);
  for (const issue of summary.storageIssues ?? []) ids.add(issue.id);
  return ids;
}

async function modelMenu(store: GatewayStore, rl: Interface): Promise<void> {
  const config = await store.loadConfig();
  const best = await detectBestModel(config);
  printMenuTitle(bi("\u6a21\u578b\u8bbe\u7f6e", "Model settings"));
  console.log(formatModelShowLines(best).join("\n"));
  console.log(menuDivider());
  console.log(`1. ${bi("\u81ea\u52a8\u9009\u62e9\u6700\u9ad8\u53ef\u7528\u6a21\u578b", "Auto select highest available model")}`);
  console.log(`2. ${bi("\u5217\u51fa\u53ef\u7528\u6a21\u578b", "List available models")}`);
  console.log(`3. ${bi("\u624b\u52a8\u8bbe\u7f6e", "Set manually")}`);
  console.log(`0. ${bi("\u8fd4\u56de", "Back")}`);
  const choice = (await rl.question(`${bi("\u8bf7\u9009\u62e9", "Choose")}: `)).trim();
  if (choice === "0" || !choice) return;
  if (choice === "1") {
    config.codex.modelMode = "auto";
    config.codex.model = undefined;
    await store.saveConfig(config);
    console.log(bi("\u6a21\u578b\u9009\u62e9\u5df2\u8bbe\u4e3a\u81ea\u52a8\u3002", "Model selection set to auto."));
    return;
  }
  if (choice === "2") {
    const top = await listTopModels(12);
    top.forEach((item, index) => console.log(`${index + 1}. ${item.model} ${item.reasoningEffort ?? ""}`.trim()));
    return;
  }
  if (choice === "3") {
    const model = (await rl.question(`${bi("\u6a21\u578b\u540d", "Model slug")}: `)).trim();
    if (!model) return;
    config.codex.modelMode = "manual";
    config.codex.model = model;
    await store.saveConfig(config);
    console.log(`${bi("\u9ed8\u8ba4\u6a21\u578b\u5df2\u8bbe\u7f6e\u4e3a", "Default model set to")} ${model}.`);
  }
}

async function reasoningMenu(store: GatewayStore, rl: Interface): Promise<void> {
  const config = await store.loadConfig();
  printMenuTitle(bi("\u601d\u8003\u8bbe\u7f6e", "Reasoning settings"));
  console.log(`${bi("\u5f53\u524d\u601d\u8003", "Current reasoning")}: ${config.codex.reasoningEffort ?? "auto"}`);
  console.log(menuDivider());
  console.log(`1. ${bi("\u81ea\u52a8\u9009\u62e9\u6700\u9ad8\u53ef\u7528\u601d\u8003\u6863", "Auto select highest available reasoning")}`);
  console.log("2. minimal");
  console.log("3. low");
  console.log("4. medium");
  console.log("5. high");
  console.log("6. xhigh");
  console.log(`0. ${bi("\u8fd4\u56de", "Back")}`);
  const selected = normalizeReasoningChoice(await rl.question(`${bi("\u8bf7\u9009\u62e9", "Choose")}: `));
  if (selected === undefined) return;
  config.codex.reasoningEffort = selected ?? undefined;
  await store.saveConfig(config);
  console.log(`${bi("\u9ed8\u8ba4\u601d\u8003\u6863\u4f4d\u5df2\u8bbe\u7f6e\u4e3a", "Default reasoning set to")} ${selected ?? "auto"}.`);
}

async function permissionMenu(store: GatewayStore, rl: Interface): Promise<void> {
  const config = await store.loadConfig();
  printMenuTitle(bi("\u6743\u9650\u8bbe\u7f6e", "Permission settings"));
  console.log(`${bi("\u5f53\u524d\u6743\u9650", "Current permission")}: ${config.codex.permissionMode}`);
  console.log(menuDivider());
  console.log("1. review");
  console.log("2. readonly");
  console.log("3. workspace");
  console.log("4. danger");
  console.log(`0. ${bi("\u8fd4\u56de", "Back")}`);
  const selected = normalizePermissionChoice(await rl.question(`${bi("\u8bf7\u9009\u62e9", "Choose")}: `));
  if (!selected) return;
  config.codex.permissionMode = selected;
  await store.saveConfig(config);
  console.log(`${bi("\u6743\u9650\u5df2\u8bbe\u7f6e\u4e3a", "Permission set to")} ${selected}.`);
}

async function commandVersion(args: string[]): Promise<string> {
  try {
    const spec = codexExecSpec(args);
    const { stdout, stderr } = await execFileAsync(spec.command, spec.args, {
      encoding: "utf8",
    });
    return (stdout || stderr).trim();
  } catch (error) {
    return `missing (${(error as Error).message})`;
  }
}

async function pause(rl: Interface): Promise<void> {
  await rl.question(`${bi("\u6309\u56de\u8f66\u7ee7\u7eed", "Press Enter to continue")}...`);
}

function printMenuTitle(title: string): void {
  console.log("");
  console.log(menuDivider());
  console.log(title);
  console.log(menuDivider());
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

function normalizePermissionChoice(value: string): PermissionMode | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "review") return "review";
  if (normalized === "2" || normalized === "readonly") return "readonly";
  if (normalized === "3" || normalized === "workspace") return "workspace";
  if (normalized === "4" || normalized === "danger") return "danger";
  return undefined;
}

function normalizeReasoningChoice(value: string): ReasoningEffort | null | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "0" || !normalized) return undefined;
  if (normalized === "1" || normalized === "auto") return null;
  if (normalized === "2" || normalized === "minimal") return "minimal";
  if (normalized === "3" || normalized === "low") return "low";
  if (normalized === "4" || normalized === "medium") return "medium";
  if (normalized === "5" || normalized === "high") return "high";
  if (normalized === "6" || normalized === "xhigh") return "xhigh";
  return undefined;
}

function printHelp(): void {
  console.log(`clawbot-codex-gateway

Usage:
  clawgw

${bi("\u8fd0\u884c clawgw \u540e\u4ece\u83dc\u5355\u9009\u62e9\u3002\u6240\u6709\u5e38\u7528\u64cd\u4f5c\u90fd\u5728\u8fd9\u4e00\u4e2a\u547d\u4ee4\u91cc\u3002", "Run clawgw and choose from the menu. All normal operations are inside that single command.")}
`);
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
