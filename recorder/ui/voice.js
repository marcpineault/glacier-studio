// "Follow my voice": Chrome's own speech recogniser, on this computer only.
//
// Hard rule: sound must never go to a speech service on the internet. processLocally = true makes Chrome refuse rather
// than fall back, and it is checked again right before every start. No local speech, no feature: the switch says why.
import { words } from "./voice-match.js";
import { sleep } from "./ticker.js";
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const NEVER = "Your voice is never sent over the internet, so this stays off.";

function languages() {
  const mine = navigator.language || "en-US";
  return [...new Set([mine, ...(mine.startsWith("en") ? ["en-US"] : [])])];
}
// { state: "ready" | "get" | "no", lang, why }
export async function voiceCheck() {
  if (!SR || !SR.available || !("processLocally" in SR.prototype)) return { state: "no", why: `This Chrome can't understand speech on this computer. ${NEVER}` };
  let get = null;
  for (const lang of languages()) {
    let a = "unavailable";
    try { a = await SR.available({ langs: [lang], processLocally: true }); } catch { /* next */ }
    if (a === "available") return { state: "ready", lang };
    if (a !== "unavailable") get ||= lang;
  }
  if (get) return { state: "get", lang: get, why: "Chrome needs its speech pack first. It downloads once." };
  return { state: "no", why: `Chrome has no speech pack for your language here. ${NEVER}` };
}
export async function voiceInstall(lang) {
  // Chrome's own answer can come minutes late, or before the pack is really there, so ask "is it ready?" alongside it.
  let refused = false;
  SR.install({ langs: [lang], processLocally: true }).then((ok) => { refused = !ok; }, () => { refused = true; });
  for (let i = 0; i < 120; i++) {
    await sleep(1500);
    const { state } = await voiceCheck();
    if (state === "ready") return true;
    if (refused || state === "no") return false;
  }
  return false;
}

export class Listener {
  // onwords(list) gets the last words heard. onoff(reason) runs if it has to give up.
  constructor({ lang, track, onwords, onoff }) { Object.assign(this, { lang, track, onwords, onoff }); this.want = false; this.fails = 0; }
  start() { this.want = true; this.fails = 0; this.go(); }
  stop() { this.want = false; try { this.r?.abort(); } catch { /* already */ } this.r = null; this.copy?.stop(); this.copy = null; }
  // The place in the script was changed by hand: start with empty ears, or the old words would pull it back.
  forget() { try { this.r?.abort(); } catch { /* already */ } }
  go() {
    if (!this.want) return;
    // Setting an unknown property would also read back true on older browsers.
    if (!SR || !("processLocally" in SR.prototype)) { this.quit(NEVER); return; }
    let r;
    try {
      r = this.r = new SR();
      r.lang = this.lang; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
      r.processLocally = true;
      if (r.processLocally !== true) { this.quit(NEVER); return; }
    } catch { this.quit(NEVER); return; }
    let tail = [];
    r.onresult = (e) => {
      this.fails = 0;
      let part = [];
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const w = words(e.results[i][0].transcript);
        if (e.results[i].isFinal) tail = tail.concat(w).slice(-14); else part = part.concat(w);
      }
      this.onwords(tail.concat(part).slice(-14));
    };
    r.onerror = (e) => {
      if (["not-allowed", "service-not-allowed", "language-not-supported"].includes(e.error)) this.quit("Chrome couldn't listen on this computer, so the words scroll at a steady speed.");
      else if (!["no-speech", "aborted"].includes(e.error)) this.fails++;
    };
    r.onend = async () => { // it stops by itself after a quiet spell: start it again
      if (!this.want || this.r !== r) return;
      if (this.fails > 5) { this.quit("Voice follow kept stopping, so the words scroll at a steady speed."); return; }
      await sleep(150 + 400 * this.fails);
      if (this.r === r) this.go();
    };
    // Its own copy of the microphone track, so nothing it does can touch the sound being recorded.
    this.copy?.stop(); this.copy = this.track()?.clone() || null;
    if (!this.copy) { this.quit("Check your microphone. The words will scroll at a steady speed."); return; }
    try { r.start(this.copy); } catch { this.fails++; r.onend(); }
  }
  quit(why) { this.stop(); this.onoff(why); }
}
