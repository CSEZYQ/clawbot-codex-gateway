import assert from "node:assert/strict";
import test from "node:test";

import { renderLoginQr } from "../dist/qr.js";

const ANSI_RE = /\x1b\[[0-9;]*m/g;

test("renders compact terminal QR without mojibake", () => {
  const qr = renderLoginQr("9dfae43a6c389a8d60f8c88a300f8c5d");
  const plain = qr.replace(ANSI_RE, "");
  const lines = plain.split("\n");
  const widths = lines.map((line) => line.length);

  assert.ok(lines.length <= 14, `expected compact QR, got ${lines.length} lines`);
  assert.ok(Math.max(...widths) <= 27, `expected narrow QR, got ${Math.max(...widths)} columns`);
  assert.match(qr, /\x1b\[47m/u);
  assert.match(qr, /[\u2580\u2584\u2588]/u);
  assert.doesNotMatch(qr, /[\u923b]/u);
});
