// One video: watch it, name it, send it, trim it.
import { CFG, api, store, h, icon, label, title as pageTitle, toast, flashNext, ask, clock, lengthWords, when, onDay, cap, escapeHtml, typing, DOWN } from "./core.js";
import { fileName } from "./recorder.js";
import { trimmer } from "./trim.js";

export async function review(id, root) {
  const path = `/api/recordings/${encodeURIComponent(id)}`;
  const fresh = new URLSearchParams(location.search).get("new") === "1";
  let rec = null, connected = true, timer = 0, sig = "", src = "";
  const btn = (look, ic, text, onclick, more) => h("button", { type: "button", className: `btn ${look}`, onclick, ...more }, icon(ic), h("span", { className: "t" }, text));
  // Every button goes through here: one press at a time, and a plain sentence when something goes wrong.
  const run = (b, words, fn) => async () => {
    if (b().getAttribute("aria-disabled") === "true") return;
    const el = b(), was = el.querySelector(".t").textContent;
    el.setAttribute("aria-disabled", "true"); if (words) label(el, words);
    try { await fn(); } catch (err) { toast(err.message, 7000); }
    el.removeAttribute("aria-disabled"); poll(); if (words && el.querySelector(".t").textContent === words) label(el, was);
  };

  // A button answers for a moment ("Link copied"), then goes back to what it does.
  const said = (b, words) => { b.saying = true; label(b, words, "check"); setTimeout(() => { b.saying = false; sig = ""; if (rec) draw(); }, 2600); };

  // ---- left: the video ----
  const video = h("video", { controls: true, playsInline: true, preload: "metadata" });
  const msg = h("div", { className: "msg" }), player = h("div", { className: "player" }, video, msg);
  const trim = trimmer({ video, unload, save: (revision, startMs, endMs) => change(api("POST", `${path}/trim`, { revision, startMs, endMs })), undo: (revision) => change(api("POST", `${path}/untrim`, { revision })) });
  const notes = h("div", { className: "stack" });
  const watch = h("div", { className: "watch" }, notes, player, trim.el);

  // ---- right: what to do with it ----
  const nameIn = h("textarea", { rows: 1, maxLength: 200, "aria-label": "Title", spellcheck: false });
  const meta = h("p", { className: "dim" });
  const main = h("div", { className: "stack", id: "mainact" }), share = h("div", { className: "stack" });
  const settings = linkSettings();
  const saveCopy = h("a", { className: "btn", download: "" }, icon("save"), "Save a copy");
  const folder = btn("", "folder", "Show file", () => api("POST", `${path}/reveal`).catch((e) => toast(e.message)));
  const again = h("a", { className: "btn" }, icon("again"), "Record again");
  const del = btn("danger", "bin", "Delete", remove);
  const more = h("div", { className: "pair" }, again, saveCopy, folder, del);
  const rail = h("aside", { className: "rail", "aria-label": "What to do with this video" }, h("div", { className: "titlebox" }, nameIn, meta), main, share, settings.el, h("hr"), more);
  root.append(watch, rail);
  document.getElementById("topend").append(h("a", { className: "btn quiet", href: "./" }, icon("back"), "Your videos"));

  let saved = "";
  const saveName = async () => {
    const t = nameIn.value.replace(/\s+/g, " ").trim();
    if (!t) { nameIn.value = saved; return; }
    if (t === saved) return;
    try { rec = await api("PATCH", path, { title: t }); saved = t; pageTitle(t); draw(); toast("Name saved"); } catch (e) { toast(e.message); }
  };
  nameIn.onchange = saveName;
  nameIn.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); nameIn.blur(); } if (e.key === "Escape") { nameIn.value = saved; nameIn.blur(); } };

  // Windows won't move or replace a file that is still being read, so the player lets go of it first.
  async function unload() { src = ""; video.pause(); video.removeAttribute("src"); video.load(); await new Promise((r) => setTimeout(r, 120)); }
  async function change(p) { try { rec = await p; } finally { sig = ""; draw(); poll(); } }

  // ---- keep (teleprompter takes) ----
  const keepBtn = btn("main big wide", "check", "Keep this take", null);
  keepBtn.onclick = run(() => keepBtn, "Keeping it", async () => { const r = await api("POST", `${path}/keep`); toast(`Kept. It's in ${r.folder}.`); await load(); });

  // ---- link ----
  const copyBtn = btn("big wide", "link", "Copy link", null), mailBtn = btn("wide", "mail", "Copy for email", null);
  const ended = () => rec.share?.expiresAt && new Date(rec.share.expiresAt) < new Date();
  async function linkUrl() { // makes the link or switches it back on. The upload starts here, and only ever from a click.
    const { share: s, revision } = rec;
    if (!s) { const r = await api("POST", `${path}/share`, { ...settings.wanted(), revision: rec.revision }); return r.url; }
    const current = await api("GET", path);
    if (current.revision !== revision || current.share?.off !== s.off || current.share?.url !== s.url) {
      rec = current; draw(); throw new Error("The video or link changed. Check it before copying.");
    }
    if (s.replacing || s.state === "failed") throw new Error("Wait for this version to finish uploading.");
    if (ended()) await api("POST", `${path}/share/settings`, { expiresDays: s.expiresDays || null });
    if (s.off) await api("POST", `${path}/share/on`);
    return s.url;
  }
  copyBtn.onclick = run(() => copyBtn, null, async () => {
    if (rec.share?.state === "failed") {
      await api("POST", `${path}/share`, { revision: rec.revision });
      await load(); toast("Trying the upload again. Wait for it to finish before copying.");
      return;
    }
    const wasOff = rec.share && (rec.share.off || ended());
    // The clipboard is asked for right away, while the click still counts, and gets its text when the link exists.
    const url = linkUrl();
    let ok = true;
    try { await navigator.clipboard.write([new ClipboardItem({ "text/plain": url.then((u) => new Blob([u], { type: "text/plain" })) })]); }
    catch { ok = false; }
    const u = await url; // a real problem (no internet) shows here
    if (!ok) ok = await navigator.clipboard.writeText(u).then(() => true, () => false);
    await load();
    if (ok) { said(copyBtn, "Link copied"); toast(wasOff ? "The link is on again, and copied" : "Link copied"); }
    else { const i = share.querySelector("input"); i?.focus(); i?.select(); toast("Press Ctrl and C to copy the link", 8000); }
  });
  async function copyMail() {
    const u = rec.share.url, len = clock(rec.durationMs);
    const pic = `${u}/poster.jpg`, a = `href="${escapeHtml(u)}" target="_blank"`;
    // Email programs drop most styling: tables, plain colours and a real link are what survives.
    const html = `<table cellpadding="0" cellspacing="0" border="0" width="480" style="width:480px;max-width:100%;border-collapse:collapse"><tr><td style="padding:0"><a ${a} style="text-decoration:none"><img src="${escapeHtml(pic)}" width="480" alt="Watch the video" style="display:block;width:100%;max-width:480px;height:auto;border:0"></a></td></tr><tr><td bgcolor="#14202b" style="background:#14202b;padding:12px 16px;font-family:Arial,sans-serif;font-size:17px;font-weight:bold"><a ${a} style="color:#ffffff;text-decoration:none">&#9654;&#xFE0E;&nbsp; Watch the video (${len})</a></td></tr></table><p style="font-family:Arial,sans-serif;font-size:14px"><a ${a}>${escapeHtml(u)}</a></p>`;
    const plain = `Watch the video (${len}): ${u}`;
    try { await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([plain], { type: "text/plain" }) })]); }
    catch { await navigator.clipboard.writeText(plain); }
    said(mailBtn, "Copied for email");
    toast("Copied. Paste it into your email.");
  }
  mailBtn.onclick = run(() => mailBtn, null, async () => {
    await linkUrl(); await load();
    if (rec.share?.state === "live" && !ended()) return copyMail();
    toast("Wait for the upload to finish, then press Copy for email again.", 6000);
  });

  function linkSettings() {
    const name = "exp", on = h("input", { type: "checkbox" }), book = h("input", { type: "checkbox" });
    const radios = [[null, "Never"], [30, "30 days"], [90, "90 days"]].map(([v, t]) => [v, h("input", { type: "radio", name }), t]);
    const until = h("p", { className: "dim" });
    const el = h("details", { className: "fold" }, h("summary", {}, icon("sliders"), "Link settings"), h("div", { className: "in" },
      h("label", { className: "switch" }, h("span", {}, "Link works"), on),
      h("div", { className: "field" }, h("span", { className: "label", id: "explab" }, "Switch it off by itself after"),
        h("div", { className: "seg", role: "radiogroup", "aria-labelledby": "explab" }, radios.map(([, r, t]) => h("label", {}, r, t))), until),
      CFG.bookingLabel && h("label", { className: "switch" }, h("span", {}, `Show a button: ${CFG.bookingLabel}`), book)));
    const get = () => { const d = +store.get("shareDays", 0); return { expiresDays: d === 30 || d === 90 ? d : null, cta: CFG.bookingLabel && store.get("shareBook", "0") === "1" ? "book" : null }; };
    const send = async (body, words) => {
      if (rec.share) { try { rec = await api("POST", `${path}/share/settings`, body); toast(words); } catch (e) { toast(e.message, 7000); } }
      sig = ""; draw();
    };
    for (const [v, r] of radios) r.onchange = () => { store.set("shareDays", v || 0); send({ expiresDays: v }, v ? `The link will switch off in ${v} days` : "The link stays on until you switch it off"); };
    book.onchange = () => { store.set("shareBook", book.checked ? "1" : "0"); send({ cta: book.checked ? "book" : null }, book.checked ? "Button added" : "Button removed"); };
    on.onchange = async () => {
      try { rec = await api("POST", `${path}/share/${on.checked ? "on" : "off"}`); toast(on.checked ? "The link works again" : "The link is off. Nobody can watch it now."); } catch (e) { toast(e.message, 7000); }
      sig = ""; draw();
    };
    return {
      el, wanted: get,
      draw() {
        const s = rec.share, w = s ? { expiresDays: s.expiresDays ?? null, cta: s.cta } : get();
        on.disabled = !s; on.checked = s ? !s.off : true; book.checked = w.cta === "book";
        for (const [v, r] of radios) r.checked = v === w.expiresDays;
        until.textContent = s?.expiresAt ? (ended() ? `It switched off ${onDay(s.expiresAt)}. Pick a time to switch it on again.` : `Switches off ${onDay(s.expiresAt)}.`) : ""; until.hidden = !until.textContent;
      },
    };
  }

  async function remove() {
    const on = rec.share;
    const yes = await ask({ heading: "Delete this video?", text: on ? "The link stops working too. The video stays in the Deleted folder for 30 days." : "It stays in the Deleted folder for 30 days, then it's gone.",
      choices: [{ label: "Keep it", value: false, safe: true }, { label: "Delete", value: true, look: "stop" }] });
    if (!yes) return;
    clearTimeout(timer); await unload();
    try { const r = await api("DELETE", path); flashNext(r.warning || "Deleted"); location.href = "./"; }
    catch (e) { toast(e.message, 7000); sig = ""; draw(); poll(); }
  }

  // ---- drawing ----
  function draw() {
    const now = JSON.stringify([rec, connected]);
    if (now === sig) return;
    sig = now;
    const ready = rec.state === "ready", s = rec.share, take = rec.kind === "take";
    if (document.activeElement !== nameIn) { nameIn.value = saved = rec.title; pageTitle(rec.title); }
    meta.textContent = ready ? `${cap(when(rec.createdAt))} · ${lengthWords(rec.durationMs)}` : cap(when(rec.createdAt));

    const url = ready ? `/media/${rec.id}/video.mp4?${rec.sizeBytes}` : "";
    if (url !== src) { src = url; if (url) { video.poster = `/media/${rec.id}/poster.jpg?${rec.sizeBytes}`; video.src = url; } }
    video.hidden = !ready; msg.hidden = ready;
    if (!ready) {
      msg.replaceChildren(...(rec.state === "failed"
        ? [icon("warn"), h("b", {}, "This video isn't finished"), h("span", {}, rec.error || ""), rec.sizeBytes ? btn("main", "again", "Try again", function () { run(() => this, "Trying", async () => { await api("POST", `${path}/finish`); await load(); })(); }) : null]
        : [h("span", { className: "spin" }), h("span", {}, "Getting it ready")]).filter(Boolean));
    }
    trim.draw(ready ? rec : null);

    const n = [];
    if (rec.recovered && ready) n.push(["", "info", "Recording was interrupted or the timing changed. Check the picture and sound at the end before sharing."]);
    const mbps = rec.sizeBytes * 8 / Math.max(1000, rec.durationMs) / 1000;
    if (take && ready && !rec.trimmed && mbps < 3) n.push(["warn", "warn", `This take may look soft (${mbps.toFixed(1)} of 12 Mbps saved). Watch a bit in full screen, and record it again if it isn't sharp.`]);
    notes.replaceChildren(...n.map(([look, ic, t]) => h("div", { className: `note ${look}` }, icon(ic), h("div", {}, t))));
    notes.hidden = !n.length;

    // The one gold button is always the next step.
    const first = take && !rec.kept ? keepBtn : connected ? copyBtn : saveCopy;
    for (const b of [keepBtn, copyBtn, saveCopy]) b.classList.toggle("main", b === first);
    saveCopy.classList.toggle("whole", first === saveCopy);
    if (take && rec.kept) main.replaceChildren(h("div", { className: "note" }, icon("check"), h("div", {}, h("b", {}, `Kept in ${rec.kept.folder}`), h("div", { className: "dim", style: "overflow-wrap:anywhere" }, rec.kept.filename),
      CFG.editNote && rec.script && !rec.script.startsWith("mine-") && h("div", { style: "margin-top:.4rem" }, CFG.editNote.replace("{script}", rec.script)))));
    else main.replaceChildren(...(take && ready ? [keepBtn] : []));
    main.hidden = !main.children.length;

    const showLink = ready && (!take || rec.kept || s);
    share.hidden = !showLink; settings.el.hidden = !showLink || !connected;
    if (showLink && !connected) share.replaceChildren(h("div", { className: "note" }, icon("link"), h("div", {}, h("b", {}, "Links aren't connected yet. "), `Your video is safe on this computer. ${CFG.shareHelp}`)));
    else if (showLink) {
      const off = s && (s.off || ended());
      if (!copyBtn.saying) label(copyBtn, s?.state === "failed" ? "Try the upload again" : off ? "Switch on and copy link" : "Copy link", "link");
      copyBtn.disabled = !!s?.replacing && s.state !== "failed";
      mailBtn.disabled = !!s?.replacing || s?.state === "failed";
      if (!mailBtn.saying) label(mailBtn, "Copy for email", "mail");
      const [words, look] = !s ? ["", ""] : s.replacing
        ? [`${s.state === "failed" ? "Upload stopped. Try again." : "Replacing the online video."} ${s.off || ended() ? "The link is off." : "The link may still show the earlier version. You can switch it off in Link settings."}`, "bad"]
        : s.state === "uploading" ? [`Uploading ${Math.round(s.progress * 100)}%. You can send the link now.`, "busy"]
        : s.state === "failed" ? [!s.error || /HTTP|\d{3}/.test(s.error) ? "The upload stopped. Check your internet, then try again." : s.error, "bad"] : s.off ? ["Link off. Nobody can watch it.", ""] : ended() ? [`Link ended ${onDay(s.expiresAt)}.`, ""]
          : [s.views ? `Watched ${s.views === 1 ? "once" : s.views + " times"}, ${when(s.lastViewedAt)}${s.maxPercent ? `. Furthest: ${s.maxPercent}%` : ""}` : "Link on. Not watched yet.", "on"];
      share.replaceChildren(copyBtn, mailBtn, ...(s ? [h("div", { className: "linkrow", hidden: !!s.replacing || s.state === "failed" }, icon("link"), h("input", { type: "text", readOnly: true, value: s.url, "aria-label": "The link", onfocus: (e) => e.target.select() })), h("div", { className: `state ${look}`, role: "status" }, words)]
        : [h("p", { className: "dim", style: "font-size:.95rem" }, "Only people with the link can watch. You can switch it off any time.")]));
      settings.draw();
    }
    again.href = take ? `prompter.html${rec.script ? `?v=${encodeURIComponent(rec.script)}` : ""}` : "screen.html";
    saveCopy.href = `/media/${rec.id}/video.mp4`; saveCopy.download = fileName(rec.title) + ".mp4";
    saveCopy.hidden = !ready;
    rail.classList.toggle("busy", !ready);
  }
  async function load() { rec = await api("GET", path); draw(); }
  function poll() {
    clearTimeout(timer);
    const busy = ["recording", "processing"].includes(rec?.state) || rec?.share?.state === "uploading";
    timer = setTimeout(async () => {
      try {
        await load();
      } catch (e) { if (e.status === DOWN) toast(e.message); }
      poll();
    }, busy ? 700 : 20000);
  }
  addEventListener("keydown", (e) => {
    if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]") || !video.src) return;
    if (e.key === " " && e.target === document.body) { e.preventDefault(); video.paused ? video.play() : video.pause(); }
  });

  try {
    await load();
    connected = (await api("GET", "/api/health")).connected; sig = ""; draw();
    if (connected && rec.share) api("GET", "/api/online").then(load).catch(() => {}); // fresh watch counts
    if (fresh) { history.replaceState(null, "", `./?v=${encodeURIComponent(id)}`); (main.querySelector(".btn") || share.querySelector(".btn") || saveCopy).focus({ preventScroll: true }); }
    poll();
  } catch (e) {
    root.replaceChildren(h("div", { className: "empty", style: "grid-column:1/-1" }, h("b", {}, e.status === 404 ? "This video isn't here any more" : e.message), h("p", { style: "margin:.4rem 0 1.2rem" }, e.status === 404 ? "It was deleted, or it's on your other computer." : ""), h("a", { className: "btn main", href: "./" }, "Your videos")));
  }
}
