import assert from "node:assert/strict";
import test from "node:test";

import { startTypingIndicator } from "../dist/typing.js";

test("typing indicator sends active immediately and inactive on stop", async () => {
  const states = [];
  const indicator = await startTypingIndicator({
    intervalMs: 1000,
    send: async (active) => {
      states.push(active);
    },
  });

  await indicator.stop();

  assert.deepEqual(states, [true, false]);
});

test("typing indicator does not throw when typing API fails", async () => {
  const errors = [];
  const indicator = await startTypingIndicator({
    intervalMs: 1000,
    send: async () => {
      throw new Error("typing unavailable");
    },
    onError: (error) => errors.push(error.message),
  });

  await indicator.stop();

  assert.deepEqual(errors, ["typing unavailable", "typing unavailable"]);
});
