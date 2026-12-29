import {
  createWatchTracker,
  formatDate,
  formatDuration,
  onWatchEnded,
  onWatchPause,
  onWatchPlaying,
  onWatchTimeUpdate,
} from "/assets/watch-tracker.js";

function makeSessionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readInitialData() {
  const el = document.getElementById("studio-initial");
  if (!el) return null;
  try {
    return JSON.parse(el.textContent || "");
  } catch {
    return null;
  }
}

const initial = readInitialData();
if (initial) {
  const state = {
    viewState: initial.status,
    title: initial.title || "",
    createdAt: initial.createdAt || null,
    durationMs: initial.durationMs ?? null,
    cta: initial.cta || null,
    src: initial.src || null,
    poster: initial.poster || null,
    speed: 1,
    hasStarted: false,
    isPlaying: false,
    refreshing: false,
    lastRefreshAt: 0,
    refreshCount: 0,
    pendingSeek: null,
    sessionId: null,
    tracker: createWatchTracker(),
    pollTimer: null,
  };

  const els = {
    article: document.getElementById("video-article"),
    unavailable: document.getElementById("unavailable-view"),
    uploading: document.getElementById("uploading-view"),
    live: document.getElementById("live-view"),
    title: document.getElementById("video-title"),
    meta: document.getElementById("video-meta"),
    statusNotice: document.getElementById("status-notice"),
    video: document.getElementById("studio-video"),
    playOverlay: document.getElementById("play-overlay"),
    errorBanner: document.getElementById("error-banner"),
    retryBtn: document.getElementById("retry-btn"),
    speedButtons: Array.from(document.querySelectorAll("[data-speed]")),
    fullscreenBtn: document.getElementById("fullscreen-btn"),
    ctaCard: document.getElementById("cta-card"),
  };

  function announce(msg) {
    if (els.statusNotice) els.statusNotice.textContent = msg;
  }

  function renderMeta() {
    if (els.title) els.title.textContent = state.title;
    if (!els.meta) return;
    const parts = [];
    const dateLabel = formatDate(state.createdAt);
    const durLabel = formatDuration(state.durationMs);
    if (dateLabel) parts.push(dateLabel);
    if (durLabel) parts.push(durLabel);
    els.meta.textContent = parts.join(" \u00B7 ");
    els.meta.classList.toggle("hidden", parts.length === 0);
  }

  function showUnavailable() {
    state.viewState = "unavailable";
    stopPolling();
    els.article?.classList.add("hidden");
    els.unavailable?.classList.remove("hidden");
  }

  function updateCtaVisibility() {
    if (!els.ctaCard) return;
    const canShow = els.ctaCard.dataset.configured === "1" && state.cta === "book";
    els.ctaCard.classList.toggle("hidden", !canShow);
  }

  function syncSpeedButtons() {
    for (const btn of els.speedButtons) {
      const val = Number(btn.dataset.speed);
      btn.setAttribute("aria-pressed", val === state.speed ? "true" : "false");
    }
  }

  function reportProgress(percent) {
    if (!state.sessionId) state.sessionId = makeSessionId();
    fetch("/api/studio/watch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        t: initial.token,
        session: state.sessionId,
        percent,
      }),
      keepalive: true,
    }).catch(() => {
      // View tracking must never disrupt video playback.
    });
  }

  function stopPolling() {
    if (state.pollTimer !== null) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function enterLiveView(autoAttemptPlay) {
    state.viewState = "live";
    stopPolling();
    els.uploading?.classList.add("hidden");
    els.live?.classList.remove("hidden");
    renderMeta();
    updateCtaVisibility();

    const video = els.video;
    if (!video || !state.src) return;
    if (state.poster) {
      video.poster = state.poster;
    } else {
      video.removeAttribute("poster");
    }
    if (video.getAttribute("src") !== state.src) {
      video.setAttribute("src", state.src);
    }

    if (autoAttemptPlay) {
      const p = video.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          state.hasStarted = true;
          els.playOverlay?.classList.add("hidden");
        }).catch(() => {
          // Autoplay blocked by browser policy; the Play button stays ready.
        });
      }
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = window.setInterval(async () => {
      try {
        const res = await fetch(`/api/studio/watch?t=${encodeURIComponent(initial.token)}`, {
          cache: "no-store",
        });
        if (res.status === 404) {
          showUnavailable();
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        if (data.status === "live" && data.src) {
          if (data.title) state.title = data.title;
          if (data.createdAt !== undefined) state.createdAt = data.createdAt;
          if (data.durationMs !== undefined) state.durationMs = data.durationMs;
          if (data.cta !== undefined) state.cta = data.cta;
          state.src = data.src;
          state.poster = data.poster ?? null;
          announce("Your video is ready to play.");
          enterLiveView(true);
        }
      } catch {
        // Keep polling on transient network hiccups.
      }
    }, 5000);
  }

  async function refreshSignedUrl(manual) {
    const now = Date.now();
    if (!manual && (state.refreshCount >= 2 || now - state.lastRefreshAt < 15_000)) {
      els.errorBanner?.classList.remove("hidden");
      return;
    }
    state.lastRefreshAt = now;
    if (!manual) state.refreshCount += 1;

    const video = els.video;
    const resumeTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const shouldResume = Boolean(state.isPlaying || state.hasStarted || manual);

    state.refreshing = true;
    if (els.retryBtn) {
      els.retryBtn.disabled = true;
      els.retryBtn.textContent = "Reconnecting...";
    }
    els.errorBanner?.classList.add("hidden");

    try {
      const res = await fetch(`/api/studio/watch?t=${encodeURIComponent(initial.token)}`, {
        cache: "no-store",
      });
      if (res.status === 404) {
        showUnavailable();
        return;
      }
      if (!res.ok) {
        els.errorBanner?.classList.remove("hidden");
        return;
      }
      const data = await res.json();
      if (data.status === "live" && data.src && video) {
        state.pendingSeek = { time: resumeTime, resume: shouldResume, speed: state.speed };
        const sameUrl = data.src === state.src;
        state.src = data.src;
        state.poster = data.poster ?? null;
        if (state.poster) video.poster = state.poster;
        video.setAttribute("src", state.src);
        if (sameUrl) video.load();
        announce("Video connection refreshed.");
      } else {
        els.errorBanner?.classList.remove("hidden");
      }
    } catch {
      els.errorBanner?.classList.remove("hidden");
    } finally {
      state.refreshing = false;
      if (els.retryBtn) {
        els.retryBtn.disabled = false;
        els.retryBtn.textContent = "Try again";
      }
    }
  }

  // Bind controls
  els.playOverlay?.addEventListener("click", () => {
    const video = els.video;
    if (!video) return;
    els.errorBanner?.classList.add("hidden");
    video.playbackRate = state.speed;
    const p = video.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        state.hasStarted = true;
        els.playOverlay?.classList.add("hidden");
      }).catch(() => {
        // Keep overlay visible if playback could not start.
      });
    } else {
      state.hasStarted = true;
      els.playOverlay?.classList.add("hidden");
    }
  });

  els.retryBtn?.addEventListener("click", () => {
    void refreshSignedUrl(true);
  });

  for (const btn of els.speedButtons) {
    btn.addEventListener("click", () => {
      const next = Number(btn.dataset.speed);
      if (!Number.isFinite(next) || next <= 0) return;
      state.speed = next;
      syncSpeedButtons();
      if (els.video) els.video.playbackRate = next;
    });
  }

  els.fullscreenBtn?.addEventListener("click", () => {
    const video = els.video;
    if (!video) return;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
      return;
    }
    if (typeof video.requestFullscreen === "function") {
      video.requestFullscreen().catch(() => {
        if (typeof video.webkitEnterFullscreen === "function") {
          video.webkitEnterFullscreen();
        }
      });
      return;
    }
    if (typeof video.webkitEnterFullscreen === "function") {
      video.webkitEnterFullscreen();
    } else if (typeof video.webkitRequestFullscreen === "function") {
      video.webkitRequestFullscreen();
    }
  });

  // Video element events
  if (els.video) {
    els.video.addEventListener("loadedmetadata", () => {
      const video = els.video;
      video.playbackRate = state.speed;
      if (!state.durationMs && Number.isFinite(video.duration) && video.duration > 0) {
        state.durationMs = Math.round(video.duration * 1000);
        renderMeta();
      }
      if (state.pendingSeek) {
        const pending = state.pendingSeek;
        state.pendingSeek = null;
        const target =
          Number.isFinite(video.duration) && video.duration > 0
            ? Math.min(pending.time, Math.max(0, video.duration - 0.5))
            : pending.time;
        if (target > 0) {
          try {
            video.currentTime = target;
          } catch {
            // Seek best-effort
          }
        }
        video.playbackRate = pending.speed;
        if (pending.resume) {
          video.play().catch(() => {});
        }
      }
    });

    els.video.addEventListener("playing", () => {
      els.video.playbackRate = state.speed;
      state.hasStarted = true;
      state.isPlaying = true;
      state.refreshCount = 0;
      els.playOverlay?.classList.add("hidden");
      els.errorBanner?.classList.add("hidden");
      onWatchPlaying(state.tracker, Date.now());
    });

    const onPauseLike = () => {
      state.isPlaying = false;
      onWatchPause(state.tracker, Date.now());
    };
    els.video.addEventListener("pause", onPauseLike);
    els.video.addEventListener("waiting", () => onWatchPause(state.tracker, Date.now()));
    els.video.addEventListener("stalled", () => onWatchPause(state.tracker, Date.now()));
    els.video.addEventListener("seeking", () => onWatchPause(state.tracker, Date.now()));

    els.video.addEventListener("timeupdate", () => {
      const video = els.video;
      const milestone = onWatchTimeUpdate(state.tracker, {
        currentTime: video.currentTime,
        duration: video.duration,
        paused: video.paused,
        seeking: video.seeking,
        nowMs: Date.now(),
      });
      if (milestone !== null) {
        reportProgress(milestone);
      }
    });

    els.video.addEventListener("ended", () => {
      state.isPlaying = false;
      const milestone = onWatchEnded(state.tracker, Date.now());
      if (milestone !== null) {
        reportProgress(milestone);
      }
    });

    els.video.addEventListener("error", () => {
      if (state.src) {
        void refreshSignedUrl(false);
      }
    });
  }

  // Initial render
  renderMeta();
  syncSpeedButtons();
  updateCtaVisibility();

  if (state.viewState === "uploading") {
    startPolling();
  }
}
