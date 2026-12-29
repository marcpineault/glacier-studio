// The small floating window with the controls. Used when a tab or one window is recorded, never for a whole screen.
import { h, icon, clock, label, CFG } from "./core.js";
import { FACE } from "./face.js";

export const canFloat = "documentPictureInPicture" in window;

export async function openPanel({ notes, onpause, onagain, onyes, onno, onstop, onclose }) {
  const tall = !!notes;
  const win = await documentPictureInPicture.requestWindow({ width: 336, height: tall ? 400 : 170 });
  const doc = win.document;
  doc.documentElement.lang = "en"; doc.title = CFG.appName;
  for (const l of document.querySelectorAll("link[rel=stylesheet]")) doc.head.append(h("link", { rel: "stylesheet", href: l.href }));
  const face = h("canvas", { width: 256, height: 256, className: "p-face" });
  const time = h("div", { className: "p-time num" }, "0:00"), lv = h("i"), say = h("div", { className: "p-say", role: "status" }, "Pick what to show");
  const b = (cls, ic, text, fn) => h("button", { type: "button", className: "btn " + cls, onclick: fn }, icon(ic), h("span", { className: "t" }, text));
  const pause = b("", "pause", "Pause", onpause), again = b("", "again", "Start over", onagain), stop = b("stop", "stop", "Stop", onstop);
  const row = h("div", { className: "p-row" }, pause, again, stop);
  const askRow = h("div", { className: "p-row", hidden: true }, b("stop", "again", "Start over", onyes), b("", "play", "Keep going", onno));
  const count = h("div", { className: "p-count", hidden: true });
  const note = h("div", { className: "p-notes", tabIndex: 0 }, notes || "");
  const noteBtn = notes && b("quiet p-nb", "note", "Hide notes", () => {
    note.hidden = !note.hidden; label(noteBtn, note.hidden ? "Show notes" : "Hide notes");
    try { win.resizeTo(win.outerWidth, win.outerHeight + (note.hidden ? -234 : 234)); } catch { /* it keeps its size */ }
  });
  doc.body.className = "pip";
  doc.body.append(h("div", { className: "p-top" }, face, h("div", { className: "p-mid" }, time, h("div", { className: "meter" }, lv), say)), row, askRow, ...(notes ? [noteBtn, note] : []), count);
  const ctx = face.getContext("2d");
  let open = true;
  win.addEventListener("pagehide", () => { open = false; onclose(); });
  for (const x of [pause, again, stop]) x.disabled = true;
  const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };
  return {
    win, get open() { return open; },
    close() { if (open) { open = false; win.close(); } },
    face(tile, mirror) {
      face.classList.toggle("none", !tile);
      if (!tile) return;
      ctx.save(); if (mirror) { ctx.translate(256, 0); ctx.scale(-1, 1); }
      ctx.drawImage(tile, 0, 0, FACE, FACE, 0, 0, 256, 256); ctx.restore();
    },
    count(n) { count.hidden = !n; if (n) setText(count, String(n)); },
    // s: { ms, level, paused, asking, live, say, warn }
    show(s) {
      setText(time, clock(s.ms)); time.classList.toggle("on", s.live && !s.paused);
      lv.style.setProperty("--lv", s.level.toFixed(2));
      setText(say, s.say); say.classList.toggle("warn", !!s.warn);
      row.hidden = !!s.asking; askRow.hidden = !s.asking;
      for (const x of [pause, again, stop]) x.disabled = !s.live;
      label(pause, s.paused ? "Resume" : "Pause", s.paused ? "play" : "pause");
    },
  };
}

// Is the shared picture the floating window itself? Compared by size, with room for borders and shadows.
export function isSmallWindow(video, win) {
  const k = win.devicePixelRatio || 1, near = (a, b) => Math.abs(a - b) <= 40 * k;
  return near(video.videoWidth, win.outerWidth * k) && near(video.videoHeight, win.outerHeight * k);
}
