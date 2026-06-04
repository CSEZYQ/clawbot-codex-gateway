export function mcpAutostartEnabledFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.CLAWGW_MCP_AUTOSTART?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off" && value !== "no";
}
