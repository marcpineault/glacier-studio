// Camera and microphone: open them, remember the choice, keep one working when the other does not.
import { store, h } from "./core.js";

const PLAIN = {
  NotAllowedError: (w) => `Chrome isn't allowed to use your ${w}. Click the icon at the left end of the address bar, or in the window's title bar, allow the ${w}, then press Try again.`,
  NotFoundError: (w) => `No ${w} found. Plug one in, then press Try again.`,
  NotReadableError: (w) => `Another program is using your ${w}. Close it (Zoom, Teams, the Camera app), then press Try again.`,
};
const why = (err, w) => (PLAIN[err.name] || ((x) => `Your ${x} didn't start. Unplug it, plug it back in, then press Try again.`))(w);

export class Devices {
  // want: { video: constraints, audio: constraints }. onchange runs after every switch, and when a device is unplugged.
  constructor(want, onchange) {
    this.want = want; this.onchange = onchange || (() => {});
    this.cam = null; this.mic = null;             // MediaStreams, one track each
    this.camError = ""; this.micError = "";
    this.camOn = store.get("camOn", store.get("cam", "") === "off" ? "0" : "1") === "1";
    this.meter = new Meter();
    navigator.mediaDevices?.addEventListener("devicechange", () => this.list());
  }
  wish(kind) {
    const id = store.get(kind === "video" ? "cam" : "mic", "");
    return { ...this.want[kind], ...(id && id !== "off" ? { deviceId: { exact: id } } : {}) };
  }
  async open() {
    const both = this.camOn;
    try { // Both at once first, so Chrome asks one question, not two.
      const s = await navigator.mediaDevices.getUserMedia({ audio: this.wish("audio"), ...(both ? { video: this.wish("video") } : {}) });
      this.take("mic", s.getAudioTracks()[0]); if (both) this.take("cam", s.getVideoTracks()[0]);
    } catch { await this.openMic(true); if (both) await this.openCam(true); }
    await this.list();
    this.onchange();
  }
  async openOne(kind, quiet) {
    const slot = kind === "video" ? "cam" : "mic";
    let track = null, err = null;
    this.drop(slot);
    try { track = (await navigator.mediaDevices.getUserMedia({ [kind]: this.wish(kind) })).getTracks()[0]; }
    catch (e) {
      err = e; // The remembered one may be unplugged: use whatever is there.
      if (e.name !== "NotAllowedError") try { track = (await navigator.mediaDevices.getUserMedia({ [kind]: this.want[kind] })).getTracks()[0]; } catch (e2) { err = e2; }
    }
    if (track) this.take(slot, track); else this[slot + "Error"] = why(err, kind === "video" ? "camera" : "microphone");
    if (!quiet) { await this.list(); this.onchange(); }
  }
  openCam(quiet) { return this.openOne("video", quiet); }
  openMic(quiet) { return this.openOne("audio", quiet); }
  take(slot, track) {
    this.drop(slot);
    if (!track) return;
    this[slot + "Error"] = "";
    this[slot] = new MediaStream([track]);
    track.addEventListener("ended", () => { // fires when it is unplugged, not when we stop it
      if (this[slot]?.getTracks()[0] !== track) return;
      this[slot] = null;
      this[slot + "Error"] = slot === "cam" ? "Your camera was unplugged." : "Your microphone was unplugged.";
      if (slot === "mic") this.meter.set(null);
      this.onchange(slot);
    });
    if (slot === "mic") this.meter.set(track);
  }
  drop(slot) { const s = this[slot]; this[slot] = null; s?.getTracks().forEach((t) => t.stop()); if (slot === "mic") this.meter.set(null); }
  async setCamOn(on) { this.camOn = on; store.set("camOn", on ? "1" : "0"); if (on) await this.openCam(); else { this.drop("cam"); this.camError = ""; this.onchange(); } }
  async pick(kind, id) { store.set(kind === "video" ? "cam" : "mic", id); await this.openOne(kind); }

  // Fill two <select>s and keep them right when something is plugged in.
  selects(camSel, micSel) {
    this.sel = { videoinput: camSel, audioinput: micSel };
    camSel.onchange = () => this.pick("video", camSel.value);
    micSel.onchange = () => this.pick("audio", micSel.value);
  }
  async list() {
    if (!this.sel) return;
    const all = await navigator.mediaDevices.enumerateDevices();
    for (const [kind, sel] of Object.entries(this.sel)) {
      const word = kind === "videoinput" ? "Camera" : "Microphone";
      const live = (kind === "videoinput" ? this.cam : this.mic)?.getTracks()[0]?.getSettings().deviceId;
      const mine = all.filter((d) => d.kind === kind && d.deviceId);
      const tidy = (s) => s.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "").replace(/^Default - /, "Windows choice: ").replace(/^Communications - /, "Calls: ").trim();
      sel.replaceChildren(...mine.map((d, i) => h("option", { value: d.deviceId }, tidy(d.label) || `${word} ${i + 1}`)));
      if (!mine.length) sel.append(h("option", { value: "" }, `No ${word.toLowerCase()} found`));
      sel.disabled = !mine.length || document.body.classList.contains("rolling");
      if (live && mine.some((d) => d.deviceId === live)) sel.value = live;
    }
  }
}

// Microphone level, read straight from the sound itself. An AudioContext would stay asleep until the first click,
// and the level has to move as soon as the page opens.
class Meter {
  constructor() { this.level = 0; this.reset(); }
  reset() { this.peak = 0; this.heard = 0; this.since = performance.now(); this.samples = 0; }
  set(track) {
    this.stop?.(); this.stop = null; this.level = 0; this.reset(); this.on = !!track;
    if (!track || !("MediaStreamTrackProcessor" in window)) return;
    const copy = track.clone(), reader = new MediaStreamTrackProcessor({ track: copy }).readable.getReader();
    let going = true, buf = new Float32Array(0);
    this.stop = () => { going = false; reader.cancel().catch(() => {}); copy.stop(); };
    (async () => {
      while (going) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done) return;
        if (buf.length < value.numberOfFrames) buf = new Float32Array(value.numberOfFrames);
        const n = value.numberOfFrames;
        value.copyTo(buf, { planeIndex: 0, format: "f32-planar" }); value.close();
        let sum = 0, top = 0;
        for (let i = 0; i < n; i++) { const v = Math.abs(buf[i]); sum += v * v; if (v > top) top = v; }
        const rms = Math.sqrt(sum / n);
        this.samples += n; if (top > this.peak) this.peak = top;
        if (rms > 0.01) this.heard = performance.now();
        const lv = Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-6) + 55) / 45)); // -55 dB empty, -10 dB full
        this.level = lv > this.level ? lv : this.level * 0.86 + lv * 0.14;
      }
    })();
  }
  // Nothing at all is coming in: unplugged, muted at the switch, or the wrong one. A quiet room is not silent.
  get dead() { return !this.on || (this.peak < 0.0004 && performance.now() - this.since > 700); }
}
