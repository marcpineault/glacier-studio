// Makes one recording and never loses it.
//
// Pieces stream to the local server every second. Every piece is also kept here until the video is finished, so if the
// server stops (or is restarted, or its folder is gone) the whole recording can be sent again from the start.
import { api, holdLive, DOWN } from "./core.js";
import { sleep } from "./ticker.js";

const TYPES = ["video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4;codecs=avc1.4d0028,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
const GROUP = 48 * 1024 * 1024; // most to send in one go while catching up

export class Recording {
  // onchange(rec) runs whenever something worth showing changes: state, link ("ok" | "down"), saved, error.
  constructor({ stream, kind, title, script, videoBits, audioBits, onchange }) {
    this.info = { kind, title, script: script || undefined };
    this.onchange = onchange || (() => {});
    this.pieces = []; this.bytes = 0; this.sent = 0; this.seq = 0;
    this.id = null; this.old = []; this.link = "ok"; this.markers = [];
    this.state = "ready"; // ready, recording, paused, saving, done, failed, dropped
    this.past = 0; this.since = 0;
    const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    this.mr = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: videoBits, audioBitsPerSecond: audioBits,
      // Chrome only lets go of an MP4 piece when the next key frame comes, by default every 5 seconds or so. One a second
      // means that a crash costs about a second, not the last eight.
      videoKeyFrameIntervalDuration: 1000 });
    this.ended = new Promise((resolve) => {
      this.mr.onstop = () => {
        resolve();
        // Chrome can stop by itself when the last input disappears.
        if (this.state === "recording" || this.state === "paused") { this.broke = true; this.stop(); }
      };
    });
    this.mr.ondataavailable = ({ data }) => {
      if (!data.size || this.state === "dropped") return;
      // A wake from sleep can deliver many minutes in a single Blob. Slice
      // without copying so even that event fits the server's request limit.
      if (data.size <= GROUP) this.pieces.push(data);
      else for (let i = 0; i < data.size; i += GROUP) this.pieces.push(data.slice(i, i + GROUP));
      this.bytes += data.size; this.wake?.();
    };
    this.mr.onerror = () => { this.broke = true; this.stop(); };
  }
  get ext() { return (this.mr.mimeType || "").includes("mp4") ? "mp4" : "webm"; }
  get ms() { return this.past + (this.state === "recording" ? performance.now() - this.since : 0); }
  get unsent() { return this.state !== "done" && this.state !== "dropped" && (this.state !== "failed" || this.bytes > 0); }
  set(s) { this.state = s; this.onchange(this); }

  start() { this.mr.start(1000); this.since = performance.now(); this.set("recording"); this.finished = this.send(); }
  pause() { if (this.state !== "recording") return; this.mr.pause(); this.past += performance.now() - this.since; this.set("paused"); }
  resume() { if (this.state !== "paused") return; this.mr.resume(); this.since = performance.now(); this.set("recording"); }
  mark() { this.markers.push(Math.round(this.ms)); }

  // Resolves when the video is ready (state "done") or can't be made (state "failed", with error).
  async stop() {
    if (this.state === "recording" || this.state === "paused") {
      this.past = this.ms; this.set("saving");
      if (this.mr.state !== "inactive") this.mr.stop();
      await this.ended;
      this.closed = true; this.wake?.();
    }
    return this.finished;
  }
  // Start over: throw this one away (the server keeps deleted recordings for 30 days).
  async drop() {
    if (this.state === "dropped") return;
    this.state = "dropped";
    if (this.mr.state !== "inactive") this.mr.stop();
    this.closed = true; this.wake?.(); this.free?.(); this.pieces = [];
    await this.finished?.catch(() => {});
    for (const id of [this.id, ...this.old]) if (id) await api("DELETE", `/api/recordings/${id}`).catch(() => {});
  }
  // The whole thing as one file, straight from this window.
  file() { return new Blob(this.pieces, { type: this.mr.mimeType || "video/mp4" }); }
  // The window is closing: finish with what the server already has.
  leave() { if (this.id && this.unsent) api("POST", `/api/recordings/${this.id}/finish`, { markers: this.markers, interrupted: true }, { keepalive: true }).catch(() => {}); }

  setLink(l) { if (this.link !== l) { this.link = l; this.onchange(this); } }
  async call(fn) { // try again until the server answers
    for (let n = 0; ; n++) {
      if (this.state === "dropped") throw new Error("dropped");
      try { const r = await fn(); this.setLink("ok"); return r; }
      catch (err) {
        if (err.status && err.status < 500) { this.setLink("ok"); throw err; } // it answered, and it means it
        if (err.status >= 500 && this.finishing) throw err;
        if (err.status === 507) this.setLink("full");
        else if (n > 0 || err.status === DOWN) this.setLink("down");
        await sleep(Math.min(3000, 600 * (n + 1)));
      }
    }
  }
  again() { this.free?.(); if (this.id) this.old.push(this.id); this.id = null; this.sent = 0; this.seq = 0; this.onchange(this); }

  async send() {
    try {
      for (;;) {
        if (this.state === "dropped") return;
        if (!this.id) {
          this.id = (await this.call(() => api("POST", "/api/recordings", { ...this.info, ext: this.ext }, { timeout: 8000 }))).id;
          this.free = holdLive(this.id);
        }
        if (this.sent < this.pieces.length) { if (await this.sendSome()) continue; this.again(); continue; }
        if (!this.closed) { await new Promise((r) => { this.wake = r; }); this.wake = null; continue; }
        if (!this.pieces.length) { this.error = "Nothing was recorded. Please try again."; this.old.push(this.id); this.id = null; await this.clear(); return this.end("failed"); }
        const done = await this.finish();
        if (done) return this.end(done);
        this.again();
      }
    } catch (err) {
      if (this.state === "dropped") return;
      // Do not leave MediaRecorder running behind a failed save screen.
      if (this.mr.state !== "inactive") {
        this.broke = true; this.set("saving"); this.mr.stop(); await this.ended;
      }
      this.error = err.message; this.end("failed");
    }
  }
  end(state) { this.free?.(); this.set(state); if (state === "done") this.clear(); return state; }
  async sendSome() {
    let to = this.sent, size = 0;
    while (to < this.pieces.length && (to === this.sent || size + this.pieces[to].size < GROUP)) size += this.pieces[to++].size;
    const part = new Blob(this.pieces.slice(this.sent, to));
    try { await this.call(() => api("POST", `/api/recordings/${this.id}/chunk?seq=${this.seq}`, part, { timeout: 30000 })); }
    catch (err) {
      if (this.state === "dropped") throw err;
      // 409 with the next number: our piece arrived but the answer got lost. Anything else: the server was restarted
      // and closed this recording, or its folder is gone. Then a fresh one gets everything from the first second.
      if (err.status === 404 || (err.status === 409 && err.data.expected !== this.seq + 1)) return false;
      if (err.status !== 409) throw err;
    }
    this.sent = to; this.seq++;
    this.onchange(this);
    return true;
  }
  async finish() { // "done", "failed", or null when it has to be sent again
    this.finishing = true;
    try {
      await this.call(() => api("POST", `/api/recordings/${this.id}/finish`, { durationMs: Math.round(this.past), markers: this.markers, interrupted: !!this.broke }));
      return "done";
    } catch (err) {
      if (this.state === "dropped") throw err;
      if (err.status === 404) return null;
      if (err.status !== 409) { this.error = err.message; return "failed"; }
    } finally { this.finishing = false; }
    for (;;) { // it was already being finished (the server came back by itself): wait for the answer
      let r;
      try { r = await this.call(() => api("GET", `/api/recordings/${this.id}`)); } catch { return null; }
      if (r.state === "ready") return "done";
      if (r.state === "failed") { this.error = r.error; return "failed"; }
      await sleep(700);
    }
  }
  async clear() { // cut-off copies the server rescued on its own, now that the full one is safe
    for (const id of this.old) for (let n = 0; n < 6; n++) {
      try { await api("DELETE", `/api/recordings/${id}`); break; } catch (e) { if (e.status === 404) break; await sleep(700); }
    }
    this.old = [];
  }
}

export function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 120000);
}
export const fileName = (t) => (t || "Recording").replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 90) || "Recording";
