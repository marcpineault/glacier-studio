import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = {};
globalThis.MediaRecorder = class {
  static isTypeSupported() { return true; }
  start() { this.state = "recording"; }
  stop() { this.state = "inactive"; queueMicrotask(() => this.onstop()); }
};
const { Recording } = await import("./recorder.js");

test("a large wake-up event is split into contiguous bounded requests", () => {
  const rec = new Recording({});
  const size = 600 * 1024 * 1024;
  rec.mr.ondataavailable({ data: { size, slice: (a, b) => ({ a, b: Math.min(b, size) }) } });
  let pos = 0;
  for (const { a, b } of rec.pieces) {
    assert.equal(a, pos);
    assert.ok(b - a <= 48 * 1024 * 1024);
    pos = b;
  }
  assert.equal(pos, size);
});

test("an unexpected recorder stop still closes the stream and flags the take", async () => {
  const rec = new Recording({});
  rec.send = async () => {};
  rec.start();
  rec.mr.stop();
  await rec.ended;
  await Promise.resolve();
  assert.equal(rec.broke, true);
  assert.equal(rec.closed, true);
  assert.equal(rec.state, "saving");
});
