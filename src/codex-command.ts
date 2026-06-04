import fs from "node:fs";
import path from "node:path";

export function codexCommand(): string {
  if (process.env.CODEX_CLI_PATH?.trim()) return process.env.CODEX_CLI_PATH.trim();
  if (process.platform === "win32") return findCodexJs() ?? "codex.cmd";
  return "codex";
}

export function codexExecSpec(args: string[], command = codexCommand()): { command: string; args: string[] } {
  if (process.platform === "win32" && /\.js$/i.test(command)) {
    return {
      command: process.execPath,
      args: [command, ...args],
    };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const codexJs = findCodexJsForShim(command) ?? findCodexJs();
    if (codexJs) {
      return {
        command: process.execPath,
        args: [codexJs, ...args],
      };
    }
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", quoteCommandLine([command, ...args])],
    };
  }
  return { command, args };
}

function quoteCommandLine(parts: string[]): string {
  return parts.map(quoteCmdArg).join(" ");
}

function quoteCmdArg(arg: string): string {
  if (/^[A-Za-z0-9_/:=.,@+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["^&|<>])/g, "^$1")}"`;
}

function findCodexJsForShim(command: string): string | undefined {
  const shimDir = path.dirname(command);
  if (!shimDir || shimDir === ".") return undefined;
  const candidate = path.join(shimDir, "node_modules", "@openai", "codex", "bin", "codex.js");
  return fs.existsSync(candidate) ? candidate : undefined;
}

function findCodexJs(): string | undefined {
  const candidates = [
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : undefined,
    process.env.npm_config_prefix ? path.join(process.env.npm_config_prefix, "node_modules", "@openai", "codex", "bin", "codex.js") : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => fs.existsSync(candidate));
}
