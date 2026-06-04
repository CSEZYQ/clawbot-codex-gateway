import { CodexAppServerRunner } from "./codex-app-server.js";
import { CodexRunner as CodexExecRunner, type CodexRunInput, type CodexRunOutput } from "./codex.js";

export class GatewayCodexRunner {
  private readonly appServer = new CodexAppServerRunner();
  private readonly exec = new CodexExecRunner();

  async run(input: CodexRunInput): Promise<CodexRunOutput> {
    if (input.config.codex.runner === "exec") return this.exec.run(input);
    return this.appServer.run(input);
  }

  async steer(accountId: string, text: string): Promise<boolean> {
    return this.appServer.steer(accountId, text);
  }

  stop(accountId: string): boolean {
    return this.appServer.stop(accountId) || this.exec.stop(accountId);
  }
}
