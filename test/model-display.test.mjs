import assert from "node:assert/strict";
import test from "node:test";

import { formatDoctorModelLines, formatModelShowLines } from "../dist/display.js";

test("doctor model output separates model value from selection source", () => {
  assert.deepEqual(
    formatDoctorModelLines({
      model: "gpt-5.5",
      reasoningEffort: "xhigh",
      source: "auto",
    }),
    ["Default model: gpt-5.5 / xhigh", "Model selection: auto"],
  );
});

test("model show output separates model value from selection source", () => {
  assert.deepEqual(
    formatModelShowLines({
      model: "gpt-5.5",
      reasoningEffort: "xhigh",
      source: "config",
    }),
    ["Model: gpt-5.5 / xhigh", "Selection: config"],
  );
});
