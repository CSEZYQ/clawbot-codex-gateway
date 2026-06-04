import { spawn, type StdioOptions } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { statePaths } from "./paths.js";

export interface RuntimeState {
  pid: number;
  startedAt: string;
  script: string;
  cwd: string;
}

export interface RuntimeLock {
  release(): Promise<void>;
}

export interface RuntimeLockOptions {
  pid?: number;
  lockPath?: string;
  isProcessAlive?: (pid: number) => boolean;
}

export type RuntimeBuildState =
  | { state: "current" }
  | { state: "stale"; action: "restart gateway" }
  | { state: "unknown"; reason: string };

const recentRuntimeLockMs = 10_000;

export function defaultGatewayScriptPath(scriptPath = process.argv[1] ?? ""): string {
  const candidate = scriptPath.trim();
  if (candidate && candidate !== "-" && candidate !== "[eval]") return path.resolve(candidate);
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
}

export function backgroundStartArgs(scriptPath = process.argv[1] ?? ""): string[] {
  return [defaultGatewayScriptPath(scriptPath), "__run"];
}

export interface BackgroundSpawnOptions {
  cwd: string;
  detached: boolean;
  stdio: StdioOptions;
  windowsHide: boolean;
}

export interface BackgroundLaunchSpec {
  command: string;
  args: string[];
  options: BackgroundSpawnOptions;
  waitForRuntimeState: boolean;
}

export function backgroundSpawnOptions(cwd = process.cwd()): BackgroundSpawnOptions {
  return {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  };
}

export function runtimeCwd(scriptPath = process.argv[1] ?? "", fallback = process.cwd()): string {
  const resolved = path.resolve(scriptPath);
  const scriptDir = path.dirname(resolved);
  if (path.basename(scriptDir).toLowerCase() === "dist") return path.dirname(scriptDir);
  return fallback;
}

export function backgroundLaunchSpec(input: {
  platform?: NodeJS.Platform;
  launcherPath?: string;
  scriptPath?: string;
  cwd?: string;
} = {}): BackgroundLaunchSpec {
  const script = defaultGatewayScriptPath(input.scriptPath ?? process.argv[1] ?? "");
  const cwd = input.cwd ?? runtimeCwd(script);
  if ((input.platform ?? process.platform) === "win32") {
    return {
      command: "wscript.exe",
      args: [input.launcherPath ?? hiddenLauncherPath(), process.execPath, script, cwd],
      options: {
        cwd,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
      waitForRuntimeState: true,
    };
  }
  return {
    command: process.execPath,
    args: backgroundStartArgs(script),
    options: backgroundSpawnOptions(cwd),
    waitForRuntimeState: false,
  };
}

export async function launchBackgroundGateway(): Promise<string> {
  const running = await readRunningGateway();
  if (running) return `Gateway already running in background (pid ${running.pid}).`;

  const script = defaultGatewayScriptPath();
  if (process.platform === "win32") await ensureWindowsHiddenLauncher();
  const spec = backgroundLaunchSpec({ scriptPath: script });
  const child = spawn(spec.command, spec.args, spec.options);
  child.unref();

  if (spec.waitForRuntimeState) {
    const state = await waitForRuntimeState();
    return state
      ? `Gateway started in background (pid ${state.pid}). This window can be closed.`
      : "Gateway start requested in hidden background. This window can be closed.";
  }

  const state: RuntimeState = {
    pid: child.pid ?? 0,
    startedAt: new Date().toISOString(),
    script,
    cwd: spec.options.cwd,
  };
  await writeRuntimeState(state);
  return `Gateway started in background (pid ${state.pid}). This window can be closed.`;
}

export interface RestartBackgroundGatewayDeps {
  reason?: string;
  readRunningGateway?: () => Promise<RuntimeState | undefined>;
  killProcess?: (pid: number) => void;
  isProcessAlive?: (pid: number) => boolean;
  clearRuntimeState?: () => Promise<void>;
  launchBackgroundGateway?: () => Promise<string>;
}

export async function restartBackgroundGateway(deps: RestartBackgroundGatewayDeps = {}): Promise<string> {
  const readRunning = deps.readRunningGateway ?? readRunningGateway;
  const clearRuntime = deps.clearRuntimeState ?? clearRuntimeState;
  const launch = deps.launchBackgroundGateway ?? launchBackgroundGateway;
  const kill = deps.killProcess ?? ((pid: number) => process.kill(pid));
  const isAlive = deps.isProcessAlive ?? isProcessAlive;
  const running = await readRunning();
  if (!running) return launch();

  try {
    kill(running.pid);
  } catch {
    // Runtime state may be stale between read and kill; clear it before relaunch.
  }
  await waitForProcessExit(running.pid, isAlive);
  await clearRuntime();
  const started = await launch();
  const reason = deps.reason?.trim() || "account change";
  return `Gateway reloaded after ${reason}. Stopped pid ${running.pid}. ${started}`;
}

export async function isRuntimeBuildStale(runtime: Pick<RuntimeState, "startedAt" | "script">): Promise<boolean> {
  return (await runtimeBuildState(runtime)).state === "stale";
}

export async function runtimeBuildState(runtime: Pick<RuntimeState, "startedAt" | "script">): Promise<RuntimeBuildState> {
  const startedAt = Date.parse(runtime.startedAt);
  if (!Number.isFinite(startedAt)) return { state: "unknown", reason: "invalid startedAt" };
  try {
    const stat = await fs.stat(runtime.script);
    if (stat.mtimeMs > startedAt + 1000) return { state: "stale", action: "restart gateway" };
    return { state: "current" };
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { state: "unknown", reason };
  }
}

export async function writeRuntimeState(state: RuntimeState): Promise<void> {
  const paths = statePaths();
  await fs.mkdir(paths.base, { recursive: true });
  await fs.writeFile(paths.runtime, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function acquireRuntimeLock(options: RuntimeLockOptions = {}): Promise<RuntimeLock> {
  const pid = options.pid ?? process.pid;
  const lockPath = options.lockPath ?? statePaths().runtimeLock;
  const isAlive = options.isProcessAlive ?? isProcessAlive;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(`${JSON.stringify({ pid, lockedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
      await handle.close();
      return runtimeLockHandle(lockPath, pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readRuntimeLock(lockPath);
      if (existing.pid && existing.pid !== pid && isAlive(existing.pid)) {
        const runtime = await readRuntimeState();
        const lockedAtMs = existing.lockedAt ? Date.parse(existing.lockedAt) : NaN;
        const recentLock = Number.isFinite(lockedAtMs) && Date.now() - lockedAtMs < recentRuntimeLockMs;
        if (runtime?.pid === existing.pid || recentLock) {
          throw new Error(`Gateway already running in background (pid ${existing.pid}).`);
        }
      }
      await fs.rm(lockPath, { force: true });
    }
  }

  throw new Error("Could not acquire gateway runtime lock.");
}

export function hiddenLauncherPath(): string {
  return path.join(statePaths().base, "run-hidden.vbs");
}

export function windowsHiddenLauncherContent(): string {
  return [
    "Set shell = CreateObject(\"WScript.Shell\")",
    "nodePath = WScript.Arguments(0)",
    "scriptPath = WScript.Arguments(1)",
    "workDir = WScript.Arguments(2)",
    "mode = \"__run\"",
    "If WScript.Arguments.Count >= 4 Then mode = WScript.Arguments(3)",
    "shell.CurrentDirectory = workDir",
    "cmd = Chr(34) & nodePath & Chr(34) & \" \" & Chr(34) & scriptPath & Chr(34) & \" \" & mode",
    "shell.Run cmd, 0, False",
    "",
  ].join("\r\n");
}

export async function ensureWindowsHiddenLauncher(): Promise<string> {
  const launcher = hiddenLauncherPath();
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, windowsHiddenLauncherContent(), "utf8");
  return launcher;
}

export async function readRuntimeState(): Promise<RuntimeState | undefined> {
  try {
    return JSON.parse(await fs.readFile(statePaths().runtime, "utf8")) as RuntimeState;
  } catch {
    return undefined;
  }
}

async function waitForRuntimeState(timeoutMs = 5000): Promise<RuntimeState | undefined> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const running = await readRunningGateway();
    if (running) return running;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

export async function readRunningGateway(): Promise<RuntimeState | undefined> {
  const state = await readRuntimeState();
  if (!state?.pid || !isProcessAlive(state.pid)) return undefined;
  return state;
}

export async function clearRuntimeState(expectedPid?: number): Promise<void> {
  if (expectedPid !== undefined) {
    const current = await readRuntimeState();
    if (current?.pid !== expectedPid) return;
  }
  await fs.rm(statePaths().runtime, { force: true });
}

async function waitForProcessExit(pid: number, alive: (pid: number) => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!alive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runtimeLockHandle(lockPath: string, pid: number): RuntimeLock {
  let released = false;
  return {
    async release(): Promise<void> {
      if (released) return;
      released = true;
      const currentPid = await readRuntimeLockPid(lockPath);
      if (currentPid === pid) await fs.rm(lockPath, { force: true });
    },
  };
}

async function readRuntimeLockPid(lockPath: string): Promise<number | undefined> {
  return (await readRuntimeLock(lockPath)).pid;
}

async function readRuntimeLock(lockPath: string): Promise<{ pid?: number; lockedAt?: string }> {
  try {
    const value = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid?: unknown };
    return {
      pid: typeof value.pid === "number" && Number.isFinite(value.pid) ? value.pid : undefined,
      lockedAt: typeof (value as { lockedAt?: unknown }).lockedAt === "string" ? (value as { lockedAt: string }).lockedAt : undefined,
    };
  } catch {
    return {};
  }
}
