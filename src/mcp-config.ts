import fs from "node:fs/promises";
import path from "node:path";
import { mcpAutostartEnabledFromEnv } from "./mcp-autostart.js";
import { defaultCodexHome } from "./paths.js";

const serverName = "clawgw";

export interface McpBootstrapConfigInput {
  node: string;
  script: string;
}

export interface McpBootstrapStatus {
  enabled: boolean;
  command?: string;
  args: string[];
}

export async function setMcpBootstrap(enabled: boolean): Promise<string> {
  const configPath = codexConfigPath();
  const current = await fs.readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const next = enabled
    ? upsertMcpBootstrapConfig(current, {
        node: process.execPath,
        script: path.resolve(process.argv[1] ?? ""),
      })
    : removeMcpBootstrapConfig(current);
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, next, "utf8");
  if (!enabled) return "Codex MCP bootstrap disabled.";
  return "Codex MCP bootstrap enabled. Restart Codex Desktop to let it auto-load clawgw.";
}

export async function getMcpBootstrapStatus(codexHome?: string): Promise<McpBootstrapStatus> {
  const configPath = codexConfigPath(codexHome);
  const toml = await fs.readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return mcpBootstrapStatusFromToml(toml);
}

export function codexConfigPath(codexHome = defaultCodexHome()): string {
  return path.join(codexHome, "config.toml");
}

export function mcpBootstrapTomlSection(input: McpBootstrapConfigInput): string {
  return [
    `[mcp_servers.${serverName}]`,
    `command = ${tomlString(input.node)}`,
    `args = [${[input.script, "__mcp"].map(tomlString).join(", ")}]`,
    "startup_timeout_sec = 30",
    "",
  ].join("\n");
}

export function upsertMcpBootstrapConfig(toml: string, input: McpBootstrapConfigInput): string {
  const withoutExisting = removeMcpBootstrapConfig(toml).trimEnd();
  const prefix = withoutExisting ? `${withoutExisting}\n\n` : "";
  return `${prefix}${mcpBootstrapTomlSection(input)}`;
}

export function removeMcpBootstrapConfig(toml: string): string {
  const lines = toml.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (isTableHeader(line)) {
      if (isClawgwMcpHeader(line)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  return `${kept.join("\n").trimEnd()}\n`;
}

export function mcpBootstrapStatusFromToml(toml: string): McpBootstrapStatus {
  const section = clawgwMcpSectionLines(toml);
  if (!section) return { enabled: false, args: [] };
  const command = tomlValue(section, "command");
  const args = tomlArray(section, "args");
  return { enabled: true, command, args };
}

export function formatMcpBootstrapStatus(
  status: McpBootstrapStatus,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!status.enabled) {
    return "disabled; fallback=run clawgw and enable Codex MCP bootstrap, or start clawgw manually";
  }
  const command = status.command ? ` command=${status.command}` : "";
  const args = status.args.length > 0 ? ` args=${status.args.join(" ")}` : "";
  if (!mcpAutostartEnabledFromEnv(env)) {
    return `enabled; autostart disabled by CLAWGW_MCP_AUTOSTART=0; set CLAWGW_MCP_AUTOSTART=1 to let Codex Desktop start hidden gateway;${command}${args}`;
  }
  return `enabled; starts hidden gateway when Codex Desktop loads MCP;${command}${args}`;
}

function isTableHeader(line: string): boolean {
  return /^\s*\[[^\]]+\]\s*$/.test(line);
}

function isClawgwMcpHeader(line: string): boolean {
  return new RegExp(`^\\s*\\[mcp_servers\\.${serverName}(?:\\.[^\\]]+)?\\]\\s*$`).test(line);
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function clawgwMcpSectionLines(toml: string): string[] | undefined {
  const lines = toml.split(/\r?\n/);
  const section: string[] = [];
  let inSection = false;
  for (const line of lines) {
    if (isTableHeader(line)) {
      if (isClawgwMcpHeader(line)) {
        inSection = true;
        section.push(line);
        continue;
      }
      if (inSection) break;
    }
    if (inSection) section.push(line);
  }
  return section.length > 0 ? section : undefined;
}

function tomlValue(lines: string[], key: string): string | undefined {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")\\s*$`);
  for (const line of lines) {
    const match = line.match(pattern);
    if (!match) continue;
    try {
      return JSON.parse(match[1]) as string;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function tomlArray(lines: string[], key: string): string[] {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*\\[(.*)\\]\\s*$`);
  for (const line of lines) {
    const match = line.match(pattern);
    if (!match) continue;
    try {
      const value = JSON.parse(`[${match[1]}]`) as unknown;
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }
  return [];
}
