import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { codexExecSpec } from "../dist/codex-command.js";

test("uses Codex JavaScript entrypoint instead of cmd shim on Windows", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only command shim behavior");
    return;
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-codex-shim-"));
  const shim = path.join(root, "codex.cmd");
  const js = path.join(root, "node_modules", "@openai", "codex", "bin", "codex.js");
  await fs.mkdir(path.dirname(js), { recursive: true });
  await fs.writeFile(shim, "@ECHO off\r\n", "utf8");
  await fs.writeFile(js, "#!/usr/bin/env node\n", "utf8");

  const spec = codexExecSpec(["exec", "-"], shim);

  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.args, [js, "exec", "-"]);
});
