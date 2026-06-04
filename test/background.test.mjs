import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  acquireRuntimeLock,
  backgroundLaunchSpec,
  backgroundSpawnOptions,
  backgroundStartArgs,
  defaultGatewayScriptPath,
  restartBackgroundGateway,
  runtimeCwd,
  windowsHiddenLauncherContent,
} from "../dist/background.js";

test("background gateway starts hidden and detached", () => {
  assert.deepEqual(backgroundStartArgs("D:/app/dist/index.js"), [path.resolve("D:/app/dist/index.js"), "__run"]);
  assert.deepEqual(backgroundSpawnOptions("D:/app"), {
    cwd: "D:/app",
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
});

test("Windows background launch uses wscript hidden launcher", () => {
  const spec = backgroundLaunchSpec({
    platform: "win32",
    launcherPath: "C:/state/run-hidden.vbs",
    scriptPath: "D:/app/dist/index.js",
    cwd: "D:/app",
  });

  assert.equal(spec.command, "wscript.exe");
  assert.deepEqual(spec.args, ["C:/state/run-hidden.vbs", process.execPath, path.resolve("D:/app/dist/index.js"), "D:/app"]);
  assert.equal(spec.options.windowsHide, true);
  assert.equal(spec.options.stdio, "ignore");
});

test("non-Windows background launch uses detached node without a platform service", () => {
  const spec = backgroundLaunchSpec({
    platform: "darwin",
    scriptPath: "/Users/test/app/dist/index.js",
    cwd: "/Users/test/app",
  });

  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.args, [path.resolve("/Users/test/app/dist/index.js"), "__run"]);
  assert.equal(spec.options.detached, true);
  assert.equal(spec.options.stdio, "ignore");
  assert.equal(spec.waitForRuntimeState, false);
});

test("Windows hidden launcher content starts gateway without a visible window", () => {
  const content = windowsHiddenLauncherContent();

  assert.match(content, /WScript\.Arguments\(0\)/);
  assert.match(content, /mode = "__run"/);
  assert.match(content, /WScript\.Arguments\(3\)/);
  assert.match(content, /shell\.Run cmd, 0, False/);
});

test("runtime cwd resolves package root from dist entrypoint", () => {
  assert.equal(runtimeCwd(path.resolve("D:/app/dist/index.js")), path.resolve("D:/app"));
});

test("default gateway script path falls back to dist index when caller argv is not a file", () => {
  assert.equal(defaultGatewayScriptPath("-"), path.resolve("dist/index.js"));
  assert.equal(defaultGatewayScriptPath("[eval]"), path.resolve("dist/index.js"));
  assert.deepEqual(backgroundStartArgs("-"), [path.resolve("dist/index.js"), "__run"]);
  assert.deepEqual(
    backgroundLaunchSpec({ platform: "darwin", scriptPath: "-" }).args,
    [path.resolve("dist/index.js"), "__run"],
  );
});

test("restart background gateway kills running process before launching fresh runtime", async () => {
  const events = [];
  let cleared = false;
  const result = await restartBackgroundGateway({
    readRunningGateway: async () => ({
      pid: 1234,
      startedAt: "2026-05-28T00:00:00.000Z",
      script: "D:/app/dist/index.js",
      cwd: "D:/app",
    }),
    killProcess: (pid) => events.push(`kill:${pid}`),
    isProcessAlive: () => {
      events.push("wait");
      return false;
    },
    clearRuntimeState: async () => {
      cleared = true;
      events.push("clear");
    },
    launchBackgroundGateway: async () => {
      events.push("launch");
      return "Gateway started in background (pid 5678).";
    },
  });

  assert.deepEqual(events, ["kill:1234", "wait", "clear", "launch"]);
  assert.equal(cleared, true);
  assert.match(result, /Gateway reloaded/);
  assert.match(result, /pid 5678/);
});

test("restart background gateway launches normally when no runtime is running", async () => {
  const result = await restartBackgroundGateway({
    readRunningGateway: async () => undefined,
    killProcess: () => {
      throw new Error("should not kill");
    },
    clearRuntimeState: async () => {
      throw new Error("should not clear");
    },
    launchBackgroundGateway: async () => "Gateway started in background (pid 5678).",
  });

  assert.equal(result, "Gateway started in background (pid 5678).");
});

test("restart background gateway can explain script-change reloads", async () => {
  const result = await restartBackgroundGateway({
    reason: "script change",
    readRunningGateway: async () => ({
      pid: 1234,
      startedAt: "2026-05-28T00:00:00.000Z",
      script: "D:/app/dist/index.js",
      cwd: "D:/app",
    }),
    killProcess: () => {},
    isProcessAlive: () => false,
    clearRuntimeState: async () => {},
    launchBackgroundGateway: async () => "Gateway started in background (pid 5678).",
  });

  assert.match(result, /Gateway reloaded after script change/);
});

test("runtime lock rejects a second live gateway process", async () => {
  const oldHome = process.env.CLAWGW_HOME;
  process.env.CLAWGW_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-lock-live-"));
  try {
    const lock = await acquireRuntimeLock({
      pid: 100,
      isProcessAlive: (pid) => pid === 100,
    });
    await assert.rejects(
      () =>
        acquireRuntimeLock({
          pid: 200,
          isProcessAlive: (pid) => pid === 100,
        }),
      /Gateway already running/,
    );
    await lock.release();
  } finally {
    if (oldHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = oldHome;
  }
});

test("runtime lock replaces a stale gateway lock", async () => {
  const oldHome = process.env.CLAWGW_HOME;
  process.env.CLAWGW_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-lock-stale-"));
  try {
    await acquireRuntimeLock({
      pid: 100,
      isProcessAlive: () => false,
    });
    const lock = await acquireRuntimeLock({
      pid: 200,
      isProcessAlive: () => false,
    });
    await lock.release();
  } finally {
    if (oldHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = oldHome;
  }
});

test("runtime lock treats an old live pid without runtime state as stale", async () => {
  const oldHome = process.env.CLAWGW_HOME;
  process.env.CLAWGW_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "clawgw-lock-reused-pid-"));
  try {
    const lockPath = path.join(process.env.CLAWGW_HOME, "runtime.lock.json");
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({ pid: 100, lockedAt: "2026-01-01T00:00:00.000Z" }, null, 2)}\n`,
      "utf8",
    );

    const lock = await acquireRuntimeLock({
      pid: 200,
      isProcessAlive: (pid) => pid === 100,
    });
    const value = JSON.parse(await fs.readFile(lockPath, "utf8"));

    assert.equal(value.pid, 200);
    await lock.release();
  } finally {
    if (oldHome === undefined) delete process.env.CLAWGW_HOME;
    else process.env.CLAWGW_HOME = oldHome;
  }
});
