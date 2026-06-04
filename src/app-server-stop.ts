export interface AppServerStopPolicy {
  graceMs: number;
  forceRestartOnStuck: boolean;
}

export interface AppServerTurnStopperOptions extends AppServerStopPolicy {
  interrupt: () => Promise<unknown>;
  forceClose: () => void;
}

export class AppServerTurnStopper {
  private timer: NodeJS.Timeout | undefined;
  private stopRequested = false;

  constructor(private readonly options: AppServerTurnStopperOptions) {}

  get requested(): boolean {
    return this.stopRequested;
  }

  requestStop(): void {
    if (this.stopRequested) return;
    this.stopRequested = true;
    void this.options.interrupt().catch(() => undefined);
    if (!this.options.forceRestartOnStuck) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.options.forceClose();
    }, Math.max(0, this.options.graceMs));
  }

  clear(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export function stopPolicyFromEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): AppServerStopPolicy {
  return {
    graceMs: positiveInteger(env.CLAWGW_APP_SERVER_INTERRUPT_GRACE_MS) ?? 3000,
    forceRestartOnStuck: !/^(?:0|false|no)$/i.test(env.CLAWGW_APP_SERVER_FORCE_RESTART_ON_STOP ?? ""),
  };
}

export function formatAppServerStopPolicyLine(policy = stopPolicyFromEnv()): string {
  const forceRestart = policy.forceRestartOnStuck ? "enabled" : "disabled";
  const tail = policy.forceRestartOnStuck
    ? "rollback=CLAWGW_APP_SERVER_FORCE_RESTART_ON_STOP=0"
    : "fallback=gentle interrupt only";
  return `App Server stop policy: interrupt grace=${policy.graceMs}ms; force restart=${forceRestart}; ${tail}`;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
