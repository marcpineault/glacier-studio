/**
 * Pure watch-tracking state machine and viewer formatters.
 * Shared directly between the browser viewer (/assets/watch-tracker.js) and Node unit tests.
 *
 * View-counting rule:
 * A session counts as a view only after 5 seconds of real playback, OR 75% watched, OR reaching the end.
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

/**
 * Called on `timeupdate`.
 * Returns the percent milestone to report (0, 25, 50, 75, or 100), or null when nothing should be sent yet.
 */
export function onWatchTimeUpdate(state, { currentTime, duration, paused, seeking, nowMs }) {
  if (paused || seeking) {
    accumulate(state, nowMs);
    return null;
  }

  if (state.lastTickWallMs !== null) {
    const delta = nowMs - state.lastTickWallMs;
    if (delta > 0) {
      state.playedMs += Math.min(delta, MAX_TICK_DELTA_MS);
    }
  }
  state.lastTickWallMs = nowMs;

  const pct =
    Number.isFinite(duration) && duration > 0 && Number.isFinite(currentTime)
      ? Math.min(100, Math.max(0, Math.floor((currentTime / duration) * 100)))
      : 0;
  const milestone = Math.floor(pct / 25) * 25;

  if (!state.counted) {
    if (state.playedMs >= VIEW_THRESHOLD_MS || pct >= VIEW_THRESHOLD_PERCENT) {
      state.counted = true;
      state.lastSentPercent = milestone;
      return milestone;
    }
    return null;
  }

  if (milestone > state.lastSentPercent) {
    state.lastSentPercent = milestone;
    return milestone;
  }

  return null;
}

/** Called on `ended`. Always counts the session and reports 100 if not yet reported. */
export function onWatchEnded(state, nowMs) {
  accumulate(state, nowMs);
  state.counted = true;
  if (state.lastSentPercent < 100) {
    state.lastSentPercent = 100;
    return 100;
  }
  return null;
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
