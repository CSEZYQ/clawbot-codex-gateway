import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("package metadata supports npm publish and GitHub install paths", async () => {
  const pkg = JSON.parse(await fs.readFile("package.json", "utf8"));

  assert.equal(pkg.scripts.prepare, "npm run build");
  assert.equal(pkg.scripts.prepublishOnly, "npm run check && npm test");
  assert.deepEqual(pkg.files, ["dist", "README.md"]);
});

test("README states release boundaries without overpromising automation or platform support", async () => {
  const readme = await fs.readFile("README.md", "utf8");

  assert.match(readme, /能解决什么问题/);
  assert.match(readme, /项目特点/);
  assert.match(readme, /微信侧行为/);
  assert.doesNotMatch(readme, /锟/);
  assert.match(readme, /Windows：已在本机验证/);
  assert.match(readme, /macOS\/Linux：代码路径已保留/);
  assert.match(readme, /优先尝试引导当前任务/);
  assert.match(readme, /作为补充上下文排队/);
  assert.match(readme, /长期主动推送/);
  assert.match(readme, /只保留最新的一条/);
  assert.match(readme, /迟到的旧结果会被忽略/);
  assert.match(readme, /CLAWGW_THREAD_MCP_ENABLED=0/);
  assert.match(readme, /CLAWGW_APP_SERVER_STREAMING_DELIVERY=0/);
});

test("gitignore keeps local gateway state and memory private", async () => {
  const gitignore = await fs.readFile(".gitignore", "utf8");
  const requiredPatterns = [
    ".codex-memory/",
    "config.json",
    "accounts.json",
    "sessions.json",
    "context-tokens.json",
    "delivery-state.json",
    "runtime.json",
    "runtime.lock.json",
    "logs/",
  ];

  for (const pattern of requiredPatterns) {
    assert.match(gitignore, new RegExp(`^${escapeRegex(pattern)}$`, "m"), `${pattern} should be ignored`);
  }
});

test("npm package excludes local state, memory, logs, and source-only files", () => {
  const npm = npmCommandSpec();
  const result = spawnSync(npm.command, [...npm.args, "pack", "--dry-run", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
    shell: npm.shell,
  });
  assert.equal(result.status, 0, result.stderr);
  const pack = parsePackJson(result.stdout);
  const paths = pack.files.map((file) => file.path);
  const forbiddenPatterns = [
    /^\.codex-memory(?:\/|$)/,
    /^\.clawgw(?:\/|$)/,
    /^node_modules(?:\/|$)/,
    /^test(?:\/|$)/,
    /^src(?:\/|$)/,
    /^logs(?:\/|$)/,
    /(?:^|\/)accounts\.json$/,
    /(?:^|\/)context-tokens\.json$/,
    /(?:^|\/)delivery-state\.json$/,
    /(?:^|\/)runtime(?:\.lock)?\.json$/,
    /(?:^|\/)sessions\.json$/,
    /(?:^|\/)\.env$/,
  ];

  for (const path of paths) {
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(path, pattern, `${path} should not be published`);
    }
  }
  assert(paths.includes("dist/index.js"));
  assert(paths.includes("README.md"));
  assert(paths.includes("package.json"));
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parsePackJson(stdout) {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  assert.notEqual(start, -1, stdout);
  assert.notEqual(end, -1, stdout);
  return JSON.parse(stdout.slice(start, end + 1))[0];
}

function npmCommandSpec() {
  const envNpm = process.env.npm_execpath;
  if (envNpm && fsSync.existsSync(envNpm)) return { command: process.execPath, args: [envNpm], shell: false };
  const bundledNpm = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (fsSync.existsSync(bundledNpm)) return { command: process.execPath, args: [bundledNpm], shell: false };
  return { command: "npm", args: [], shell: true };
}
