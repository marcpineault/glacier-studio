// Record my screen: screen or window, a round face, and the microphone, into one video.
import { $, CFG, store, setupPage, title, toast, clock, label, h, icon, typing } from "./core.js";
import { Devices } from "./devices.js";
import { onTick, sleep, FPS } from "./ticker.js";
import { faceTile, loadBlur, blur } from "./face.js";
import { Recording } from "./recorder.js";
import { showSaving, guardLeaving, countIn } from "./saving.js";
import { canFloat, openPanel, isSmallWindow } from "./pip.js";

setupPage("Record my screen");
const MAX_W = 1920, MAX_H = 1080;
const canvas = $("out"), ctx = canvas.getContext("2d", { alpha: false });
const camEl = document.createElement("video"), scrEl = document.createElement("video");
for (const v of [camEl, scrEl]) { v.muted = true; v.playsInline = true; }
const css = getComputedStyle(document.documentElement);
const ACCENT = css.getPropertyValue("--accent").trim(), BASE = css.getPropertyValue("--base").trim();

let phase = "setup";           // setup, picking, count, live, saving
let shared = null, whole = false, rec = null, panel = null, outTrack = null, asking = false;
let audio = null;              // { ctx, dest, mic } while recording
// The face: centre as a fraction of the picture, so it stays put whatever the screen size.
let bub = store.json("bubble", { x: 0.9, y: 0.82 });
const opt = { size: +store.get("size", 24), mirror: store.get("mirror", "1") === "1" };
blur.on = store.get("blur", "1") === "1";

// ---- the picture ----
function draw() {
  const W = canvas.width, H = canvas.height;
  if (shared && scrEl.videoWidth) {
    const vw = scrEl.videoWidth, vh = scrEl.videoHeight, k = Math.min(W / vw, H / vh), w = vw * k, hh = vh * k;
    if (w < W - 1 || hh < H - 1) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H); } // the window was resized: keep its shape
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(scrEl, (W - w) / 2, (H - hh) / 2, w, hh);
  } else { ctx.fillStyle = BASE; ctx.fillRect(0, 0, W, H); }
  const seen = dev.cam && camEl.videoWidth ? faceTile(camEl) : null;
  if (seen) faceBubble(seen, W, H);
  if (panel?.open) panel.face(seen, opt.mirror);
  if (outTrack?.requestFrame) outTrack.requestFrame();
}
function faceBubble(tile, W, H) {
  const r = H * opt.size / 200, cx = bub.x * W, cy = bub.y * H;
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
  if (opt.mirror) { ctx.translate(cx * 2, 0); ctx.scale(-1, 1); }
  ctx.drawImage(tile, cx - r, cy - r, r * 2, r * 2);
  ctx.restore();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.lineWidth = Math.max(3, r * 0.04); ctx.strokeStyle = ACCENT; ctx.stroke();
}
function fitCanvas() {
  const w = scrEl.videoWidth || 1920, hh = scrEl.videoHeight || 1080, k = Math.min(1, MAX_W / w, MAX_H / hh);
  size(Math.round(w * k / 2) * 2, Math.round(hh * k / 2) * 2);
}
function size(w, hh) { canvas.width = w; canvas.height = hh; $("frame").style.setProperty("--ar", w / hh); placeHandle(); }

// ---- the face: drag, arrow keys, corners ----
const spots = () => { // the four corners, with an even margin
  const a = canvas.height / canvas.width, r = opt.size / 200, m = 0.035;
  const x = (r + m) * a, y = r + m;
  return [{ x, y }, { x: 1 - x, y }, { x, y: 1 - y }, { x: 1 - x, y: 1 - y }];
};
function placeHandle() {
  const b = $("bubble");
  b.hidden = !(dev.cam && phase === "setup" || phase === "live" && dev.cam);
  b.style.left = bub.x * 100 + "%"; b.style.top = bub.y * 100 + "%";
  b.style.height = opt.size + "%"; b.style.aspectRatio = "1";
}
function moveFace(p) { bub = p; store.set("bubble", JSON.stringify(bub)); placeHandle(); }
const near = (p) => spots().map((s) => ({ s, d: Math.hypot(s.x - p.x, (s.y - p.y) * canvas.height / canvas.width) })).sort((a, b) => a.d - b.d)[0];
let drag = null;
$("bubble").onpointerdown = (e) => { const r = canvas.getBoundingClientRect(); drag = { r, dx: bub.x - (e.clientX - r.left) / r.width, dy: bub.y - (e.clientY - r.top) / r.height }; $("bubble").setPointerCapture(e.pointerId); };
$("bubble").onpointermove = (e) => {
  if (!drag) return;
  const { r } = drag, in01 = (v) => Math.min(1, Math.max(0, v));
  bub = { x: in01((e.clientX - r.left) / r.width + drag.dx), y: in01((e.clientY - r.top) / r.height + drag.dy) };
  placeHandle();
};
$("bubble").onpointerup = $("bubble").onpointercancel = () => { if (!drag) return; drag = null; const n = near(bub); moveFace(n.d < 0.13 ? n.s : bub); };
$("bubble").onkeydown = (e) => {
  const c = near(bub).s, right = c.x > 0.5, low = c.y > 0.5, s = spots();
  const to = { ArrowLeft: [false, low], ArrowRight: [true, low], ArrowUp: [right, false], ArrowDown: [right, true] }[e.key];
  if (!to) return;
  e.preventDefault(); moveFace(s[(to[1] ? 2 : 0) + (to[0] ? 1 : 0)]);
};

// ---- camera and microphone ----
const dev = new Devices({
  video: { width: { ideal: 1280 }, height: { ideal: 720 } },
  audio: { echoCancellation: true, noiseSuppression: true },
}, devicesChanged);
dev.selects($("camsel"), $("micsel"));
let shownCam = null;
async function devicesChanged(lost) {
  if (dev.cam !== shownCam) { shownCam = dev.cam; camEl.srcObject = dev.cam; if (dev.cam) camEl.play().catch(() => {}); }
  $("camon").checked = dev.camOn; $("camsel").hidden = !dev.camOn;
  placeHandle(); notice();
  if (audio) plugMic();
  if (lost && phase === "live") {
    rec.broke = true;
    toast(dev[lost + "Error"] + " Saving what was recorded.");
    finish();
  }
}
function notice() {
  const box = $("say"), list = [];
  if (dev.camOn && dev.camError) list.push([dev.camError + " You can also record without your face.", "camera", () => dev.openCam()]);
  if (dev.micError) list.push([dev.micError, "mic", () => dev.openMic()]);
  box.hidden = !list.length;
  box.replaceChildren(...list.map(([t, ic, fn]) => h("div", { className: "note warn", style: "margin-bottom:.6rem" }, icon(ic), h("div", {}, h("div", {}, t), h("button", { type: "button", className: "btn", onclick: fn }, "Try again")))));
}
$("camon").onchange = () => dev.setCamOn($("camon").checked);
$("size").value = opt.size;
$("size").oninput = () => { const n = near(bub), corner = n.d < 0.02; opt.size = +$("size").value; store.set("size", opt.size); moveFace(corner ? near(bub).s : bub); };
$("mirror").checked = opt.mirror;
$("mirror").onchange = () => { opt.mirror = $("mirror").checked; store.set("mirror", opt.mirror ? "1" : "0"); };
$("blur").checked = blur.on;
$("blur").onchange = () => { blur.on = $("blur").checked; store.set("blur", blur.on ? "1" : "0"); if (blur.on) loadBlur(); };
blur.onfail = () => {
  $("blur").checked = false; $("blur").disabled = true;
  if (phase === "live" && dev.cam) { rec.broke = true; finish(); return; }
  toast("Blur doesn't work on this computer, so your room shows as it is.");
};
$("notes").value = store.get("notes", "");
$("notes").oninput = () => store.set("notes", $("notes").value);
$("noteopt").open = !!$("notes").value;
$("name").value = new URLSearchParams(location.search).get("title") || "";

// ---- starting ----
async function begin() {
  if (phase !== "setup") return;
  if (!(await micReady())) return;
  phase = "picking"; $("rec").disabled = true;
  // The small window has to open before Chrome's "what to share" box. The other way round, or both at once, one of them
  // is refused, because each needs its own fresh click.
  if (canFloat) {
    try {
      panel = await openPanel({
        notes: $("notes").value.trim(), onpause: pause, onagain: () => askAgain(true), onyes: startOver, onno: () => askAgain(false),
        onstop: () => { window.focus(); finish(); }, onclose: () => { panel = null; placeHandle(); },
      });
    } catch { panel = null; }
  }
  try {
    shared = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: FPS, cursor: "always" }, audio: true, selfBrowserSurface: "exclude", surfaceSwitching: "exclude", systemAudio: "exclude" });
  } catch (err) {
    back(err.name === "NotAllowedError" ? "Nothing was shared, so nothing was recorded." : "Chrome couldn't share your screen. Please try again.");
    return;
  }
  const track = shared.getVideoTracks()[0];
  track.contentHint = "detail";
  track.addEventListener("ended", () => { if (phase === "live") finish(); }); // Chrome's own "Stop sharing" button
  scrEl.srcObject = shared; await scrEl.play().catch(() => {});
  // A whole screen would record the floating window, so it closes. A tab or one window can't include it, unless the
  // floating window itself was picked: then stop before anything is recorded.
  const surface = track.getSettings().displaySurface;
  whole = surface === "monitor";
  if (surface === "window" && panel?.open && isSmallWindow(scrEl, panel.win)) {
    back("That was Studio's own small window. Press Record again and pick the window you want to show.");
    return;
  }
  if (surface !== "browser" && surface !== "window") { panel?.close(); panel = null; }
  fitCanvas();
  $("empty").hidden = true;
  await countThenRecord();
}
async function countThenRecord() {
  const cam = dev.cam, mic = dev.mic, blurred = blur.on;
  phase = "count"; document.body.classList.add("live");
  $("mirrorless").hidden = !whole; $("live").hidden = true;
  placeHandle(); feedAudio();
  const ok = await countIn(sleep, (n) => panel?.count(n), () => shared.getVideoTracks()[0].readyState === "ended");
  panel?.count(0);
  if (!ok) { back("Stopped before it began. Nothing was recorded."); return; }
  if (cam !== dev.cam || mic !== dev.mic || (blurred && !blur.on)) {
    back("Your devices or blur changed. Check the preview, then try again."); return;
  }
  try { record(); }
  catch { back("Chrome couldn't start the recorder. Check your devices and try again."); }
}
function record() {
  fitCanvas(); // Chrome adds its "sharing" bar to a shared tab, which makes the page a little shorter
  const vid = canvas.captureStream(0);
  outTrack = vid.getVideoTracks()[0]; outTrack.contentHint = "detail";
  rec = new Recording({
    stream: new MediaStream([outTrack, ...audio.dest.stream.getAudioTracks()]), kind: "screen", title: $("name").value.trim(),
    videoBits: 5_000_000, audioBits: 160_000, onchange: () => { if (rec?.broke && phase === "live") finish(); },
  });
  rec.start(); phase = "live"; asking = false; quietFrom = performance.now();
  $("live").hidden = false; placeHandle(); show();
  $("stop").focus({ preventScroll: true });
}
// The microphone, plus the shared tab's own sound when Chrome offers it.
function feedAudio() {
  if (audio) return;
  const c = new AudioContext({ sampleRate: 48000 });
  c.resume().catch(() => {});
  const dest = c.createMediaStreamDestination(), bus = new DelayNode(c, { delayTime: 0.05 });
  bus.connect(dest); // the picture takes about 50 ms longer to get here than the sound (measured), so the sound waits for it
  audio = { ctx: c, dest, bus, mic: null, from: null };
  if (shared.getAudioTracks().length) c.createMediaStreamSource(new MediaStream(shared.getAudioTracks())).connect(bus);
  plugMic();
}
function plugMic() {
  if (audio.from === dev.mic) return;
  audio.mic?.disconnect(); audio.mic = null; audio.from = dev.mic;
  if (dev.mic) { audio.mic = audio.ctx.createMediaStreamSource(dev.mic); audio.mic.connect(audio.bus); }
}

// ---- a silent microphone is caught before the recording, not after ----
async function micReady() {
  const m = dev.meter;
  if (m.on && performance.now() - m.since < 750) await sleep(760);
  if (!m.dead) return true;
  return new Promise((done) => {
    let heard = false;
    const lv = h("i"), text = h("p", { className: "dim" }), pick = $("micsel").cloneNode(true);
    pick.id = "mic2"; pick.value = $("micsel").value; pick.onchange = () => { $("micsel").value = pick.value; dev.pick("audio", pick.value); };
    // Record has to be pressed again here: Chrome only opens its share box right after a click.
    const end = (v) => { off(); d.close(); done(v); };
    const go = h("button", { type: "button", className: "btn", onclick: () => end(true) }, "Record without sound");
    const d = h("dialog", { "aria-labelledby": "mich" }, h("h2", { id: "mich" }, "We can't hear you"), text,
      h("div", { className: "field", style: "margin-top:1rem" }, h("label", { htmlFor: "mic2" }, "Microphone"), pick, h("div", { className: "meter" }, lv)),
      h("div", { className: "row" }, go, h("button", { type: "button", className: "btn quiet", onclick: () => end(false) }, "Go back")));
    text.textContent = "Your microphone is silent. Check its mute switch, or pick another one, then say something.";
    d.addEventListener("cancel", () => { off(); done(false); }); d.addEventListener("close", () => d.remove());
    const off = onTick(() => {
      lv.style.setProperty("--lv", m.level.toFixed(2));
      if (heard || m.dead || !m.heard) return;
      heard = true; d.querySelector("h2").textContent = "Now we can hear you"; text.textContent = "You're ready.";
      label(go, "Record"); go.classList.add("main"); go.focus();
    });
    document.body.append(d); d.showModal();
  });
}

// ---- while recording ----
function pause() { if (phase !== "live" || asking) return; if (rec.state === "recording") rec.pause(); else rec.resume(); show(); }
let wasPaused = false;
function askAgain(on) {
  if (phase !== "live" || asking === on) return;
  if (on) { wasPaused = rec.state === "paused"; rec.pause(); } else if (!wasPaused) rec.resume();
  asking = on; show();
  if (on) $("no").focus(); else $("again").focus();
}
async function startOver() {
  if (phase !== "live") return;
  asking = false; document.body.classList.remove("paused");
  rec.drop(); rec = null; outTrack = null;
  await countThenRecord();
}
let quietFrom = 0;
function words() {
  const quiet = dev.meter.heard ? performance.now() - Math.max(dev.meter.heard, quietFrom) : performance.now() - quietFrom;
  if (asking) return ["Throw this away and start again?", false];
  if (rec.link === "full") return ["Disk full. Keep this window open and free some space.", true];
  if (rec.link === "down") return [`Still recording. ${CFG.appName} isn't answering, so keep this window open.`, true];
  if (!dev.mic) return ["No microphone. This has no sound.", true];
  if (rec.state === "paused") return ["Paused", false];
  if (dev.meter.dead || (!dev.meter.heard && quiet > 9000)) return ["We can't hear you. Check your microphone.", true];
  return [panel ? "Recording" : "You can leave this window. It keeps recording.", false];
}
let last = 0;
function show(force = true) {
  if (!force && performance.now() - last < 90) return; // about ten times a second is plenty for words and bars
  last = performance.now();
  const lv = dev.meter.level;
  if (phase === "setup") {
    $("lv").style.setProperty("--lv", lv.toFixed(2));
    const t = dev.meter.heard ? "We can hear you." : dev.meter.on ? "Say something. The bar moves when it hears you." : "";
    if ($("micsay").textContent !== t) $("micsay").textContent = t;
    return;
  }
  if (phase !== "live") return;
  const paused = rec.state === "paused", [say, warn] = words(), t = clock(Math.floor(rec.ms / 1000) * 1000);
  if ($("time").textContent !== t) { $("time").textContent = t; title(`${paused ? "Paused" : "Recording"} ${t}`); }
  $("lv2").style.setProperty("--lv", lv.toFixed(2));
  if ($("livesay").textContent !== say) $("livesay").textContent = say;
  $("livesay").classList.toggle("warn", warn);
  document.body.classList.toggle("paused", paused);
  document.querySelector(".acts").hidden = asking; $("sure").hidden = !asking;
  label($("pause"), paused ? "Resume" : "Pause", paused ? "play" : "pause");
  if (panel?.open) panel.show({ ms: Math.floor(rec.ms / 1000) * 1000, level: lv, paused, asking, live: true, say, warn });
}
onTick(() => { draw(); show(false); });

function letGo() {
  shared?.getTracks().forEach((t) => t.stop()); shared = null; scrEl.srcObject = null; outTrack = null;
  panel?.close(); panel = null;
  audio?.ctx.close(); audio = null;
}
function back(msg) {
  letGo(); phase = "setup"; asking = false; rec = null;
  document.body.classList.remove("live", "paused");
  $("rec").disabled = false; $("live").hidden = true; $("mirrorless").hidden = true; $("empty").hidden = false;
  size(1920, 1080); title("Record my screen");
  if (msg) toast(msg);
}
async function finish() {
  if (phase !== "live") return;
  phase = "saving"; asking = false; title("Saving");
  const saving = showSaving(rec);
  await rec.ended; letGo();
  dev.drop("cam"); dev.drop("mic");
  await saving;
}
guardLeaving(() => rec);

// ---- buttons and keys ----
$("rec").onclick = begin; $("stop").onclick = finish; $("pause").onclick = pause;
$("again").onclick = () => askAgain(true); $("no").onclick = () => askAgain(false); $("yes").onclick = startOver;
addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey || e.repeat || typing(e.target) || document.querySelector("dialog[open]")) return;
  const k = e.key.toLowerCase();
  if (k === "r") { if (phase === "setup") begin(); else finish(); }
  else if (k === "p") pause();
  else if (k === "escape" && asking) askAgain(false);
  else return;
  e.preventDefault();
});

size(1920, 1080);
if (navigator.mediaDevices?.getDisplayMedia) { await dev.open(); if (blur.on) loadBlur(); }
else { $("rec").disabled = true; toast("Please open this in Google Chrome on a computer.", 20000); }
