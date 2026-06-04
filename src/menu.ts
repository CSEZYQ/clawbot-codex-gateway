import type { ModelChoice, PermissionMode } from "./types.js";

export type MainMenuAction =
  | "login"
  | "status"
  | "model"
  | "reasoning"
  | "permission"
  | "exit";

export interface MainMenuContext {
  accountCount: number;
  expiredAccountCount: number;
  runningPid?: number;
  runtimeBuild?: string;
  model: string;
  modelSelection: ModelChoice["source"];
  reasoning: string;
  permission: PermissionMode;
}

const choices: Record<string, MainMenuAction> = {
  "1": "login",
  login: "login",
  scan: "login",
  "2": "status",
  status: "status",
  "3": "model",
  model: "model",
  "4": "reasoning",
  reasoning: "reasoning",
  think: "reasoning",
  effort: "reasoning",
  "5": "permission",
  permission: "permission",
  perms: "permission",
  "0": "exit",
  exit: "exit",
  quit: "exit",
  q: "exit",
};

export function formatMainMenu(context: MainMenuContext): string {
  const build = context.runtimeBuild ? `; ${context.runtimeBuild}` : "";
  const runtime = context.runningPid ? `${u("\u8fd0\u884c\u4e2d")} pid=${context.runningPid}${build} / running pid=${context.runningPid}${build}` : bi("\u5df2\u505c\u6b62", "stopped");
  const accounts =
    context.expiredAccountCount > 0
      ? `${context.accountCount} (${context.expiredAccountCount} ${bi("\u5df2\u8fc7\u671f", "expired")})`
      : String(context.accountCount);
  return [
    "",
    menuDivider(),
    "clawgw",
    menuDivider(),
    `${bi("\u8fd0\u884c\u72b6\u6001", "Runtime")}: ${runtime}`,
    `${bi("\u5fae\u4fe1\u8d26\u53f7", "Accounts")}: ${accounts}`,
    `${bi("\u6a21\u578b", "Model")}: ${context.model}`,
    `${bi("\u6a21\u578b\u9009\u62e9", "Model selection")}: ${context.modelSelection}`,
    `${bi("\u601d\u8003", "Reasoning")}: ${context.reasoning}`,
    `${bi("\u6743\u9650", "Permission")}: ${context.permission}`,
    menuDivider(),
    `1. ${bi("\u626b\u7801\u767b\u5f55\u6216\u5237\u65b0\u5fae\u4fe1", "Scan / refresh WeChat login")}`,
    `2. ${bi("\u67e5\u770b\u72b6\u6001", "Status")}`,
    `3. ${bi("\u6a21\u578b\u8bbe\u7f6e", "Model settings")}`,
    `4. ${bi("\u601d\u8003\u8bbe\u7f6e", "Reasoning settings")}`,
    `5. ${bi("\u6743\u9650\u8bbe\u7f6e", "Permission settings")}`,
    `0. ${bi("\u9000\u51fa", "Exit")}`,
    menuDivider(),
  ].join("\n");
}

export function normalizeMainMenuChoice(input: string): MainMenuAction | undefined {
  return choices[input.trim().toLowerCase()];
}

export function shouldAutoStartBackground(context: Pick<MainMenuContext, "accountCount" | "runningPid">): boolean {
  return context.accountCount > 0 && !context.runningPid;
}

export type BackgroundStartupAction = "launch" | "restart" | "none";

export function backgroundStartupAction(context: {
  accountCount: number;
  runningPid?: number;
  buildState?: "current" | "stale" | "unknown";
}): BackgroundStartupAction {
  if (context.accountCount <= 0) return "none";
  if (!context.runningPid) return "launch";
  if (context.buildState === "stale") return "restart";
  return "none";
}

export function formatModelChoice(choice: ModelChoice): string {
  return `${choice.model}${choice.reasoningEffort ? ` / ${choice.reasoningEffort}` : ""}`;
}

export function bi(chinese: string, english: string): string {
  return `${u(chinese)} / ${english}`;
}

export function menuDivider(): string {
  return "------------------------------------------------";
}

function u(value: string): string {
  return value;
}
