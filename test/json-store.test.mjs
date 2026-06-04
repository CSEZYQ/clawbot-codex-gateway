import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readJson, writeJson } from "../dist/json-store.js";

test("readJson tolerates UTF-8 BOM in user-edited state files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-json-"));
  const file = path.join(dir, "accounts.json");
  await fs.writeFile(file, "\uFEFF[]\n", "utf8");

  assert.deepEqual(await readJson(file, ["fallback"]), []);
});

test("writeJson writes UTF-8 JSON without BOM", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-json-"));
  const file = path.join(dir, "state.json");

  await writeJson(file, { ok: true });
  const raw = await fs.readFile(file);

  assert.notEqual(raw[0], 0xef);
  assert.equal(raw.toString("utf8").startsWith("{"), true);
});

test("writeJson uses unique temp files for concurrent writes in one millisecond", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-json-race-"));
  const file = path.join(dir, "state.json");
  const originalNow = Date.now;
  Date.now = () => 12345;
  try {
    await Promise.all([writeJson(file, { value: 1 }), writeJson(file, { value: 2 })]);
  } finally {
    Date.now = originalNow;
  }

  const parsed = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(typeof parsed.value, "number");
});

test("writeJson tolerates many concurrent replacements of the same file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-json-replace-"));
  const file = path.join(dir, "state.json");

  await Promise.all(Array.from({ length: 20 }, (_, index) => writeJson(file, { value: index })));

  const parsed = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(typeof parsed.value, "number");
});

test("readJson retries transient Windows EPERM reads", async () => {
  const originalReadFile = fs.readFile;
  let attempts = 0;
  fs.readFile = async (...args) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("operation not permitted");
      error.code = "EPERM";
      throw error;
    }
    return originalReadFile(...args);
  };
  try {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-json-read-race-"));
    const file = path.join(dir, "state.json");
    await originalReadFile(path.join(process.cwd(), "package.json"), "utf8");
    await fs.writeFile(file, '{"ok":true}\n', "utf8");

    assert.deepEqual(await readJson(file, { ok: false }), { ok: true });
    assert.equal(attempts, 2);
  } finally {
    fs.readFile = originalReadFile;
  }
});
