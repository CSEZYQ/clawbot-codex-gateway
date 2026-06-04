import os from "node:os";
import path from "node:path";

export const appName = "clawbot-codex-gateway";
export const workspaceName = "clawbot-codex-gateway-project";

export interface AppDataDirInput {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homeDir: string;
}

export function appDataDir(): string {
  return appDataDirForPlatform({
    platform: process.platform,
    env: process.env,
    homeDir: os.homedir(),
  });
}

export function appDataDirForPlatform(input: AppDataDirInput): string {
  if (input.env.CLAWGW_HOME?.trim()) return path.resolve(input.env.CLAWGW_HOME.trim());
  if (input.platform === "win32") {
    return path.join(input.env.APPDATA ?? path.join(input.homeDir, "AppData", "Roaming"), appName);
  }
  if (input.platform === "darwin") {
    return path.join(input.homeDir, "Library", "Application Support", appName);
  }
  return path.join(input.env.XDG_CONFIG_HOME ?? path.join(input.homeDir, ".config"), appName);
}

export function defaultCodexHome(): string {
  return path.resolve(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"));
}

export function defaultWorkspacePath(codexHome = defaultCodexHome()): string {
  return path.join(codexHome, workspaceName);
}

export function statePaths(base = appDataDir()) {
  return {
    base,
    config: path.join(base, "config.json"),
    accounts: path.join(base, "accounts.json"),
    sessions: path.join(base, "sessions.json"),
    contextTokens: path.join(base, "context-tokens.json"),
    deliveryState: path.join(base, "delivery-state.json"),
    runtime: path.join(base, "runtime.json"),
    runtimeLock: path.join(base, "runtime.lock.json"),
    logsDir: path.join(base, "logs"),
    gatewayLog: path.join(base, "logs", "gateway.jsonl"),
  };
}
