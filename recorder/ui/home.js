// Home: the two ways to start, and the library. With ?v=<id> the same page shows one video.
import { $, CFG, api, DOWN, setupPage, h, icon, clock, when, onDay, liveIds, toast, cap } from "./core.js";
import { review } from "./review.js";

const id = new URLSearchParams(location.search).get("v");
setupPage(id ? "Video" : "");
if (id) { $("review").hidden = false; review(id, $("review")); } else { $("home").hidden = false; home(); }

export function shareState(r) { // [words, look]
  const s = r.share;
  if (!s) return ["On this computer", ""];
  if (s.state === "uploading") return [`Uploading ${Math.round(s.progress * 100)}%`, "busy"];
  if (s.state === "failed") return ["Upload stopped. Open it to try again", "bad"];
  if (s.off) return ["Link off", ""];
  if (s.expiresAt && new Date(s.expiresAt) < new Date()) return [`Link ended ${onDay(s.expiresAt)}`, ""];
  return s.views ? [`Watched ${s.views === 1 ? "once" : s.views + " times"}, ${when(s.lastViewedAt).replace(/ at .*/, "")}`, "on"] : ["Link on, not watched yet", "on"];
}

function home() {
  let all = [], showAll = false, live = new Set(), sig = "", timer = 0, elsewhere = [], down = false;
  const FEW = 12;

  function state(r) {
    if (r.state === "recording") return live?.has(r.id) ? ["Recording now", "rec"] : ["Saving", "busy"];
    if (r.state === "processing") return ["Getting it ready", "busy"];
    if (r.state === "failed") return ["Not finished. Open it to fix", "bad"];
    if (r.kind === "take" && !r.share) return [r.kept ? "Kept" : "Take, not kept yet", r.kept ? "on" : ""];
    return shareState(r);
  }
  function card(r) {
    const [words, look] = state(r), ready = r.state === "ready";
    return h("a", { className: "card", href: `./?v=${encodeURIComponent(r.id)}` },
      h("div", { className: "pic" }, icon(r.kind === "take" ? "text" : "screen"),
        ready && h("img", { src: `/media/${r.id}/poster.jpg?${r.sizeBytes}`, alt: "", loading: "lazy", onerror: (e) => e.target.remove() }),
        ready && h("span", { className: "len num" }, clock(r.durationMs))),
      h("div", { className: "name" }, r.title),
      h("div", { className: "meta" }, cap(when(r.createdAt)) + (r.recovered ? " · Rescued" : "")),
      h("div", { className: `state ${look}` }, words));
  }
  function draw() {
    const q = $("find").value.trim().toLowerCase();
    const list = q ? all.filter((r) => r.title.toLowerCase().includes(q)) : all;
    const now = JSON.stringify([list.map((r) => [r, state(r)]), showAll, elsewhere]);
    if (now === sig) return; // nothing changed: leave focus and scroll alone
    sig = now;
    const focused = document.activeElement?.getAttribute?.("href");
    $("findbox").hidden = all.length < 7;
    $("cards").replaceChildren(...(showAll || q ? list : list.slice(0, FEW)).map(card));
    if (!list.length) $("cards").append(q ? h("div", { className: "empty" }, h("b", {}, "No video with that name"), "Try one word from the title.")
      : h("div", { className: "empty" }, h("b", {}, "Your videos will show up here"), "Press Record my screen to make the first one."));
    if (focused) $("cards").querySelector(`[href="${CSS.escape(focused)}"]`)?.focus();
    $("more").hidden = showAll || !!q || list.length <= FEW;
    $("more").textContent = `Show all ${list.length} videos`;
    $("elsewhere").hidden = !elsewhere.length;
    $("elist").replaceChildren(...elsewhere.map((v) => h("li", {}, h("div", {}, h("b", {}, v.title || "Video"),
      h("span", { className: "meta" }, v.revoked ? "Link off" : v.status === "uploading" ? "Still uploading" : v.views ? `Watched ${v.views === 1 ? "once" : v.views + " times"}` : "Not watched yet")),
      !v.revoked && h("button", { type: "button", className: "btn", onclick: async () => {
        try { await navigator.clipboard.writeText(v.url); toast("Link copied"); } catch { toast(v.url, 15000); }
      } }, icon("link"), "Copy link"))));
  }
  function notices(health) {
    const n = [];
    if (down) n.push(["bad", "warn", h("b", {}, `${CFG.appName} isn't running. `), "Open it again from your desktop. This page wakes up by itself."]);
    else if (health && !health.ffmpeg) n.push(["warn", "warn", h("b", {}, "One piece is missing: ffmpeg. "), "You can record, but videos can't be finished until it is installed. The README says how."]);
    $("notice").replaceChildren(...n.map(([look, ic, ...t]) => h("div", { className: `note ${look}`, role: "status" }, icon(ic), h("div", {}, ...t))));
  }
  async function refresh() {
    clearTimeout(timer);
    let busy = false;
    try {
      const [list, ids] = [await api("GET", "/api/recordings"), await liveIds()];
      all = list.recordings; live = ids;
      if (down) { down = false; first(); }
      for (const r of all) { // a window was closed or crashed halfway: finish what arrived
        if (r.state === "recording" && ids && !ids.has(r.id) && Date.now() - new Date(r.createdAt) > 20000) api("POST", `/api/recordings/${r.id}/finish`, { interrupted: true }).catch(() => {});
      }
      busy = all.some((r) => ["recording", "processing"].includes(r.state) || r.share?.state === "uploading");
      draw();
    } catch (err) { if (err.status === DOWN && !down) { down = true; notices(); } }
    timer = setTimeout(refresh, down ? 2000 : busy ? 1200 : 15000);
  }
  async function first() {
    try {
      const health = await api("GET", "/api/health");
      notices(health);
      if (!health.connected) return;
      const { videos } = await api("GET", "/api/online"); // also brings the watch counts up to date
      const mine = new Set(all.map((r) => r.share?.url).filter(Boolean));
      elsewhere = videos.filter((v) => v.url && !mine.has(v.url));
      refresh();
    } catch { /* offline: the local videos are still here */ }
  }
  $("find").oninput = draw;
  $("more").onclick = () => { showAll = true; draw(); };
  addEventListener("focus", refresh);
  refresh().then(first);
}
