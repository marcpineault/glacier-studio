import test from "node:test";
import assert from "node:assert/strict";

let starts = [];
class Recognition {
  get processLocally() { return this.local; }
  set processLocally(value) { this.local = value; }
  start(input) { starts.push({ local: this.local, input }); }
  abort() {}
}
globalThis.window = { SpeechRecognition: Recognition };
const { Listener } = await import("./voice.js");

test("voice follow needs the chosen microphone and a real on-device switch on every start", () => {
  const copy = { stop() {} };
  let mic = { clone: () => copy };
  const listener = new Listener({ lang: "en-US", track: () => mic, onoff() {} });
  listener.start();
  assert.deepEqual(starts, [{ local: true, input: copy }]);
  listener.stop();
  mic = null;
  listener.start();
  assert.equal(listener.want, false);
  mic = { clone: () => copy };
  delete Recognition.prototype.processLocally;
  listener.start();
  assert.equal(listener.want, false);
  assert.equal(starts.length, 1);
});
