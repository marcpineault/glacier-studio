// Teleprompter: pick or write a script, read it right under the lens, film it.
import { $, CFG, store, api, setupPage, title, toast, flashNext, ask, clock, label, h, icon, typing } from "./core.js";
import { Devices } from "./devices.js";
import { onTick, sleep } from "./ticker.js";
import { lens, setCamera, loadLens, draw as drawLens } from "./lens.js";
import { Recording } from "./recorder.js";
import { showSaving, guardLeaving, countIn } from "./saving.js";
import { follow, norm } from "./voice-match.js";
import { voiceCheck, voiceInstall, Listener } from "./voice.js";

setupPage("Teleprompter");
const q = new URLSearchParams(location.search), id = q.get("v");
const WPM = { min: 60, max: 260, step: 5 };
let wpm = Math.min(WPM.max, Math.max(WPM.min, +store.get("wpm", 140) || 140));
const readTime = (n) => { const s = Math.round(n / wpm * 60); return s < 60 ? `${Math.max(1, s)} sec` : `${Math.round(s / 60)} min`; };
const count = (t) => t.replace(/^\s*#{1,3}\s.*$/gm, "").replace(/\[[^\]\n]*\]/g, " ").split(/\s+/).filter((w) => norm(w)).length;
// Notes in square brackets are for the reader: shown, never read out, never counted.

if (q.has("edit") || q.has("new")) editor(q.get("edit"));
else if (id) stage(id);
else picker();

// ------------------------------------------------------------------ pick
async function picker() {
  $("picker").hidden = false;
  $("new").onclick = () => { location.href = "prompter.html?new"; };
  let all = [];
  const last = store.get("video", "");
  const row = (s) => h("li", {}, h("a", { className: "go", href: `prompter.html?v=${encodeURIComponent(s.id)}` }, h("span", { className: "nm" }, s.title), s.note && h("span", { className: "nt" }, s.note),
    h("span", { className: "ln num" }, `${s.words} words, ${readTime(s.words)}`)),
  s.source === "mine" && h("a", { className: "btn quiet", href: `prompter.html?edit=${encodeURIComponent(s.id)}`, "aria-label": `Edit ${s.title}` }, icon("pen"), "Edit"));
  function draw() {
    const f = $("find").value.trim().toLowerCase(), hit = (s) => !f || (s.title + " " + s.id).toLowerCase().includes(f);
    const mine = all.filter((s) => s.source === "mine"), others = all.filter((s) => s.source !== "mine"), again = !f && all.find((s) => s.id === last);
    const block = (name, list, empty) => [h("h3", {}, name), list.length ? h("ul", { className: "scripts" }, list.map(row)) : h("p", { className: "none" }, empty)];
    const parts = [];
    if (again) parts.push(...block("Carry on with", [again]));
    const m = mine.filter(hit), o = others.filter(hit);
    if (f && !m.length && !o.length) parts.push(h("p", { className: "none", style: "margin-top:1.6rem" }, "No script with that name. Try one word from the title."));
    else {
      const a = !f || m.length ? block("My scripts", m, "Nothing here yet. Press New script, then paste or type.") : [];
      const b = others.length && (!f || o.length) ? block(CFG.scriptsLabel, o, "") : [];
      parts.push(...(mine.length || !others.length ? [...a, ...b] : [...b, ...a]));
    }
    $("lists").replaceChildren(...parts);
  }
  $("find").oninput = draw;
  try { all = await api("GET", "/api/scripts"); draw(); }
  catch (e) { $("lists").replaceChildren(h("div", { className: "note bad" }, icon("warn"), h("div", {}, e.message, h("div", {}, h("button", { type: "button", className: "btn", onclick: () => location.reload() }, "Try again"))))); }
}

// ------------------------------------------------------------------ write
async function editor(sid) {
  $("editor").hidden = false;
  const T = $("edtitle"), X = $("edtext"), said = $("edsaid");
  let saved = null, timer = 0, busy = null;
  if (sid) {
    try {
      const s = await api("GET", `/api/scripts/${encodeURIComponent(sid)}`);
      if (s.source !== "mine") { location.replace(`prompter.html?v=${encodeURIComponent(sid)}`); return; }
      T.value = s.title; X.value = s.text;
    } catch (e) { flashNext(e.message); location.replace("prompter.html"); return; }
  }
  const now = () => JSON.stringify([T.value, X.value]);
  const name = () => T.value.trim() || X.value.trim().split("\n")[0].replace(/^#+\s*/, "").slice(0, 60) || "Untitled script";
  saved = now();
  const say = () => { const n = count(X.value); $("edcount").textContent = n ? `${n} words. About ${readTime(n)} at ${wpm} words a minute.` : "0 words"; $("eddel").hidden = !sid; $("eduse").disabled = !n; title(name()); };
  async function save() {
    clearTimeout(timer);
    if (busy) await busy;
    if (now() === saved || (!sid && !X.value.trim() && !T.value.trim())) return true;
    const mark = now(), body = { title: name(), text: X.value };
    busy = (async () => {
      try {
        if (sid) await api("PUT", `/api/scripts/${encodeURIComponent(sid)}`, body);
        else { sid = (await api("POST", "/api/scripts", body)).id; history.replaceState(null, "", `prompter.html?edit=${encodeURIComponent(sid)}`); }
        saved = mark; said.textContent = "Saved"; return true;
      } catch (e) { said.textContent = `Not saved yet. ${e.message}`; timer = setTimeout(save, 3000); return false; } finally { busy = null; }
    })();
    const ok = await busy; say(); return ok;
  }
  T.oninput = X.oninput = () => { say(); said.textContent = "Saving"; clearTimeout(timer); timer = setTimeout(save, 600); };
  $("eduse").onclick = async () => { if (await save()) location.href = `prompter.html?v=${encodeURIComponent(sid)}`; };
  $("eddel").onclick = async () => {
    if (!await ask({ heading: "Delete this script?", text: "It stays in the Deleted folder for 30 days, then it's gone.", choices: [{ label: "Keep it", value: false, safe: true }, { label: "Delete", value: true, look: "stop" }] })) return;
    clearTimeout(timer);
    try { await api("DELETE", `/api/scripts/${encodeURIComponent(sid)}`); saved = now(); flashNext("Script deleted"); location.href = "prompter.html"; } catch (e) { toast(e.message); }
  };
  addEventListener("beforeunload", (e) => { if (now() !== saved && X.value.trim()) { save(); e.preventDefault(); e.returnValue = ""; } });
  say(); (sid ? X : T).focus();
}

// ------------------------------------------------------------------ read and film
async function stage(sid) {
  document.body.classList.add("reading"); $("stage").hidden = false;
  let script;
  try { script = await api("GET", `/api/scripts/${encodeURIComponent(sid)}`); }
  catch (e) { flashNext(e.status === 404 ? "That script isn't here. Pick another one." : e.message); location.replace("prompter.html"); return; }
  store.set("video", sid); title(script.title);

  // ---- the words ----
  const W = [];       // { el, n: normalised, par }
  const parStart = []; // word index where each paragraph starts
  const box = $("text");
  for (const sec of script.sections) {
    if (sec.heading) box.append(h("p", { className: "hd" }, sec.heading));
    for (const par of sec.text.split(/\n+/)) {
      if (!par.trim()) continue;
      const p = h("p");
      parStart.push(W.length);
      for (const bit of par.split(/(\[[^\]]*\])/)) {
        if (/^\[.*\]$/.test(bit)) { p.append(h("span", { className: "aside" }, bit.slice(1, -1).replace(/^[A-Z]{2,}:\s*/, "")), " "); continue; }
        for (const w of bit.split(/\s+/)) if (w) { const el = h("span", { className: "w" }, w); p.append(el, " "); W.push({ el, n: norm(w) }); }
      }
      if (parStart.at(-1) === W.length) parStart.pop(); // only a note
      box.append(p);
    }
  }
  box.append(h("p", { className: "fin" }, W.length ? "That's the end. Press R to stop." : "This script has no words to read yet."));
  const N = W.length;

  let fs = Math.min(84, Math.max(24, +store.get("fs4", 40) || 40)), cols = Math.min(12, Math.max(4, +store.get("cols", 7) || 7));
  let voice = null, voiceOn = false;
  let lines = [], pos = 0, y = 0, rolling = false, hold = 0, lit = -1;
  const guide = () => Math.round(Math.max(34, innerHeight * 0.075)); // top of the current line: as close to the lens as it gets
  function layout() {
    box.style.setProperty("--fs", fs + "px"); box.style.setProperty("--cols", cols);
    $("stage").style.setProperty("--fs", fs + "px"); $("stage").style.setProperty("--cols", cols); $("stage").style.setProperty("--guide", guide() + "px");
    for (const l of lines) for (let i = l.a; i < l.b; i++) W[i].el.className = "w";
    lines = []; lit = -1;
    for (let i = 0; i < N; i++) { const top = W[i].el.offsetTop, l = lines.at(-1); if (l && Math.abs(l.top - top) < fs * 0.5) l.b = i + 1; else lines.push({ top, a: i, b: i + 1 }); }
    $("fs").value = fs; $("wide").value = cols; $("widesay").textContent = `about ${cols} words`;
  }
  const lineOf = (p) => { let lo = 0, hi = lines.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lines[m].a <= p) lo = m; else hi = m - 1; } return lo; };
  function target() {
    if (!lines.length) return 0;
    const i = lineOf(Math.min(pos, N - 1)), l = lines[i], nx = lines[i + 1];
    const f = Math.min(1, Math.max(0, (pos - l.a) / (l.b - l.a)));
    // The line stays put while it is read and slides up over its last part, so the eyes stay near the lens.
    const step = listening() ? Math.max(0, (f - 0.7) / 0.3) : f;
    return l.top + (nx ? (nx.top - l.top) * step : 0) - (listening() ? 0 : fs * 0.45);
  }
  function light() {
    const i = lines.length ? lineOf(Math.min(pos, N - 1)) : -1;
    if (i === lit) return;
    const paint = (k, c) => { const l = lines[k]; if (l) for (let j = l.a; j < l.b; j++) W[j].el.className = c; };
    if (lit >= 0) { paint(lit, "w"); paint(lit + 1, "w"); }
    paint(i + 1, "w nx"); paint(i, "w on"); lit = i;
  }
  let was = performance.now();
  function frame(t) {
    const dt = Math.min(0.1, (t - was) / 1000); was = t;
    if (rolling && !listening() && t > hold) { pos = Math.min(N, pos + wpm / 60 * dt); if (pos >= N) { rolling = false; controls(); } }
    const to = target();
    y = Math.abs(to - y) < 0.05 ? to : y + (to - y) * (1 - Math.exp(-dt * (listening() ? 5 : 9)));
    box.style.transform = `translateY(${(guide() - y).toFixed(2)}px)`;
    light();
    requestAnimationFrame(frame);
  }
  const go = (p, snap) => { pos = Math.min(N, Math.max(0, p)); if (snap) y = target(); };
  const byLine = (n) => { if (lines.length) { voice?.forget(); go(lines[Math.min(lines.length - 1, Math.max(0, lineOf(Math.min(pos, N - 1)) + n))].a); } };
  const parOf = (p) => { let k = 0; while (k + 1 < parStart.length && parStart[k + 1] <= p) k++; return k; };

  // ---- words that show for a moment ----
  let flashT = 0;
  function flash(text, ms = 2200) { clearTimeout(flashT); $("flash").textContent = text; $("flash").hidden = false; flashT = setTimeout(() => { $("flash").hidden = true; }, ms); }

  // ---- camera, microphone, blur ----
  const dev = new Devices({
    video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
    audio: { echoCancellation: false, autoGainControl: false, noiseSuppression: true },
  }, changed);
  dev.camOn = true; // no camera, no film
  dev.selects($("camsel"), $("micsel"));
  let starting = false, shown = null, selfOn = store.get("hideCam", "0") !== "1", filming = false, rec = null;
  async function changed(lost) {
    if (lost && filming) { rec.broke = true; flash(`${dev[lost + "Error"]} The recording stopped.`, 6000); stop(); return; }
    if (dev.cam !== shown) { shown = dev.cam; await setCamera(dev.cam); }
    preview();
    const err = dev.camError || dev.micError;
    $("camsay").hidden = !err;
    if (err) $("camsay").replaceChildren(h("div", {}, err), h("button", { type: "button", className: "btn", onclick: () => (dev.camError ? dev.openCam() : dev.openMic()) }, icon("again"), "Try again"));
    $("self").hidden = !selfOn && !err;
    $("rec").disabled = !dev.cam;
  }
  function preview() {
    const v = $("cam");
    if (lens.ready) drawLens();
    const want = lens.ready ? lens.stream : dev.cam;
    if (v.srcObject !== want) { v.srcObject = want; v.play?.().catch(() => {}); }
  }
  lens.mode = ["lens", "deep", "blue", "off"].includes(store.get("pblur2", "lens")) ? store.get("pblur2", "lens") : "lens";
  $("blursel").value = lens.mode;
  $("blursel").onchange = () => { lens.mode = $("blursel").value; store.set("pblur2", lens.mode); preview(); loadLens(); };
  lens.onchange = () => {
    if (lens.broken && filming) { rec.broke = true; stop(); return; }
    if (lens.broken) { $("blursel").value = "off"; $("blursel").disabled = true; toast("Blur doesn't work on this computer, so your room shows as it is."); }
    if (!filming) preview();
  };

  // ---- follow my voice ----
  const listening = () => voiceOn && !!voice;
  function listen() {
    voice = new Listener({
      lang: voice?.lang || voiceLang, track: () => dev.mic?.getAudioTracks()[0],
      onwords: (list) => { if (!rolling) return; if (performance.now() < hold) return; const p = follow(script_words, Math.floor(pos), list); if (p !== Math.floor(pos)) go(p); },
      onoff: (why) => { voiceOn = false; voice = null; $("voice").checked = false; controls(); flash(why, 6000); },
    });
    voice.start();
  }
  const script_words = W.map((w) => w.n);
  let voiceLang = null, checking = false;
  async function setVoice(on, quiet) {
    if (checking) { $("voice").checked = voiceOn; return; }
    if (!on) { voice?.stop(); voice = null; voiceOn = false; if (!quiet) store.set("voice", "0"); controls(); if (!quiet) flash("Steady scroll"); return; }
    checking = true; controls();
    try {
      let c = await voiceCheck();
      if (c.state === "get" && !quiet) {
        flash("Getting Chrome's speech pack. This happens once.", 180000);
        if (await voiceInstall(c.lang)) c = await voiceCheck(); else c = { state: "no", why: "The speech pack didn't download. Check your internet, then try again." };
      }
      if (c.state !== "ready") { if (!quiet) flash(c.why, 7000); voiceOn = false; return; }
      if (!dev.mic) { if (!quiet) flash("Your microphone isn't on, so it can't follow you."); return; }
      voiceLang = c.lang; voiceOn = true; store.set("voice", "1"); listen();
      if (!quiet && voiceOn) flash("Following your voice. Press V for steady scroll.");
    } finally { checking = false; controls(); }
  }
  $("voice").onchange = () => setVoice($("voice").checked);

  // ---- controls ----
  function controls() {
    label($("roll"), rolling ? "Pause words" : listening() ? "Follow" : "Scroll", rolling ? "pause" : "play");
    $("wpm").textContent = wpm; $("voice").checked = voiceOn; $("voice").disabled = checking;
    $("speedbox").classList.toggle("off", listening());
    document.body.classList.toggle("rolling", filming);
  }
  function roll(on = !rolling) { if (on && pos >= N) go(0); rolling = on; hold = 0; controls(); }
  function speed(d) { wpm = Math.min(WPM.max, Math.max(WPM.min, wpm + d)); store.set("wpm", wpm); controls(); if (filming || listening()) flash(`${wpm} words a minute`, 900); }
  function size(d) { const keep = pos; fs = Math.min(84, Math.max(24, fs + d)); store.set("fs4", fs); layout(); go(keep, true); }
  function redo() { // back to the start of this paragraph; from its first words, the one before
    if (!N) return;
    let k = parOf(Math.min(pos, N - 1));
    if (pos - parStart[k] < 3 && k > 0) k--;
    voice?.forget(); go(parStart[k]);
    hold = performance.now() + 1200; // a breath before the words move again
    if (filming) { rec.mark(); rolling = true; }
    controls();
    flash(`${filming ? "Redo marked. " : ""}Start again from: “${W.slice(parStart[k], parStart[k] + 4).map((w) => w.el.textContent).join(" ")}…”`, 2600);
  }
  const top = () => { voice?.forget(); go(0); hold = performance.now() + 600; };

  async function start() {
    if (filming || starting || !dev.cam) return;
    starting = true; settings(false);
    try {
      if (!dev.mic || dev.meter.dead) {
        const go2 = await ask({ heading: "We can't hear you", text: "Your microphone is silent. Check its mute switch, or pick another one in Settings.", choices: [{ label: "Fix it first", value: false, safe: true }, { label: "Film without sound", value: true }] });
        if (!go2) { if (go2 === false) settings(true); return; }
      }
      const blurred = lens.mode !== "off";
      if (blurred && !lens.ready) { flash("Getting the blur ready", 8000); await loadLens(); $("flash").hidden = true; }
      const mic = dev.mic;
      if (!await countIn(sleep)) return;
      if (!dev.cam || mic !== dev.mic) { toast("Check your camera and microphone, then try again."); return; }
      if (blurred && !lens.ready) { toast("Blur is unavailable. Check the preview before you try again."); return; }
      const canvas = lens.ready;
      const video = canvas ? [lens.track] : dev.cam.getVideoTracks();
      rec = new Recording({
        stream: new MediaStream([...video, ...(dev.mic ? dev.mic.getAudioTracks() : [])]), kind: "take", title: script.title, script: sid,
        videoBits: 12_000_000, audioBits: 192_000,
        onchange: (r) => { if (r.broke && filming) stop(); if (filming) link(r.link); },
      });
      rec.start(); filming = true;
      for (const id of ["blursel", "camsel", "micsel"]) $(id).disabled = true;
      roll(true); hold = performance.now() + 500; controls();
      if (document.activeElement !== document.body) document.activeElement.blur(); // Space must reach the page, not a button
    } catch (e) { toast("The camera didn't start recording. Please try again."); rec = null; }
    finally { starting = false; }
  }
  const link = (l) => { if (l === "full") flash("Still filming. Disk full. Keep this window open and free some space.", 600000); else if (l === "down") flash(`Still filming. ${CFG.appName} isn't answering, so keep this window open.`, 600000); else if ($("flash").textContent.startsWith("Still filming")) $("flash").hidden = true; };
  async function stop() {
    if (!filming) return;
    filming = false; rolling = false; voice?.stop(); voice = null; controls();
    const saving = showSaving(rec); await rec.ended;
    dev.drop("cam"); dev.drop("mic");
    await saving;
  }
  guardLeaving(() => rec);

  function settings(on) { $("set").hidden = !on; $("setbtn").setAttribute("aria-expanded", on); if (on) $("camsel").focus(); }
  $("setbtn").onclick = (e) => { e.stopPropagation(); settings($("set").hidden); };
  $("setdone").onclick = () => { settings(false); $("setbtn").focus(); };
  document.addEventListener("pointerdown", (e) => { if (!$("set").hidden && !e.target.closest("#set, #setbtn")) settings(false); });
  $("rec").onclick = start; $("stopbtn").onclick = stop;
  $("roll").onclick = () => roll(); $("redo").onclick = redo;
  $("slow").onclick = () => speed(-WPM.step); $("fast").onclick = () => speed(WPM.step);
  $("fs").oninput = () => size(+$("fs").value - fs);
  $("wide").oninput = () => { const keep = pos; cols = +$("wide").value; store.set("cols", cols); layout(); go(keep, true); };
  $("selfon").checked = selfOn;
  $("selfon").onchange = () => { selfOn = $("selfon").checked; store.set("hideCam", selfOn ? "0" : "1"); $("self").hidden = !selfOn; };
  // A button keeps the keyboard after a click, and then Space would press it again instead of moving the words.
  $("bar").addEventListener("click", (e) => { if (e.detail > 0) e.target.closest("button, input")?.blur(); });

  addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open], .cover")) return;
    const k = e.key, el = e.target;
    if (k === "Escape") { if (!$("set").hidden) { settings(false); $("setbtn").focus(); } return; }
    if (typing(el) || el.type === "range") return;
    if ((k === " " || k === "Enter") && el.closest?.("button, a, input")) return; // a button reached with Tab
    const once = { r: () => (filming ? stop() : start()), t: top, b: redo, Backspace: redo, v: () => setVoice(!voiceOn), " ": () => roll(), PageDown: () => roll(), PageUp: redo, ".": redo };
    const many = { ArrowUp: () => speed(WPM.step), ArrowDown: () => speed(-WPM.step), ArrowRight: () => byLine(1), ArrowLeft: () => byLine(-1), "+": () => size(2), "=": () => size(2), "-": () => size(-2) };
    const key = k.length === 1 ? k.toLowerCase() : k, fn = many[key] || (!e.repeat && once[key]);
    if (many[key] || once[key]) e.preventDefault();
    if (fn) fn();
  });
  $("reader").addEventListener("wheel", (e) => { if (lines.length) byLine(Math.sign(e.deltaY)); }, { passive: true });
  addEventListener("resize", () => { const keep = pos; layout(); go(keep, true); });
  onTick(() => { $("lv").style.setProperty("--lv", dev.meter.level.toFixed(2)); if (filming) { const t = clock(Math.floor(rec.ms / 1000) * 1000); if ($("clockt").textContent !== t) $("clockt").textContent = t; } });

  await document.fonts.ready;
  layout(); go(0, true); controls(); requestAnimationFrame(frame);
  await dev.open();
  loadLens();
  if (store.get("voice", "0") === "1") setVoice(true, true);
}
