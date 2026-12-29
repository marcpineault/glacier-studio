// node --test youtube/studio/ui/voice-match.test.mjs   (or: node --test ui/)
import test from "node:test";
import assert from "node:assert/strict";
import { follow, words, norm } from "./voice-match.js";

const TEXT = `Welcome to the garden club. Today we plant tomatoes in raised beds, and I will show you how deep to dig.
First, pick a sunny spot. Six hours of sun is what a tomato wants. Mark the four corners with string before you dig.
Then water it well and wait. That is really all there is to it, and next week we prune the lower leaves.
After that we look at beans, peas and squash, which like to climb. The garden club will welcome you again next month.`;
const S = words(TEXT);
const after = (phrase) => { const p = words(phrase); for (let i = 0; i < S.length; i++) if (p.every((w, k) => S[i + k] === w)) return i + p.length; throw new Error(phrase); };
const say = (at, phrase) => follow(S, at, words(phrase));
// Speak word by word, the way results come in, and return every position on the way.
function speak(at, phrase) { const heard = [], path = []; for (const w of words(phrase)) { heard.push(w); at = follow(S, at, heard); path.push(at); } return path; }

test("follows a plain reading word by word", () => {
  const path = speak(0, "Welcome to the garden club today we plant tomatoes in raised beds");
  assert.deepEqual(path, path.map((_, i) => i + 1));
});
test("waits during an ad-lib, then carries on", () => {
  const at = after("deep to dig"), path = speak(at, "oh and by the way my neighbour says hello first pick a sunny spot");
  assert.equal(Math.max(...path.slice(0, 9)) - at <= 3, true, "stays close while the words are not in the script");
  assert.equal(path.at(-1), after("pick a sunny spot"));
});
test("a skipped sentence is found from a clear phrase", () => {
  assert.equal(speak(after("a tomato wants"), "then water it well and wait").at(-1), after("water it well and wait"));
});
test("words heard wrong do not stop it", () => {
  assert.equal(speak(after("dig first".split(" ")[0]), "first pick a funny spot six hours of son is what a tomato once").at(-1) >= after("is what a tomato"), true);
});
test("never leaps far on a weak match", () => {
  for (const weak of ["garden club", "the", "and", "you", "to it", "welcome"]) {
    const at = after("raised beds"), to = say(at, weak);
    assert.equal(Math.abs(to - at) <= 8, true, `"${weak}" moved ${to - at} words`);
  }
});
test("silence and nonsense leave it where it is", () => {
  assert.equal(follow(S, 12, []), 12);
  assert.equal(say(12, "purple elephant sings loudly"), 12);
});
test("reading a sentence again goes back", () => {
  assert.equal(say(after("what a tomato wants"), "first pick a sunny spot six hours"), after("six hours"));
});
test("spelling and numbers are evened out", () => {
  assert.deepEqual(["Don’t", "$4,000", "Seven", "café,"].map(norm), ["dont", "4000", "7", "cafe"]);
});
