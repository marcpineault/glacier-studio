#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, loadDotEnv } from "./config.js";
import { StudioDb } from "./db.js";
import {
  clientIp,
  generateShareToken,
  hasPathTraversal,
  isSameOrigin,
  isValidObjectKey,
  PRIVATE_HEADERS,
  RateLimiter,
  timingSafeMatch,
} from "./security.js";
import { computeGetExpiresIn, createStorage, makeObjectKeys } from "./storage.js";
import {
  isValidToken,
  isValidUuid,
  isVideoAccessible,
  isVideoPlayable,
  parseSizeBytes,
  toIsoOrNull,
  toNullableInt,
  toVideoSummary,
  validateCompleteVideo,
  validateCreateVideo,
  validatePatchVideo,
  validateWatchProgress,
} from "./validation.js";
import {
  buildViewerCsp,
  buildViewerCss,
  renderUnavailablePage,
  renderViewerPage,
  VIEWER_JS_SOURCE,
  WATCH_TRACKER_JS_SOURCE,
} from "./viewer.js";

const MAX_API_JSON_BYTES = 16 * 1024;
const MAX_WATCH_JSON_BYTES = 1024;
const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    ...PRIVATE_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function sendEmpty(res, status, extraHeaders = {}) {
  res.writeHead(status, {
    ...PRIVATE_HEADERS,
    "Content-Length": "0",
    ...extraHeaders,
  });
  res.end();
}

function sendHtml(res, status, html, csp, headOnly = false) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    ...PRIVATE_HEADERS,
    "Content-Security-Policy": csp,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
  });
  res.end(headOnly ? undefined : body);
}

async function readJsonBody(req, maxBytes, { optional = false } = {}) {
  const declared = req.headers["content-length"];
  if (declared !== undefined) {
    const n = Number(declared);
    if (!Number.isSafeInteger(n) || n < 0) {
      return { ok: false, status: 400, error: "Invalid Content-Length." };
    }
    if (n > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large." };
    }
  }

  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        return { ok: false, status: 413, error: "Request body too large." };
      }
      chunks.push(chunk);
    }
  } catch {
    return { ok: false, status: 400, error: "Could not read request body." };
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    if (optional) return { ok: true, data: {} };
    return { ok: false, status: 400, error: "Request body is required." };
  }

  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON." };
  }
}

/** Create the Studio share server instance (without listening yet). */
export function createApp(config, { storage: customStorage } = {}) {
  const location = config.storageDriver === "s3"
    ? JSON.stringify([config.s3.endpoint, config.s3.bucket]) : "disk";
  const db = new StudioDb(path.join(config.dataDir, "studio.db"), location);
  const storage = customStorage ?? createStorage(config);
  const limiter = new RateLimiter();
  const viewerCss = Buffer.from(buildViewerCss(config.branding), "utf8");
  const viewerJs = Buffer.from(VIEWER_JS_SOURCE, "utf8");
  const watchTrackerJs = Buffer.from(WATCH_TRACKER_JS_SOURCE, "utf8");
  const viewerCsp = buildViewerCsp(null);
  const unavailableHtml = renderUnavailablePage(config.branding);

  // One server process per data directory. Acquire before the first storage
  // await, including verification, so a stale completion cannot win.
  const busy = new Set();
  async function exclusive(id, res, operation) {
    if (busy.has(id)) return sendEmpty(res, 409, { Connection: "close" });
    busy.add(id);
    try {
      await operation();
    } finally {
      busy.delete(id);
    }
  }

  const cleaning = new Map();
  function cleanup(keys) {
    return Promise.all(keys.filter(Boolean).map(key => {
      if (!cleaning.has(key)) {
        const task = Promise.resolve().then(async () => {
          if (!await storage.deleteObjects([key])) throw new Error();
          db.forget(key);
          return true;
        }).catch(() => {
          console.error("[studio-share] File cleanup pending. Check storage permissions and capacity.");
          return false;
        }).finally(() => cleaning.delete(key));
        cleaning.set(key, task);
      }
      return cleaning.get(key);
    }));
  }
  let stopping = false;
  let retrying = false;
  async function retryCleanup() {
    if (retrying) return;
    retrying = true;
    try {
      for (const key of db.retired()) {
        if (stopping) break;
        await cleanup([key]);
      }
    } catch {
      console.error("[studio-share] Cannot read cleanup queue.");
    } finally {
      retrying = false;
    }
  }
  void retryCleanup();
  const timer = setInterval(retryCleanup, 60_000).unref();

  function authorizeApi(req) {
    const ip = clientIp(req, config.trustProxy);
    if (!limiter.allow(`api:${ip}`, 120, 60_000)) {
      return { ok: false, status: 429, error: "Too many requests." };
    }

    const header = String(req.headers.authorization || "").trim();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const provided = match?.[1]?.trim();
    if (!provided || !timingSafeMatch(provided, config.secret)) {
      if (!limiter.allow(`api-bad-auth:${ip}`, 20, 15 * 60_000)) {
        return { ok: false, status: 429, error: "Too many failed attempts." };
      }
      return { ok: false, status: 401, error: "Unauthorized." };
    }
    return { ok: true };
  }

  async function handleRequest(req, res) {
    const method = req.method || "GET";
    const rawUrl = req.url || "/";
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL." });
      return;
    }

    if (hasPathTraversal(parsedUrl.pathname)) {
      sendJson(res, 400, { error: "Invalid path." });
      return;
    }

    const pathname = decodeURIComponent(parsedUrl.pathname);

    // Health check (for Docker HEALTHCHECK & reverse proxies)
    if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
      const payload = Buffer.from(JSON.stringify({ ok: true, storage: storage.driver }), "utf8");
      res.writeHead(200, {
        ...PRIVATE_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(payload.length),
      });
      res.end(method === "HEAD" ? undefined : payload);
      return;
    }

    // Disallow all crawlers; never list real video tokens.
    if (pathname === "/robots.txt" && (method === "GET" || method === "HEAD")) {
      const body = Buffer.from(ROBOTS_TXT, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(body.length),
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    // Self-hosted viewer static assets (zero third-party requests)
    if (pathname.startsWith("/assets/") && (method === "GET" || method === "HEAD")) {
      let body = null;
      let contentType = "";
      if (pathname === "/assets/viewer.css") {
        body = viewerCss;
        contentType = "text/css; charset=utf-8";
      } else if (pathname === "/assets/viewer.js") {
        body = viewerJs;
        contentType = "application/javascript; charset=utf-8";
      } else if (pathname === "/assets/watch-tracker.js") {
        body = watchTrackerJs;
        contentType = "application/javascript; charset=utf-8";
      }
      if (!body) {
        sendEmpty(res, 404);
        return;
      }
      res.writeHead(200, {
        ...PRIVATE_HEADERS,
        "Cache-Control": "no-cache",
        "Content-Type": contentType,
        "Content-Length": String(body.length),
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    // Signed upload endpoint: PUT /api/studio/upload/<videoId>/<file>
    if (pathname.startsWith("/api/studio/upload/")) {
      if (method !== "PUT") {
        sendJson(res, 405, { error: "Method not allowed." });
        return;
      }
      const key = `studio/${pathname.slice("/api/studio/upload/".length)}`;
      if (!isValidObjectKey(key)) {
        sendJson(res, 400, { error: "Invalid upload key." });
        return;
      }
      const id = key.split("/")[1];
      await storage.handleUpload(req, res, key, parsedUrl.searchParams, write =>
        exclusive(id, res, async () => {
          const row = db.getById(id);
          const allowed = row?.pending_storage_key
            ? [row.pending_storage_key, row.pending_poster_key]
            : row?.status === "uploading" ? [row.storage_key, row.poster_key] : [];
          if (!allowed.includes(key)) return sendEmpty(res, 409, { Connection: "close" });
          await write();
        }));

      return;
    }

    // Signed media endpoint: GET/HEAD /api/studio/media/<videoId>/<file>
    if (pathname.startsWith("/api/studio/media/")) {
      if (method !== "GET" && method !== "HEAD") {
        sendEmpty(res, 405);
        return;
      }
      const key = `studio/${pathname.slice("/api/studio/media/".length)}`;
      if (!isValidObjectKey(key)) {
        sendEmpty(res, 404);
        return;
      }
      await storage.handleMedia(req, res, key, parsedUrl.searchParams, (objKey) => {
        const row = db.getByLiveObjectKey(objKey);
        return isVideoPlayable(row);
      });
      return;
    }

    // Management API: /api/studio/videos
    if (pathname === "/api/studio/videos") {
      const auth = authorizeApi(req);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return;
      }

      if (method === "GET") {
        const rows = db.listVideos();
        sendJson(res, 200, { videos: rows.map((r) => toVideoSummary(r, config.publicUrl)) });
        return;
      }

      if (method === "POST") {
        const parsed = await readJsonBody(req, MAX_API_JSON_BYTES);
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error });
          return;
        }
        const valid = validateCreateVideo(parsed.data, config.maxVideoBytes);
        if (!valid.ok) {
          sendJson(res, valid.status, { error: valid.error });
          return;
        }

        const id = randomUUID();
        const token = generateShareToken();
        const { storageKey, posterKey } = makeObjectKeys(id);
        const putUrls = storage.createPutUrls({ storageKey, posterKey });
        const nowIso = new Date().toISOString();
        const expiresAtIso = valid.data.expiresAt ? valid.data.expiresAt.toISOString() : null;

        db.createVideo({
          id,
          token,
          title: valid.data.title,
          storageKey,
          posterKey,
          durationMs: valid.data.durationMs,
          sizeBytes: valid.data.sizeBytes,
          cta: valid.data.cta,
          createdAt: nowIso,
          expiresAt: expiresAtIso,
        });

        sendJson(res, 201, {
          id,
          url: `${config.publicUrl}/v/${token}`,
          uploadUrl: putUrls.uploadUrl,
          posterUploadUrl: putUrls.posterUploadUrl,
          expiresAt: expiresAtIso,
        });
        return;
      }

      sendJson(res, 405, { error: "Method not allowed." });
      return;
    }

    // Management API: /api/studio/videos/:id[/upload-url | /complete]
    const videoRoute = /^\/api\/studio\/videos\/([^/]+)(?:\/(upload-url|complete))?$/.exec(pathname);
    if (videoRoute) {
      const auth = authorizeApi(req);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return;
      }

      const id = videoRoute[1];
      const action = videoRoute[2] || "";
      if (!isValidUuid(id)) {
        sendJson(res, 404, { error: "Video not found." });
        return;
      }

      if (action === "upload-url") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method not allowed." });
          return;
        }
        const parsed = await readJsonBody(req, 4096, { optional: true });
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error });
          return;
        }
        if (
          parsed.data &&
          typeof parsed.data === "object" &&
          parsed.data.sizeBytes !== undefined &&
          parsed.data.sizeBytes !== null
        ) {
          const sizeCheck = parseSizeBytes(parsed.data.sizeBytes, config.maxVideoBytes);
          if (!sizeCheck.ok) {
            sendJson(res, sizeCheck.status, { error: sizeCheck.error });
            return;
          }
        }

        const row = db.getById(id);
        if (!row) {
          sendJson(res, 404, { error: "Video not found." });
          return;
        }

        const { storageKey, posterKey } = makeObjectKeys(id);
        const putUrls = storage.createPutUrls({ storageKey, posterKey });
        const prevPending = [row.pending_storage_key, row.pending_poster_key];
        if (busy.has(id)) return sendEmpty(res, 409);
        db.retire(prevPending, () => db.setPendingKeys(id, storageKey, posterKey));
        await cleanup(prevPending);

        sendJson(res, 200, {
          uploadUrl: putUrls.uploadUrl,
          posterUploadUrl: putUrls.posterUploadUrl,
        });
        return;
      }

      if (action === "complete") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method not allowed." });
          return;
        }
        const parsed = await readJsonBody(req, 4096);
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error });
          return;
        }
        const valid = validateCompleteVideo(parsed.data, config.maxVideoBytes);
        if (!valid.ok) {
          sendJson(res, valid.status, { error: valid.error });
          return;
        }

        return exclusive(id, res, async () => {
          const row = db.getById(id);
          if (!row) {
            sendJson(res, 404, { error: "Video not found." });
            return;
          }

          const hasPending = Boolean(row.pending_storage_key);
          const targetStorageKey = row.pending_storage_key || row.storage_key;
          const targetPosterKey = hasPending ? row.pending_poster_key ?? null : row.poster_key;

          const videoHead = await storage.headObject(targetStorageKey);
          if (!videoHead.exists) {
            sendJson(res, 409, { error: "Uploaded video was not found in storage." });
            return;
          }
          if (videoHead.contentLength !== valid.data.sizeBytes) {
            sendJson(res, 409, { error: "Uploaded video size does not match." });
            return;
          }

          let verifiedPosterKey = null;
          if (targetPosterKey) {
            const posterHead = await storage.headObject(targetPosterKey);
            if (!posterHead.exists && posterHead.status !== 404) return sendEmpty(res, 502);
            if (posterHead.exists) verifiedPosterKey = targetPosterKey;
          }

          const replaced = [row.storage_key, row.poster_key, row.pending_poster_key]
            .filter(key => key && key !== targetStorageKey && key !== verifiedPosterKey);
          const updated = db.retire(replaced, () => db.completeVideo({
            id,
            storageKey: targetStorageKey,
            posterKey: verifiedPosterKey,
            durationMs: valid.data.durationMs,
            sizeBytes: valid.data.sizeBytes,
            uploadedAt: new Date().toISOString(),
          }));

          await cleanup(replaced);

          sendJson(res, 200, {
            ok: true,
            id: row.id,
            url: `${config.publicUrl}/v/${row.token}`,
            status: "live",
            durationMs: toNullableInt(updated?.duration_ms),
            sizeBytes: toNullableInt(updated?.size_bytes) ?? valid.data.sizeBytes,
            uploadedAt: toIsoOrNull(updated?.uploaded_at),
          });
        });
      }

      if (method === "PATCH") {
        const parsed = await readJsonBody(req, MAX_API_JSON_BYTES);
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error });
          return;
        }
        const valid = validatePatchVideo(parsed.data);
        if (!valid.ok) {
          sendJson(res, valid.status, { error: valid.error });
          return;
        }

        const updated = db.patchVideo(id, valid.data, new Date().toISOString());
        if (!updated) {
          sendJson(res, 404, { error: "Video not found." });
          return;
        }
        sendJson(res, 200, toVideoSummary(updated, config.publicUrl));
        return;
      }

      if (method === "DELETE") {
        const row = db.getById(id);
        if (!row) {
          sendJson(res, 404, { error: "Video not found." });
          return;
        }

        if (busy.has(id)) return sendEmpty(res, 409);
        const keys = [row.storage_key, row.poster_key, row.pending_storage_key, row.pending_poster_key];
        db.retire(keys, () => db.deleteVideo(id));
        const results = await cleanup(keys);
        if (results.includes(false)) {
          sendJson(res, 202, { ok: true, id, cleanupPending: true });
          return;
        }

        sendJson(res, 200, { ok: true, id });
        return;
      }

      sendJson(res, 405, { error: "Method not allowed." });
      return;
    }

    // Watch API: GET /api/studio/watch?t=<token> and POST /api/studio/watch
    if (pathname === "/api/studio/watch") {
      const ip = clientIp(req, config.trustProxy);

      if (method === "GET") {
        const token = parsedUrl.searchParams.get("t");
        if (!isValidToken(token)) {
          sendEmpty(res, 404);
          return;
        }
        if (!limiter.allow(`watch-get:${ip}`, 120, 60_000)) {
          sendEmpty(res, 429);
          return;
        }

        const row = db.getByToken(token);
        if (!row || !isVideoAccessible(row)) {
          sendEmpty(res, 404);
          return;
        }

        const meta = {
          title: row.title,
          createdAt: toIsoOrNull(row.created_at),
          durationMs: toNullableInt(row.duration_ms),
          cta: row.cta === "book" ? "book" : null,
        };

        if (row.status === "uploading") {
          sendJson(res, 200, { status: "uploading", ...meta });
          return;
        }

        const signed = storage.createGetUrls({
          storageKey: row.storage_key,
          posterKey: row.poster_key,
          expiresIn: computeGetExpiresIn(row.expires_at),
        });
        sendJson(res, 200, {
          status: "live",
          ...meta,
          src: signed.src,
          poster: signed.poster,
        });
        return;
      }

      if (method === "POST") {
        if (!isSameOrigin(req, config.publicUrl)) {
          sendEmpty(res, 403);
          return;
        }
        const parsed = await readJsonBody(req, MAX_WATCH_JSON_BYTES);
        if (!parsed.ok) {
          sendEmpty(res, parsed.status);
          return;
        }
        const valid = validateWatchProgress(parsed.data);
        if (!valid.ok) {
          sendEmpty(res, valid.status);
          return;
        }
        if (
          !limiter.allow(`watch-post-ip:${ip}`, 300, 3_600_000) ||
          !limiter.allow(`watch-post-tok:${valid.data.token}`, 120, 3_600_000)
        ) {
          sendEmpty(res, 429);
          return;
        }

        const row = db.getByToken(valid.data.token);
        if (!row || !isVideoPlayable(row)) {
          sendEmpty(res, 404);
          return;
        }

        db.recordView(row.id, valid.data.session, valid.data.percent, new Date().toISOString());
        sendJson(res, 200, { ok: true });
        return;
      }

      sendEmpty(res, 405);
      return;
    }

    // Poster redirect: GET /v/:token/poster.jpg
    const posterRoute = /^\/v\/([^/]+)\/poster\.jpg$/.exec(pathname);
    if (posterRoute && (method === "GET" || method === "HEAD")) {
      const token = posterRoute[1];
      if (!isValidToken(token)) {
        sendEmpty(res, 404);
        return;
      }
      const ip = clientIp(req, config.trustProxy);
      if (!limiter.allow(`poster:${ip}`, 120, 60_000)) {
        sendEmpty(res, 429);
        return;
      }

      const row = db.getByToken(token);
      if (!row || !isVideoPlayable(row) || !row.poster_key) {
        sendEmpty(res, 404);
        return;
      }

      const posterUrl = storage.createPosterUrl({
        posterKey: row.poster_key,
        expiresIn: computeGetExpiresIn(row.expires_at),
      });
      if (!posterUrl) {
        sendEmpty(res, 404);
        return;
      }

      sendEmpty(res, 302, { Location: posterUrl });
      return;
    }

    // Viewer page: GET /v/:token
    const viewerRoute = /^\/v\/([^/]+)$/.exec(pathname);
    if (viewerRoute && (method === "GET" || method === "HEAD")) {
      const token = viewerRoute[1];
      const headOnly = method === "HEAD";
      if (!isValidToken(token)) {
        sendHtml(res, 404, unavailableHtml, viewerCsp, headOnly);
        return;
      }

      const row = db.getByToken(token);
      if (!row || !isVideoAccessible(row)) {
        sendHtml(res, 404, unavailableHtml, viewerCsp, headOnly);
        return;
      }

      let src = null;
      let poster = null;
      if (row.status === "live") {
        const signed = storage.createGetUrls({
          storageKey: row.storage_key,
          posterKey: row.poster_key,
          expiresIn: computeGetExpiresIn(row.expires_at),
        });
        src = signed.src;
        poster = signed.poster;
      }

      const html = renderViewerPage({
        branding: config.branding,
        initial: {
          token,
          status: row.status,
          title: row.title,
          createdAt: toIsoOrNull(row.created_at),
          durationMs: toNullableInt(row.duration_ms),
          cta: row.cta === "book" ? "book" : null,
          src,
          poster,
        },
      });
      sendHtml(res, 200, html, viewerCsp, headOnly);
      return;
    }

    // Everything else: calm 404 (no directory or root index exposing info)
    if (method === "GET" || method === "HEAD") {
      sendHtml(res, 404, unavailableHtml, viewerCsp, method === "HEAD");
      return;
    }
    sendEmpty(res, 404);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (res.destroyed) return;
      console.error("[studio-share] Request failed.");
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error." });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });

  // Allow long streaming video uploads without premature timeouts while still bounding header waits.
  server.requestTimeout = 2 * 60 * 60_000;
  server.setTimeout(60_000);
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  async function close() {
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
    stopping = true;
    clearInterval(timer);
    await Promise.all(cleaning.values());
    db.close();
  }

  return { server, db, storage, config, close };
}

/** Start listening and return the bound address + helper handles. */
export async function startServer(config, opts = {}) {
  const app = createApp(config, opts);
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(config.port, config.host, () => {
      app.server.off("error", reject);
      resolve();
    });
  });
  const addr = app.server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : config.port;
  const boundHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const localUrl = `http://${boundHost}:${boundPort}`;
  if (config.port === 0 && config.publicUrl === "http://localhost:3000") {
    config.publicUrl = localUrl;
    app.storage.publicUrl = localUrl;
  }
  return { ...app, port: boundPort, url: localUrl };
}

// CLI entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDotEnv(path.resolve(process.cwd(), ".env"));
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  process.umask(0o077);
  const running = await startServer(config);
  process.stderr.write(
    `[studio-share] listening on http://${config.host}:${running.port} (public=${config.publicUrl}, storage=${config.storageDriver})\n`,
  );

  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[studio-share] shutting down (${sig})...\n`);
    running
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
