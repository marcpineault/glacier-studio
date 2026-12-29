// Finds where in the script a voice is. No page, no microphone: words in, position out, so it can be tested alone.
//
// It has to forgive: skipped words, extra words, words heard wrong. And it must never leap far on a weak match, because
// a teleprompter that jumps is worse than one that waits. So the further a jump, the more words in a row must agree.
const NUM = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12" };
export function norm(w) {
  const s = w.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[\u2018\u2019']/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
  return NUM[s] || s;
}
export const words = (text) => text.split(/\s+/).map(norm).filter(Boolean);

function same(a, b) {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  // plural, -ed, -ing, and one wrong letter in a longer word
  if ((a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) <= 3) return true;
  if (a.length < 6 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++diff > 1) return false;
  return true;
}
const COMMON = new Set("a an and the to of in on is it i you we he she they that this for be are was as at or so but if with your my our not do can have has will just its im from".split(" "));

// script: normalised words ("" for things that are not spoken). at: index of the next word to say.
// heard: the last words heard, oldest first. Returns the new index of the next word to say, or `at` when unsure.
export function follow(script, at, heard, { ahead = 60, behind = 40 } = {}) {
  const tail = heard.slice(-10);
  if (!tail.length) return at;
  let best = at, bestScore = 0;
  const from = Math.max(0, at - behind), to = Math.min(script.length - 1, at + ahead);
  for (let end = from; end <= to; end++) { // suppose the last thing said was script[end]
    if (!script[end]) continue;
    let s = end, h = tail.length - 1, score = 0, hits = 0, slips = 0, first = true;
    while (h >= 0 && s >= from && slips <= 3) {
      if (!script[s]) { s--; continue; }
      if (same(script[s], tail[h])) { score += COMMON.has(script[s]) ? 0.5 : 1; hits++; s--; h--; first = false; continue; }
      if (first) break; // the last word must match, or the position is a guess
      slips++; score -= 0.35;
      // one side has an extra word: look one step on for which
      const skipScript = s > 0 && same(script[s - 1] || "\u0000", tail[h]), skipHeard = h > 0 && same(script[s], tail[h - 1]);
      if (skipHeard && !skipScript) h--; else if (skipScript) s--; else { s--; h--; }
    }
    const move = end + 1 - at, dist = Math.abs(move);
    // What it takes: a couple of words to go on, a clear phrase to skip a sentence, a whole one to go back.
    const need = move >= 0 ? (move <= 3 ? 0.5 : move <= 8 ? 1.5 : move <= 20 ? 3 : 4.5) : (dist <= 2 ? 1.5 : 3.5);
    if (hits < (dist <= 3 ? 1 : dist <= 8 ? 2 : 4) || score < need) continue;
    const worth = score - dist * 0.03; // of two equal matches, the nearer one
    if (worth > bestScore) { bestScore = worth; best = end + 1; }
  }
  return best;
}
