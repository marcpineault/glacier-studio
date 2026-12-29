// The short wait between Stop and the review page, and every way it can go wrong. Nothing here can lose a recording:
// the whole video stays in this window until the server says it is safe.
import { h, icon, CFG } from "./core.js";
import { download, fileName } from "./recorder.js";

export async function showSaving(rec) {
  const head = h("h2", {}), text = h("p", { className: "dim" }), fill = h("i"), bar = h("div", { className: "bar" }, fill);
  const btns = h("div", { style: "display:flex;gap:.6rem;flex-wrap:wrap;justify-content:center" });
  const card = h("div", { className: "cover", role: "status" }, h("div", { className: "save-card" }, head, text, bar, btns));
  document.body.append(card);
  let mode = "";
  const saveFile = (look) => h("button", { type: "button", className: "btn " + look, onclick: () => {
    download(rec.file(), `${fileName(rec.info.title)}.${rec.ext}`);
    text.textContent = "Check that the download finished and plays before you leave this window.";
  } }, icon("save"), "Save it as a file");
  const show = () => {
    const m = rec.state === "failed" ? "failed" : rec.link;
    fill.style.setProperty("--p", rec.pieces.length ? 0.1 + 0.8 * rec.sent / rec.pieces.length : 0.1);
    if (m === mode) return;
    mode = m; btns.replaceChildren(); bar.hidden = m !== "ok";
    if (m === "ok") { head.textContent = "Saving your video"; text.textContent = "This takes a few seconds."; return; }
    if (m === "full") {
      head.textContent = "The disk is full";
      text.textContent = "Keep this window open. Free some space and saving will continue automatically.";
      btns.append(saveFile(""));
      return;
    }
    if (m === "down") {
      head.textContent = "Your video is safe in this window";
      text.textContent = `Keep this window open. Then open ${CFG.appName} again from your desktop, and saving carries on by itself.`;
      btns.append(saveFile(""));
      return;
    }
    head.textContent = rec.bytes ? "This video needs one more step" : "Nothing was recorded";
    text.textContent = rec.error || "It couldn't be finished.";
    if (rec.bytes) btns.append(saveFile("main"));
    btns.append(h("button", { type: "button", className: "btn", onclick: () => location.reload() }, icon("again"), "Record again"),
      h("a", { className: "btn quiet", href: "./" }, "Your videos"));
  };
  const before = rec.onchange;
  rec.onchange = (r) => { before(r); show(); };
  show();
  await rec.stop();
  if (rec.state === "done") {
    fill.style.setProperty("--p", 1);
    location.replace(`./?v=${encodeURIComponent(rec.id)}&new=1`);
  }
}

// Leaving with an unfinished recording asks first, and finishes what the server already has if the answer is yes.
export function guardLeaving(current) {
  addEventListener("beforeunload", (e) => { if (current()?.unsent) { e.preventDefault(); e.returnValue = ""; } });
  addEventListener("pagehide", () => current()?.leave());
}

// 3, 2, 1. Escape stops it. Resolves to true when it ran to the end.
export async function countIn(sleep, onNumber = () => {}, cancelled = () => false) {
  const num = h("div", { className: "count num", role: "timer" }), box = h("div", { className: "cover" }, num);
  let quit = false;
  const key = (e) => { if (e.key === "Escape") { quit = true; e.preventDefault(); e.stopPropagation(); } };
  addEventListener("keydown", key, true);
  document.body.append(box);
  try {
    for (const n of [3, 2, 1]) {
      num.textContent = n; onNumber(n);
      for (let i = 0; i < 8; i++) { await sleep(100); if (quit || cancelled()) return false; }
    }
    return true;
  } finally { removeEventListener("keydown", key, true); box.remove(); }
}
