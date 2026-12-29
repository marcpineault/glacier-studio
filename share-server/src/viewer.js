import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDate, formatDuration, STUDIO_SPEEDS } from "./watch-tracker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const VIEWER_CSS_BASE = fs.readFileSync(path.join(PUBLIC_DIR, "viewer.css"), "utf8");
export const VIEWER_JS_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, "viewer.js"), "utf8");
export const WATCH_TRACKER_JS_SOURCE = fs.readFileSync(path.join(__dirname, "watch-tracker.js"), "utf8");

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScriptTag(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Build the themed CSS asset with server-validated accent color variables. */
export function buildViewerCss(branding) {
  const vars = `:root {
  --bg: #f7f8fa;
  --surface: #ffffff;
  --ink: #0f172a;
  --ink-muted: #475569;
  --border: rgba(15, 23, 42, 0.09);
  --border-strong: rgba(15, 23, 42, 0.18);
  --accent: ${branding.accentColor};
  --accent-hover: ${branding.accentHover};
  --accent-ink: ${branding.accentInk};
}\n\n`;
  return vars + VIEWER_CSS_BASE;
}

/** Build Content-Security-Policy header: zero third-party scripts, fonts, or trackers. */
export function buildViewerCsp(mediaOrigin) {
  const mediaSrc = mediaOrigin ? `'self' ${mediaOrigin}` : "'self'";
  const imgSrc = mediaOrigin ? `'self' ${mediaOrigin} data:` : "'self' data:";
  return [
    "default-src 'none'",
    "style-src 'self'",
    "script-src 'self'",
    `media-src ${mediaSrc}`,
    `img-src ${imgSrc}`,
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

function renderShell({ branding, bodyHtml, includeScript = false }) {
  const headerName = branding.displayName || "Glacier Studio";
  // Generic metadata only: never include video title or private token in <title> or OG tags.
  const genericTitle = branding.displayName ? `A video from ${branding.displayName}` : "Shared video";
  const genericDesc = branding.displayName
    ? `A private video shared by ${branding.displayName}.`
    : "A private shared video.";
  const footerText = branding.displayName ? `Private video \u00B7 ${branding.displayName}` : "Private video";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(genericTitle)}</title>
  <meta name="description" content="${escapeHtml(genericDesc)}">
  <meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
  <meta name="referrer" content="no-referrer">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(genericTitle)}">
  <meta property="og:description" content="${escapeHtml(genericDesc)}">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${escapeHtml(genericTitle)}">
  <meta name="twitter:description" content="${escapeHtml(genericDesc)}">
  <link rel="stylesheet" href="/assets/viewer.css">
</head>
<body>
  <header class="site-header">
    <div class="container header-inner">
      <span class="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M8 5.14v14l11-7-11-7z"/></svg>
      </span>
      <span class="brand-name">${escapeHtml(headerName)}</span>
    </div>
  </header>

  <main class="container main-wrap">
    ${bodyHtml}
  </main>

  <footer class="site-footer">
    <p>${escapeHtml(footerText)}</p>
  </footer>
  ${includeScript ? '<script type="module" src="/assets/viewer.js"></script>' : ""}
</body>
</html>
`;
}

function renderUnavailableCard(branding, extraClasses = "") {
  return `<div id="unavailable-view" class="state-card unavailable-card${extraClasses ? ` ${extraClasses}` : ""}">
      <div class="accent-bar" aria-hidden="true"></div>
      <h1 class="state-title">Video unavailable</h1>
      <p class="state-body">${escapeHtml(branding.unavailableMessage)}</p>
    </div>`;
}

/** Render the calm 404 page (identical for invalid, switched-off, or expired links). */
export function renderUnavailablePage(branding) {
  return renderShell({
    branding,
    bodyHtml: renderUnavailableCard(branding),
    includeScript: false,
  });
}

/** Render the private viewer page for an accessible video (status "uploading" or "live"). */
export function renderViewerPage({ branding, initial }) {
  const isUploading = initial.status === "uploading";
  const dateLabel = formatDate(initial.createdAt, "UTC");
  const durLabel = formatDuration(initial.durationMs);
  const metaParts = [dateLabel, durLabel].filter(Boolean);
  const metaText = metaParts.join(" \u00B7 ");

  const ctaConfigured = Boolean(branding.ctaText && branding.ctaUrl);
  const showCta = ctaConfigured && initial.cta === "book";

  const speedButtonsHtml = STUDIO_SPEEDS.map(
    (r) =>
      `<button type="button" class="btn btn-speed" data-speed="${r}" aria-pressed="${r === 1 ? "true" : "false"}">${r}&times;</button>`,
  ).join("");

  const senderHtml = branding.displayName
    ? `<p class="video-sender">From ${escapeHtml(branding.displayName)}</p>`
    : "";

  const srcAttr = !isUploading && initial.src ? ` src="${escapeHtml(initial.src)}"` : "";
  const posterAttr = !isUploading && initial.poster ? ` poster="${escapeHtml(initial.poster)}"` : "";

  const bodyHtml = `
    <article id="video-article">
      <div class="video-header">
        ${senderHtml}
        <h1 id="video-title" class="video-title">${escapeHtml(initial.title)}</h1>
        <p id="video-meta" class="video-meta${metaText ? "" : " hidden"}">${escapeHtml(metaText)}</p>
      </div>

      <p id="status-notice" class="sr-only" aria-live="polite"></p>

      <div id="uploading-view" class="state-card uploading-card${isUploading ? "" : " hidden"}">
        <div class="spinner" role="status" aria-label="Preparing your video"></div>
        <h2 class="state-title">Your video is almost ready</h2>
        <p class="state-body">The video is still uploading. This page checks on its own every few seconds, so you don&rsquo;t need to refresh.</p>
      </div>

      <div id="live-view" class="${isUploading ? "hidden" : ""}">
        <div class="player-frame">
          <video
            id="studio-video"
            class="player-video"
            controls
            playsinline
            webkit-playsinline
            preload="metadata"${srcAttr}${posterAttr}
          ></video>

          <button id="play-overlay" type="button" class="play-overlay">
            <span class="play-circle" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M8 5.14v14l11-7-11-7z"/></svg>
            </span>
            <span class="play-label">Play video</span>
          </button>
        </div>

        <div id="error-banner" role="alert" class="error-banner hidden">
          <p>We had trouble playing this video. Tap below to reconnect.</p>
          <button id="retry-btn" type="button" class="btn btn-primary">Try again</button>
        </div>

        <div class="controls-bar">
          <div class="speed-group" role="group" aria-label="Playback speed">
            <span class="speed-label">Speed</span>
            <div class="speed-buttons">${speedButtonsHtml}</div>
          </div>

          <button id="fullscreen-btn" type="button" class="btn btn-fullscreen">
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M8 3H5a2 2 0 0 0-2 2v3" />
              <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
              <path d="M3 16v3a2 2 0 0 0 2 2h3" />
              <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
            </svg>
            <span>Full screen</span>
          </button>
        </div>

        ${
          ctaConfigured
            ? `<div id="cta-card" class="cta-card${showCta ? "" : " hidden"}" data-configured="1">
          <p class="cta-prompt">${escapeHtml(branding.ctaPrompt)}</p>
          <a href="${escapeHtml(branding.ctaUrl)}" class="btn btn-primary" rel="noopener noreferrer">${escapeHtml(branding.ctaText)}</a>
        </div>`
            : ""
        }
      </div>
    </article>

    ${renderUnavailableCard(branding, "hidden")}

    <script id="studio-initial" type="application/json">${safeJsonForScriptTag(initial)}</script>
  `;

  return renderShell({
    branding,
    bodyHtml,
    includeScript: true,
  });
}
