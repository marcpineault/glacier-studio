// Small shared helpers: settings, page building, server calls, messages.
export const CFG = window.STUDIO || { appName: "Studio", scriptsLabel: "Shared scripts", shareHelp: "" };
export const $ = (id) => document.getElementById(id);
export const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window: just forget */ } },
  json(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
};

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  screen: '<rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 21h8M12 17v4"/>',
  text: '<path d="M4 6h16M4 11h16M4 16h10"/>',
  dot: '<circle class="f" cx="12" cy="12" r="7"/>',
  stop: '<rect class="f" x="6" y="6" width="12" height="12" rx="2.5"/>',
  pause: '<path d="M9 6v12M15 6v12" stroke-width="3"/>',
  play: '<path class="f" d="M8 5.5v13a1 1 0 0 0 1.5.9l10-6.5a1 1 0 0 0 0-1.8l-10-6.5A1 1 0 0 0 8 5.5z"/>',
  again: '<path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5"/>',
  camera: '<rect x="3" y="6.5" width="12" height="11" rx="2.5"/><path d="M15 11l6-3.5v9L15 13"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.7-5.7l-1.4 1.4"/><path d="M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.7 5.7l1.4-1.4"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M4 7.5l8 6 8-6"/>',
  cut: '<circle cx="6" cy="6.5" r="2.7"/><circle cx="6" cy="17.5" r="2.7"/><path d="M8.3 8L20 18M8.3 16L20 6"/>',
  save: '<path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2.2 2.5H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  bin: '<path d="M4.5 7h15M10 11v6M14 11v6M6.5 7l.8 11.2a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8L17.5 7M9 7V4.5h6V7"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  find: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  warn: '<path d="M12 4L2.8 19.5h18.4zM12 10v4.5M12 17v.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.2"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  undo: '<path d="M8 5L4 9l4 4M4 9h10a5.5 5.5 0 0 1 0 11h-4"/>',
  pen: '<path d="M4 20l1-4.5L16 4.5a2.1 2.1 0 0 1 3 0l.5.5a2.1 2.1 0 0 1 0 3L8.5 19z"/>',
  note: '<path d="M6 3.5h9l4 4V19a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1-1.5zM9 11h6M9 15h6"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  off: '<path d="M12 3v8M6.3 7a8 8 0 1 0 11.4 0"/>',
};
export function icon(name) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", "ic"); s.setAttribute("aria-hidden", "true");
  s.innerHTML = ICONS[name] || "";
  return s;
}
// Page builder. Text always goes in as text, so a title or a script can never become markup.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "icon") el.append(icon(v));
    else if (k === "style") el.style.cssText = v;
    else if (k in el && k !== "list" && k !== "form" && typeof el[k] !== "object") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}
// Button words change often; the icon in front stays unless a new one is given.
export function label(btn, text, ic) {
  if (btn.dataset.words === text + (ic || "")) return;
  btn.dataset.words = text + (ic || "");
  const key = btn.querySelector(".key");
  if (ic || !btn.querySelector(".ic")) { btn.querySelector(".ic")?.remove(); if (ic) btn.prepend(icon(ic)); }
  for (const n of [...btn.childNodes]) if (n.nodeType === 3 || n.classList?.contains("t")) n.remove();
  btn.append(h("span", { className: "t" }, text));
  if (key) btn.append(key);
}

export function setupPage(name) {
  for (const el of document.querySelectorAll("[data-ic]")) el.prepend(icon(el.dataset.ic));
  for (const el of document.querySelectorAll("[data-app]")) el.textContent = CFG.appName;
  for (const el of document.querySelectorAll("[data-mark]")) el.src = CFG.mark || "assets/mark.svg";
  title(name);
  const fav = document.querySelector("link[rel=icon]");
  if (fav) fav.href = CFG.mark || "assets/mark.svg";
  let flash = null;
  try { flash = sessionStorage.getItem("flash"); sessionStorage.removeItem("flash"); } catch { /* none */ }
  if (flash) toast(flash);
}
export const title = (name) => { document.title = name ? `${name} · ${CFG.appName}` : CFG.appName; };
export const flashNext = (msg) => { try { sessionStorage.setItem("flash", msg); } catch { /* none */ } };

export function toast(msg, ms = 4200) {
  let box = $("toasts");
  if (!box) { box = h("div", { id: "toasts", role: "status" }); box.setAttribute("aria-live", "polite"); document.body.append(box); }
  while (box.children.length > 1) box.firstChild.remove();
  const t = h("div", { className: "toast" }, msg);
  box.append(t);
  setTimeout(() => t.remove(), Math.max(ms, msg.length * 65));
}

// One question at a time, inside the page. Resolves to the picked value, or null for Escape.
export function ask({ heading, text, choices }) {
  return new Promise((done) => {
    const d = h("dialog", { "aria-labelledby": "askh" }, h("h2", { id: "askh" }, heading), text && h("p", { className: "dim" }, text),
      h("div", { className: "row" }, choices.map((c) => h("button", { type: "button", className: "btn " + (c.look || ""), autofocus: !!c.safe, onclick: () => { d.close(); done(c.value); } }, c.label))));
    d.addEventListener("cancel", () => done(null));
    d.addEventListener("close", () => d.remove());
    document.body.append(d);
    d.showModal();
  });
}

// ---- the local server ----
export class ApiError extends Error { constructor(msg, status, data) { super(msg); this.status = status; this.data = data || {}; } }
export const DOWN = 0; // status when nothing answered
export async function api(method, path, body, opt = {}) {
  let res;
  const raw = body instanceof Blob;
  try {
    res = await fetch(path, {
      method, cache: "no-store", keepalive: !!opt.keepalive, signal: opt.timeout ? AbortSignal.timeout(opt.timeout) : undefined,
      headers: method === "GET" ? {} : { "X-Studio": "1", ...(raw ? { "Content-Type": "application/octet-stream" } : { "Content-Type": "application/json" }) },
      body: method === "GET" || method === "DELETE" ? undefined : raw ? body : JSON.stringify(body || {}),
    });
  } catch { throw new ApiError(`${CFG.appName} isn't answering. Open it again from your desktop.`, DOWN); }
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new ApiError((data && data.error) || "Something went wrong. Please try again.", res.status, data);
  return data;
}

// ---- words ----
export function clock(ms) {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60), hr = Math.floor(m / 60);
  const two = (n) => String(n).padStart(2, "0");
  return hr ? `${hr}:${two(m % 60)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}
export function lengthWords(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.floor(s / 60), r = s % 60;
  return `${m} min${r ? ` ${r} sec` : ""}`;
}
export function when(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const ago = Math.round((day(new Date()) - day(d)) / 864e5);
  if (ago === 0) return `today at ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  if (ago === 1) return "yesterday";
  if (ago > 1 && ago < 7) return `last ${d.toLocaleDateString([], { weekday: "long" })}`;
  return onDay(iso);
}
export function onDay(iso) {
  const d = new Date(iso), y = d.getFullYear() !== new Date().getFullYear();
  return d.toLocaleDateString([], { month: "short", day: "numeric", ...(y ? { year: "numeric" } : {}) });
}
export const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
export const typing = (el) => !!el && (/^(TEXTAREA|SELECT)$/.test(el.tagName) || (el.tagName === "INPUT" && /^(text|search)$/.test(el.type)));

// ---- which recordings are being made right now, in any Studio window ----
export function holdLive(id) {
  let free = () => {};
  if (navigator.locks) navigator.locks.request("studio-rec-" + id, () => new Promise((r) => { free = r; }));
  return () => free();
}
export async function liveIds() {
  if (!navigator.locks) return null;
  return new Set((await navigator.locks.query()).held.map((l) => l.name).filter((n) => n.startsWith("studio-rec-")).map((n) => n.slice(11)));
}
