import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  formatMcpBootstrapStatus,
  mcpBootstrapStatusFromToml,
  removeMcpBootstrapConfig,
  upsertMcpBootstrapConfig,
  mcpBootstrapTomlSection,
} from "../dist/mcp-config.js";

test("MCP bootstrap TOML section points Codex at the gateway MCP mode", () => {
  const section = mcpBootstrapTomlSection({
    node: "C:\\Program Files\\nodejs\\node.exe",
    script: "D:\\ai\\clawbot-codex-gateway\\dist\\index.js",
  });

  assert.match(section, /\[mcp_servers\.clawgw\]/);
  assert.match(section, /command = "C:\\\\Program Files\\\\nodejs\\\\node\.exe"/);
  assert.match(section, /args = \["D:\\\\ai\\\\clawbot-codex-gateway\\\\dist\\\\index\.js", "__mcp"\]/);
  assert.match(section, /startup_timeout_sec = 30/);
});

test("MCP bootstrap config upsert replaces only the clawgw MCP section", () => {
  const existing = [
    'model = "gpt-5.5"',
    "",
    "[mcp_servers.playwright]",
    'command = "npx"',
    'args = ["@playwright/mcp@latest"]',
    "",
    "[mcp_servers.clawgw]",
    'command = "old"',
    'args = ["old"]',
    "",
    "[mcp_servers.clawgw.env]",
    'OLD = "1"',
    "",
    "[projects.'D:\\ai']",
    'trust_level = "trusted"',
    "",
  ].join("\n");

  const updated = upsertMcpBootstrapConfig(existing, {
    node: "node",
    script: path.resolve("D:/app/dist/index.js"),
  });

  assert.match(updated, /\[mcp_servers\.playwright\]/);
  assert.match(updated, /\[projects\.'D:\\ai'\]/);
  assert.doesNotMatch(updated, /command = "old"/);
  assert.doesNotMatch(updated, /OLD = "1"/);
  assert.match(updated, /\[mcp_servers\.clawgw\]/);
  assert.match(updated, /"__mcp"/);
});

test("MCP bootstrap config removal deletes clawgw section and keeps other config", () => {
  const existing = upsertMcpBootstrapConfig("[mcp_servers.playwright]\ncommand = \"npx\"\n", {
    node: "node",
    script: path.resolve("D:/app/dist/index.js"),
  });

  const removed = removeMcpBootstrapConfig(existing);

  assert.match(removed, /\[mcp_servers\.playwright\]/);
  assert.doesNotMatch(removed, /\[mcp_servers\.clawgw\]/);
  assert.doesNotMatch(removed, /__mcp/);
});

test("MCP bootstrap status explains enabled and disabled fallback", () => {
  const enabledToml = upsertMcpBootstrapConfig("model = \"gpt-5.5\"\n", {
    node: "node",
    script: path.resolve("D:/app/dist/index.js"),
  });
  const enabled = mcpBootstrapStatusFromToml(enabledToml);
  const disabled = mcpBootstrapStatusFromToml(removeMcpBootstrapConfig(enabledToml));

  assert.equal(enabled.enabled, true);
  assert.equal(enabled.command, "node");
  assert.match(enabled.args.join(" "), /__mcp/);
  assert.match(formatMcpBootstrapStatus(enabled), /enabled/);
  assert.match(formatMcpBootstrapStatus(enabled), /Codex Desktop loads MCP/);
  assert.match(formatMcpBootstrapStatus(enabled, { CLAWGW_MCP_AUTOSTART: "0" }), /autostart disabled/);
  assert.match(formatMcpBootstrapStatus(enabled, { CLAWGW_MCP_AUTOSTART: "0" }), /CLAWGW_MCP_AUTOSTART=1/);

  assert.equal(disabled.enabled, false);
  assert.match(formatMcpBootstrapStatus(disabled), /disabled/);
  assert.match(formatMcpBootstrapStatus(disabled), /run clawgw and enable Codex MCP bootstrap/);
});
