import {
  clearRuntimeState,
  readRunningGateway,
  type RuntimeState,
} from "./background.js";
import {
  runAppServerAutomationSmoke,
  type AppServerAutomationSmokeInput,
  type AppServerAutomationSmokeResult,
} from "./app-server-automation-smoke.js";
import { ensureGatewaySidecar, gatewayStatusText } from "./mcp.js";
import { GatewayStore } from "./store.js";

const defaultCycles = 2;
const maxCycles = 10;
const defaultStopTimeoutMs = 3000;
const defaultStopPollMs = 100;

export interface ThreadMcpStabilitySmokeInput {
  store?: GatewayStore;
  cycles?: number;
  env?: Record<string, string | undefined>;
  readRunningGateway?: () => Promise<RuntimeState | undefined>;
  stopRuntime?: (runtime: RuntimeState) => Promise<string>;
  runSmoke?: (input: AppServerAutomationSmokeInput) => Promise<AppServerAutomationSmokeResult>;
  startGateway?: () => Promise<string>;
  statusText?: () => Promise<string>;
}

export interface ThreadMcpStabilitySmokeCycleResult {
  cycle: number;
  stoppedRuntimePid?: number;
  stopMessage: string;
  smoke?: AppServerAutomationSmokeResult;
  startMessage?: string;
  statusText?: string;
  error?: string;
  startError?: string;
  statusError?: string;
}

export interface ThreadMcpStabilitySmokeResult {
  ok: boolean;
  message: string;
  cycles: number;
  results: ThreadMcpStabilitySmokeCycleResult[];
}

export interface StopRuntimeForStabilitySmokeDeps {
  killProcess?: (pid: number) => void;
  isProcessAlive?: (pid: number) => boolean;
  clearRuntimeState?: (expectedPid?: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

export function parseThreadMcpStabilitySmokeArgs(args: string[]): { cycles: number } {
  return { cycles: normalizeCycles(optionNumber(args, "--cycles")) };
}

export async function runThreadMcpStabilitySmoke(
  input: ThreadMcpStabilitySmokeInput = {},
): Promise<ThreadMcpStabilitySmokeResult> {
  const cycles = normalizeCycles(input.cycles);
  const store = input.store ?? new GatewayStore();
  const readRunning = input.readRunningGateway ?? readRunningGateway;
  const stopRuntime = input.stopRuntime ?? ((runtime: RuntimeState) => stopRuntimeForStabilitySmoke(runtime));
  const runSmoke = input.runSmoke ?? runAppServerAutomationSmoke;
  const startGateway = input.startGateway ?? (() => ensureGatewaySidecar(store));
  const statusText = input.statusText ?? (() => gatewayStatusText(store));
  const results: ThreadMcpStabilitySmokeCycleResult[] = [];
  let ok = true;

  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const result: ThreadMcpStabilitySmokeCycleResult = {
      cycle,
      stopMessage: "Gateway already stopped.",
    };
    let cycleFailed = false;
    try {
      const running = await readRunning();
      if (running) {
        result.stoppedRuntimePid = running.pid;
        result.stopMessage = await stopRuntime(running);
      }

      const smoke = await runSmoke({
        store,
        env: input.env,
        verifyResumeThreadMcp: true,
        readRunningGateway: readRunning,
      });
      result.smoke = smoke;
      if (!smoke.ok) {
        ok = false;
        cycleFailed = true;
      }
    } catch (error) {
      ok = false;
      cycleFailed = true;
      result.error = errorMessage(error);
    } finally {
      try {
        result.startMessage = await startGateway();
      } catch (error) {
        ok = false;
        cycleFailed = true;
        result.startError = errorMessage(error);
      }
      try {
        result.statusText = await statusText();
      } catch (error) {
        ok = false;
        cycleFailed = true;
        result.statusError = errorMessage(error);
      }
    }
    results.push(result);
    if (cycleFailed) break;
  }

  return {
    ok,
    message: resultMessage(results, cycles, ok),
    cycles,
    results,
  };
}

export async function stopRuntimeForStabilitySmoke(
  runtime: RuntimeState,
  deps: StopRuntimeForStabilitySmokeDeps = {},
): Promise<string> {
  const kill = deps.killProcess ?? ((pid: number) => process.kill(pid));
  const alive = deps.isProcessAlive ?? isProcessAlive;
  try {
    kill(runtime.pid);
  } catch {
    // Runtime state may become stale between read and kill.
  }
  const stopped = await waitForProcessExit(
    runtime.pid,
    alive,
    deps.timeoutMs ?? defaultStopTimeoutMs,
    deps.pollMs ?? defaultStopPollMs,
  );
  if (stopped) {
    await (deps.clearRuntimeState ?? clearRuntimeState)(runtime.pid);
    return `Stopped pid ${runtime.pid}.`;
  }
  return `Stop requested for pid ${runtime.pid}, but the process still appears alive after timeout.`;
}

function resultMessage(results: ThreadMcpStabilitySmokeCycleResult[], cycles: number, ok: boolean): string {
  if (ok) return `Thread MCP stability smoke passed for ${cycles} cycle${cycles === 1 ? "" : "s"}.`;
  const failed = results.find(
    (result) => result.error || result.startError || result.statusError || result.smoke?.ok === false,
  );
  const reason = failed
    ? failed.error ?? failed.startError ?? failed.statusError ?? failed.smoke?.message ?? "unknown failure"
    : "unknown failure";
  return `Thread MCP stability smoke failed: ${reason}`;
}

function normalizeCycles(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return defaultCycles;
  return Math.min(maxCycles, Math.max(1, Math.floor(value)));
}

function optionNumber(args: string[], name: string): number | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const raw = args[index + 1];
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : undefined;
}

async function waitForProcessExit(
  pid: number,
  alive: (pid: number) => boolean,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!alive(pid)) return true;
    await sleep(pollMs);
  }
  return !alive(pid);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, ms);
    timeout.unref?.();
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
