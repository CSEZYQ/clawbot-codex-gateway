import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { appDataDirForPlatform } from "../dist/paths.js";

test("appDataDirForPlatform resolves Windows macOS and Linux state directories", () => {
  assert.equal(
    appDataDirForPlatform({
      platform: "win32",
      env: { APPDATA: "C:\\Users\\Test\\AppData\\Roaming" },
      homeDir: "C:\\Users\\Test",
    }),
    path.join("C:\\Users\\Test\\AppData\\Roaming", "clawbot-codex-gateway"),
  );

  assert.equal(
    appDataDirForPlatform({
      platform: "darwin",
      env: {},
      homeDir: "/Users/test",
    }),
    path.join("/Users/test", "Library", "Application Support", "clawbot-codex-gateway"),
  );

  assert.equal(
    appDataDirForPlatform({
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/home/test/.config-custom" },
      homeDir: "/home/test",
    }),
    path.join("/home/test/.config-custom", "clawbot-codex-gateway"),
  );
});

test("appDataDirForPlatform lets CLAWGW_HOME override platform defaults", () => {
  assert.equal(
    appDataDirForPlatform({
      platform: "darwin",
      env: { CLAWGW_HOME: "/tmp/clawgw-state" },
      homeDir: "/Users/test",
    }),
    path.resolve("/tmp/clawgw-state"),
  );
});
