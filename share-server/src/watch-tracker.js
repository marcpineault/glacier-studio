/**
 * Pure watch-tracking state machine and viewer formatters.
 * Shared directly between the browser viewer (/assets/watch-tracker.js) and Node unit tests.
 *
 * View-counting rule:
 * A session counts as a view only after 5 seconds of playback or 75% watched.
 * Once counted, updates are sent at each 25% milestone and at the end.
 */

export const STUDIO_SPEEDS = [1, 1.25, 1.5];
export const VIEW_THRESHOLD_MS = 5000;
export const VIEW_THRESHOLD_PERCENT = 75;
const MAX_TICK_DELTA_MS = 5000;

export function createWatchTracker() {
  return {
    counted: false,
    playedMs: 0,
    lastTickWallMs: null,
    lastSentPercent: -1,
  };
}

function accumulate(state, nowMs) {
  if (state.lastTickWallMs === null) return;
  const delta = nowMs - state.lastTickWallMs;
  if (delta > 0) {
    state.playedMs += Math.min(delta, MAX_TICK_DELTA_MS);
  }
  state.lastTickWallMs = null;
}

/** Called on `playing`. Starts accumulating real playback time without reporting a view yet. */
export function onWatchPlaying(state, nowMs) {
  state.lastTickWallMs = nowMs;
}

/** Called on `pause`, `waiting`, `stalled`, or `seeking`. Freezes timer without losing earned seconds. */
export function onWatchPause(state, nowMs) {
  accumulate(state, nowMs);
}

// HTMLMediaElement.played contains the union of played intervals. Seeking
// changes currentTime but cannot add the skipped interval to this union.
export function onWatchTimeUpdate(state, video, nowMs) {
  accumulate(state, nowMs);
  if (video.seeking) return null;
  if (!video.paused && !video.ended) state.lastTickWallMs = nowMs;

  const { played, duration } = video;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  let seconds = 0;
  for (let i = 0; i < played.length; i++) seconds += played.end(i) - played.start(i);
  const pct = Math.min(100, Math.floor(100 * seconds / duration));
  if (!state.counted) {
    if (pct < VIEW_THRESHOLD_PERCENT && state.playedMs < VIEW_THRESHOLD_MS) return null;
    if (seconds <= 0) return null;
    state.counted = true;
  }
  const milestone = Math.floor(pct / 25) * 25;
  if (milestone <= state.lastSentPercent) return null;
  state.lastSentPercent = milestone;
  return milestone;
}

/** Human-friendly duration label (e.g. "42 sec", "3 min 14 sec", "1 hr 5 min"). */
export function formatDuration(durationMs) {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec} sec`;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return mins > 0 ? `${hrs} hr ${mins} min` : `${hrs} hr`;
  }
  return secs > 0 ? `${mins} min ${secs} sec` : `${mins} min`;
}

/** Readable date string (e.g. "December 29, 2026"). */
export function formatDate(value, timeZone) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  const opts = { month: "long", day: "numeric", year: "numeric" };
  if (timeZone) opts.timeZone = timeZone;
  return new Intl.DateTimeFormat("en-US", opts).format(d);
}
