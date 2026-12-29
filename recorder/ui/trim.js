// Cut the start and the end off, on a strip of pictures from the video.
import { h, icon, label, clock, toast, ask } from "./core.js";

export function trimmer({ video, save, undo, unload }) {
  let rec = null, open = false, a = 0, b = 0, dur = 0, stripFor = "", busy = false;
  const btn = (look, ic, text, onclick) => h("button", { type: "button", className: `btn ${look}`, onclick }, icon(ic), h("span", { className: "t" }, text));
  const said = h("span", { className: "dim num", role: "status" });
  const openBtn = btn("", "cut", "Trim the ends", () => { open = true; reset(); draw(rec); gripA.focus(); });
  const undoBtn = btn("quiet", "undo", "Undo trim", () => work(undoBtn, "Undoing", undo, "The whole video is back"));
  const saveBtn = btn("main", "check", "Save trim", () => work(saveBtn, "Trimming", (revision) => save(revision, Math.round(a), Math.round(b)), "Trimmed"));
  const stopBtn = btn("quiet", "close", "Cancel", () => { open = false; draw(rec); openBtn.focus(); });
  const strip = h("canvas", { width: 1200, height: 60 });
  const grip = (cls, name) => h("button", { type: "button", className: `grip ${cls}`, role: "slider", "aria-label": name, "aria-valuemin": "0" });
  const gripA = grip("a", "Start of the video"), gripB = grip("b", "End of the video");
  const s1 = h("div", { className: "shade", style: "left:0" }), s2 = h("div", { className: "shade", style: "right:0" }), box = h("div", { className: "keepbox" }), head = h("div", { className: "playhead" });
  const bar = h("div", { className: "strip" }, strip, s1, s2, box, gripA, gripB, head);
  const marks = h("div", { className: "marks" });
  const el = h("div", { className: "trim" }, h("div", { className: "trimhead" }, openBtn, undoBtn, said, h("span", { className: "grow" }), stopBtn, saveBtn), bar, marks);

  async function work(which, words, fn, done) {
    if (busy) return;
    const revision = rec.revision;
    if (rec.share?.state === "uploading") { toast("Wait for the upload to finish, then try again."); return; }
    if (rec.share && !await ask({
      heading: which === undoBtn ? "Put the entire video back online?" : "Replace the video at this link?",
      text: rec.share.off ? "The link will stay off." : "The earlier version stays online until the upload finishes. To hide it first, switch the link off in Link settings.",
      choices: [{ label: "Cancel", value: false, safe: true }, { label: "Replace video", value: true, look: "main" }],
    })) return;
    busy = true; const was = which.querySelector(".t").textContent;
    for (const x of [openBtn, undoBtn, saveBtn, stopBtn]) x.disabled = true;
    label(which, words); await unload();
    try { await fn(revision); open = false; toast(done); } catch (e) { toast(e.message, 7000); }
    busy = false; label(which, was);
    for (const x of [openBtn, undoBtn, saveBtn, stopBtn]) x.disabled = false;
    draw(rec); openBtn.focus();
  }
  function reset() { a = 0; b = dur; }
  const MIN = 500;
  function set(which, ms, look = true) {
    if (which === "a") a = Math.max(0, Math.min(ms, b - MIN)); else b = Math.min(dur, Math.max(ms, a + MIN));
    if (look) { video.pause(); video.currentTime = (which === "a" ? a : Math.max(a, b - 60)) / 1000; }
    paint();
  }
  function paint() {
    const p = (ms) => 100 * ms / dur + "%";
    s1.style.width = p(a); s2.style.width = p(dur - b);
    box.style.left = p(a); box.style.right = p(dur - b); gripA.style.left = p(a); gripB.style.left = p(b);
    for (const [g, v] of [[gripA, a], [gripB, b]]) { g.setAttribute("aria-valuemax", Math.round(dur)); g.setAttribute("aria-valuenow", Math.round(v)); g.setAttribute("aria-valuetext", clock(v)); }
    const cut = dur - (b - a);
    saveBtn.disabled = busy || cut < 100;
    said.textContent = !open ? "" : cut < 100 ? "Drag the two ends, or use the arrow keys." : `Keeps ${clock(a)} to ${clock(b)}, ${clock(b - a)} long`;
  }
  for (const [g, w] of [[gripA, "a"], [gripB, "b"]]) {
    let on = null;
    g.onpointerdown = (e) => { on = { r: bar.getBoundingClientRect(), off: (w === "a" ? a : b) / dur * bar.clientWidth - (e.clientX - bar.getBoundingClientRect().left) }; g.setPointerCapture(e.pointerId); };
    g.onpointermove = (e) => { if (on) set(w, (e.clientX - on.r.left + on.off) / on.r.width * dur); };
    g.onpointerup = g.onpointercancel = () => { on = null; };
    g.onkeydown = (e) => {
      const step = e.shiftKey ? 1000 : 100, v = w === "a" ? a : b;
      const to = { ArrowLeft: v - step, ArrowDown: v - step, ArrowRight: v + step, ArrowUp: v + step, PageDown: v - 5000, PageUp: v + 5000, Home: 0, End: dur }[e.key];
      if (to === undefined) return;
      e.preventDefault(); set(w, to);
    };
  }
  bar.onpointerdown = (e) => { if (e.target.closest(".grip")) return; const r = bar.getBoundingClientRect(); video.currentTime = (e.clientX - r.left) / r.width * dur / 1000; };
  video.addEventListener("timeupdate", () => {
    if (!open || busy) return;
    if (!video.paused && video.currentTime * 1000 >= b) { video.pause(); video.currentTime = a / 1000; }
  });
  (function follow() { if (open && dur) head.style.left = Math.min(100, 100000 * video.currentTime / dur) + "%"; requestAnimationFrame(follow); })();
  video.addEventListener("play", () => { if (open && (video.currentTime * 1000 >= b - 80 || video.currentTime * 1000 < a - 50)) video.currentTime = a / 1000; });

  // Twelve small pictures, taken by a second hidden player so the big one is left alone.
  async function pictures() {
    const key = rec.id + rec.sizeBytes;
    if (stripFor === key) return;
    stripFor = key;
    const c = strip.getContext("2d"), v = h("video", { muted: true, preload: "auto", src: `/media/${rec.id}/video.mp4?${rec.sizeBytes}` });
    const step = (ev) => new Promise((r) => { const t = setTimeout(r, 4000); v.addEventListener(ev, () => { clearTimeout(t); r(); }, { once: true }); });
    c.clearRect(0, 0, strip.width, strip.height);
    await step("loadeddata");
    const n = 12, w = strip.width / n;
    for (let i = 0; i < n && stripFor === key && open; i++) {
      const got = step("seeked"); v.currentTime = (i + 0.5) / n * (v.duration || dur / 1000); await got;
      const k = Math.max(w / (v.videoWidth || 1), strip.height / (v.videoHeight || 1)), vw = w / k, vh = strip.height / k;
      if (v.videoWidth) c.drawImage(v, (v.videoWidth - vw) / 2, (v.videoHeight - vh) / 2, vw, vh, i * w, 0, w, strip.height);
    }
    if (!open) stripFor = "";
    v.removeAttribute("src"); v.load();
  }
  function draw(r) {
    const next = r?.durationMs || 0;
    if (r && (rec?.id !== r.id || next !== dur)) { dur = next; reset(); }
    rec = r; el.hidden = !r;
    if (!r) return;
    openBtn.hidden = open; undoBtn.hidden = open || !r.trimmed; stopBtn.hidden = saveBtn.hidden = !open;
    bar.style.display = open ? "" : "none";
    paint();
    if (!open && r.trimmed) said.textContent = "Trimmed. The whole video is still saved.";
    if (open) pictures();
    marks.hidden = open || !r.markers.length;
    if (!marks.hidden) marks.replaceChildren(h("span", { className: "dim" }, "You redid a paragraph at"), ...r.markers.map((m) => h("button", { type: "button", className: "btn num", onclick: () => { video.currentTime = m / 1000; video.play().catch(() => {}); } }, clock(m))));
  }
  return { el, draw };
}
