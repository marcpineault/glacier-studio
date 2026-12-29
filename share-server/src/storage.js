import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DEFAULT_EXPIRES_SECONDS,
  presignDeleteUrl,
  presignGetUrl,
  presignHeadUrl,
  presignPutUrl,
} from "./s3-presign.js";
import {
  PRIVATE_HEADERS,
  resolveSafeObjectPath,
  signDiskMediaUrl,
  signDiskUploadUrl,
  verifyDiskMediaSignature,
  verifyDiskUploadSignature,
} from "./security.js";

export const MAX_POSTER_BYTES = 10 * 1024 * 1024; // 10 MiB
const SHORT_OP_EXPIRES_SECONDS = 5 * 60;

/** Generate fresh random object keys for a video and its poster image. */
export function makeObjectKeys(videoId) {
  const rand = randomBytes(16).toString("hex");
  return {
    storageKey: `studio/${videoId}/${rand}.mp4`,
    posterKey: `studio/${videoId}/${rand}.jpg`,
  };
}

/** Compute GET URL lifetime: up to 6 hours, capped at remaining time before expiresAt. */
export function computeGetExpiresIn(expiresAt, now = new Date()) {
  if (!expiresAt) return DEFAULT_EXPIRES_SECONDS;
  const expMs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expMs)) return DEFAULT_EXPIRES_SECONDS;
  const remaining = Math.floor((expMs - now.getTime()) / 1000);
  return Math.max(60, Math.min(DEFAULT_EXPIRES_SECONDS, remaining));
}

/**
 * Parse a single HTTP Range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
 * Returns:
 * - `{ kind: "none" }` when no valid single Range header is present (serve 200)
 * - `{ kind: "range", start, end }` when satisfiable (serve 206)
 * - `{ kind: "invalid" }` when unsatisfiable (serve 416)
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== "string") return { kind: "none" };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return { kind: "none" };
  const spec = trimmed.slice(6).trim();
  // Multiple ranges (comma-separated): fall back to full 200 response per RFC 9110.
  if (spec.includes(",")) return { kind: "none" };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: "invalid" };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { kind: "invalid" };
  if (totalSize <= 0) return { kind: "invalid" };

  if (!startStr) {
    // Suffix range: bytes=-N
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    const start = Math.max(0, totalSize - suffix);
    return { kind: "range", start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "invalid" };
  }
  const end = endStr ? Number(endStr) : totalSize - 1;
  if (!Number.isSafeInteger(end) || end < start) return { kind: "invalid" };

  return { kind: "range", start, end: Math.min(end, totalSize - 1) };
}

/**
 * Local disk storage backend.
 * - Streams uploads directly to temporary files on disk with strict byte limits (never buffered in memory).
 * - Atomically renames completed uploads so readers never observe partial files.
 * - Serves video/poster playback with full HTTP Range (206) support for iOS Safari seeking.
 */
export class DiskStorage {
  constructor({ dataDir, publicUrl, secret, maxVideoBytes }) {
    this.driver = "disk";
    this.objectsRoot = path.resolve(dataDir, "objects");
    this.publicUrl = publicUrl;
    this.secret = secret;
    this.maxVideoBytes = maxVideoBytes;
    fs.mkdirSync(this.objectsRoot, { recursive: true });
  }

  createPutUrls({ storageKey, posterKey, now = new Date() }) {
    const exp = Math.floor(now.getTime() / 1000) + DEFAULT_EXPIRES_SECONDS;
    return {
      uploadUrl: signDiskUploadUrl({
        publicUrl: this.publicUrl,
        key: storageKey,
        maxBytes: this.maxVideoBytes,
        expiresAtSec: exp,
        secret: this.secret,
      }),
      posterUploadUrl: signDiskUploadUrl({
        publicUrl: this.publicUrl,
        key: posterKey,
        maxBytes: MAX_POSTER_BYTES,
        expiresAtSec: exp,
        secret: this.secret,
      }),
    };
  }

  createGetUrls({ storageKey, posterKey, expiresIn = DEFAULT_EXPIRES_SECONDS, now = new Date() }) {
    const exp = Math.floor(now.getTime() / 1000) + expiresIn;
    return {
      src: signDiskMediaUrl({
        publicUrl: this.publicUrl,
        key: storageKey,
        expiresAtSec: exp,
        secret: this.secret,
      }),
      poster: posterKey
        ? signDiskMediaUrl({
            publicUrl: this.publicUrl,
            key: posterKey,
            expiresAtSec: exp,
            secret: this.secret,
          })
        : null,
    };
  }

  createPosterUrl({ posterKey, expiresIn = DEFAULT_EXPIRES_SECONDS, now = new Date() }) {
    if (!posterKey) return null;
    const exp = Math.floor(now.getTime() / 1000) + expiresIn;
    return signDiskMediaUrl({
      publicUrl: this.publicUrl,
      key: posterKey,
      expiresAtSec: exp,
      secret: this.secret,
    });
  }

  async headObject(key) {
    let filePath;
    try {
      filePath = resolveSafeObjectPath(this.objectsRoot, key);
    } catch {
      return { exists: false, status: 400 };
    }
    try {
      const st = await fsp.stat(filePath);
      if (!st.isFile()) return { exists: false, status: 404 };
      return { exists: true, contentLength: st.size };
    } catch (err) {
      if (err && err.code === "ENOENT") return { exists: false, status: 404 };
      return { exists: false, error: true };
    }
  }

  async deleteObjects(keys) {
    const unique = [...new Set(keys.filter((k) => typeof k === "string" && k.trim()))];
    let allOk = true;
    for (const key of unique) {
      let filePath;
      try {
        filePath = resolveSafeObjectPath(this.objectsRoot, key);
      } catch {
        continue;
      }
      try {
        await fsp.unlink(filePath);
      } catch (err) {
        if (!err || err.code !== "ENOENT") {
          allOk = false;
          continue;
        }
      }
      // Best-effort cleanup of empty per-video folder.
      try {
        await fsp.rmdir(path.dirname(filePath));
      } catch {
        // Folder not empty or already gone.
      }
    }
    return allOk;
  }

  /** Stream a signed PUT upload directly to disk, enforcing byte limit without buffering in memory. */
  async handleUpload(req, res, key, searchParams) {
    const check = verifyDiskUploadSignature({
      key,
      maxBytesRaw: searchParams.get("max"),
      expRaw: searchParams.get("exp"),
      sig: searchParams.get("sig"),
      secret: this.secret,
    });
    if (!check.ok) {
      res.writeHead(403, { ...PRIVATE_HEADERS, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Invalid or expired upload link." }));
      return;
    }

    const effectiveMax = Math.min(
      check.maxBytes,
      key.endsWith(".jpg") ? MAX_POSTER_BYTES : this.maxVideoBytes,
    );

    const declaredLenRaw = req.headers["content-length"];
    if (declaredLenRaw !== undefined) {
      const declaredLen = Number(declaredLenRaw);
      if (!Number.isSafeInteger(declaredLen) || declaredLen < 0) {
        res.writeHead(400, { ...PRIVATE_HEADERS, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid Content-Length header." }));
        return;
      }
      if (declaredLen > effectiveMax) {
        res.writeHead(413, {
          ...PRIVATE_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          Connection: "close",
        });
        res.end(JSON.stringify({ error: "Upload exceeds maximum allowed size." }));
        req.resume();
        return;
      }
    }

    let destPath;
    try {
      destPath = resolveSafeObjectPath(this.objectsRoot, key);
    } catch {
      res.writeHead(400, { ...PRIVATE_HEADERS, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Invalid object key." }));
      return;
    }

    const parentDir = path.dirname(destPath);
    await fsp.mkdir(parentDir, { recursive: true });
    const tmpPath = path.join(parentDir, `.upload-${randomBytes(12).toString("hex")}.tmp`);

    let received = 0;
    let tooLarge = false;

    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > effectiveMax) {
          tooLarge = true;
          const err = new Error("UPLOAD_TOO_LARGE");
          err.code = "UPLOAD_TOO_LARGE";
          cb(err);
          return;
        }
        cb(null, chunk);
      },
    });

    const outStream = fs.createWriteStream(tmpPath, { flags: "wx" });

    try {
      await pipeline(req, limiter, outStream);
      if (req.aborted || !req.complete) {
        throw Object.assign(new Error("UPLOAD_ABORTED"), { code: "UPLOAD_ABORTED" });
      }
      if (declaredLenRaw !== undefined && received !== Number(declaredLenRaw)) {
        throw Object.assign(new Error("UPLOAD_INCOMPLETE"), { code: "UPLOAD_INCOMPLETE" });
      }
      await fsp.rename(tmpPath, destPath);
      res.writeHead(200, { ...PRIVATE_HEADERS, "Content-Length": "0" });
      res.end();
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      if (res.writableEnded || res.destroyed) return;
      if (tooLarge || err?.code === "UPLOAD_TOO_LARGE") {
        res.writeHead(413, {
          ...PRIVATE_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          Connection: "close",
        });
        res.end(JSON.stringify({ error: "Upload exceeds maximum allowed size." }));
        return;
      }
      res.writeHead(400, {
        ...PRIVATE_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        Connection: "close",
      });
      res.end(JSON.stringify({ error: "Upload did not finish." }));
    }
  }

  /** Serve a signed GET/HEAD media file with full HTTP Range (206) support for iOS Safari. */
  async handleMedia(req, res, key, searchParams, checkPlayable) {
    const check = verifyDiskMediaSignature({
      key,
      expRaw: searchParams.get("exp"),
      sig: searchParams.get("sig"),
      secret: this.secret,
    });
    if (!check.ok || !checkPlayable(key)) {
      res.writeHead(404, { ...PRIVATE_HEADERS, "Content-Length": "0" });
      res.end();
      return;
    }

    let filePath;
    try {
      filePath = resolveSafeObjectPath(this.objectsRoot, key);
    } catch {
      res.writeHead(404, { ...PRIVATE_HEADERS, "Content-Length": "0" });
      res.end();
      return;
    }

    let stat;
    try {
      stat = await fsp.stat(filePath);
      if (!stat.isFile()) {
        res.writeHead(404, { ...PRIVATE_HEADERS, "Content-Length": "0" });
        res.end();
        return;
      }
    } catch {
      res.writeHead(404, { ...PRIVATE_HEADERS, "Content-Length": "0" });
      res.end();
      return;
    }

    const total = stat.size;
    const contentType = key.endsWith(".jpg") ? "image/jpeg" : "video/mp4";
    const parsedRange = parseByteRange(req.headers.range, total);

    if (parsedRange.kind === "invalid") {
      res.writeHead(416, {
        ...PRIVATE_HEADERS,
        "Content-Range": `bytes */${total}`,
        "Content-Length": "0",
      });
      res.end();
      return;
    }

    const isPartial = parsedRange.kind === "range";
    const start = isPartial ? parsedRange.start : 0;
    const end = isPartial ? parsedRange.end : Math.max(0, total - 1);
    const contentLength = total === 0 ? 0 : end - start + 1;

    const headers = {
      ...PRIVATE_HEADERS,
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": String(contentLength),
    };
    if (isPartial) {
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }

    res.writeHead(isPartial ? 206 : 200, headers);
    if (req.method === "HEAD" || contentLength === 0) {
      res.end();
      return;
    }

    const readStream = fs.createReadStream(filePath, { start, end });
    readStream.on("error", () => {
      if (!res.destroyed) res.destroy();
    });
    res.on("close", () => {
      readStream.destroy();
    });
    readStream.pipe(res);
  }
}

/**
 * S3-compatible object storage backend (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi, etc.).
 * Uses zero-dependency AWS SigV4 presigned URLs so large videos upload directly from the recorder
 * to storage and stream directly from storage to the viewer.
 */
export class S3Storage {
  constructor(s3Config, fetchFn = fetch) {
    this.driver = "s3";
    this.config = s3Config;
    this.fetchFn = fetchFn;
  }

  _base(expiresIn, now) {
    return {
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      region: this.config.region,
      urlStyle: this.config.urlStyle,
      expiresIn,
      now,
    };
  }

  createPutUrls({ storageKey, posterKey, now = new Date() }) {
    const base = this._base(DEFAULT_EXPIRES_SECONDS, now);
    return {
      uploadUrl: presignPutUrl({ ...base, key: storageKey }),
      posterUploadUrl: presignPutUrl({ ...base, key: posterKey }),
    };
  }

  createGetUrls({ storageKey, posterKey, expiresIn = DEFAULT_EXPIRES_SECONDS, now = new Date() }) {
    const base = this._base(expiresIn, now);
    return {
      src: presignGetUrl({ ...base, key: storageKey }),
      poster: posterKey ? presignGetUrl({ ...base, key: posterKey }) : null,
    };
  }

  createPosterUrl({ posterKey, expiresIn = DEFAULT_EXPIRES_SECONDS, now = new Date() }) {
    if (!posterKey) return null;
    return presignGetUrl({ ...this._base(expiresIn, now), key: posterKey });
  }

  async headObject(key) {
    try {
      const url = presignHeadUrl({
        ...this._base(SHORT_OP_EXPIRES_SECONDS, new Date()),
        key,
      });
      const res = await this.fetchFn(url, { method: "HEAD", cache: "no-store" });
      if (res.status === 404) return { exists: false, status: 404 };
      if (!res.ok) return { exists: false, status: res.status };
      const raw = res.headers.get("content-length");
      const parsed = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
      return { exists: true, contentLength: Number.isSafeInteger(parsed) ? parsed : null };
    } catch {
      return { exists: false, error: true };
    }
  }

  async deleteObjects(keys) {
    const unique = [...new Set(keys.filter((k) => typeof k === "string" && k.trim()))];
    if (unique.length === 0) return true;
    let allOk = true;
    for (const key of unique) {
      try {
        const url = presignDeleteUrl({
          ...this._base(SHORT_OP_EXPIRES_SECONDS, new Date()),
          key,
        });
        const res = await this.fetchFn(url, { method: "DELETE", cache: "no-store" });
        if (res.status !== 200 && res.status !== 204 && res.status !== 404) {
          allOk = false;
        }
      } catch {
        allOk = false;
      }
    }
    return allOk;
  }

  /** Compute S3 origin for Content-Security-Policy media-src/img-src. */
  mediaOrigin() {
    const base = new URL(this.config.endpoint);
    if (this.config.urlStyle === "virtual") {
      return `${base.protocol}//${this.config.bucket}.${base.host}`;
    }
    return base.origin;
  }
}

export function createStorage(config) {
  if (config.storageDriver === "s3") {
    return new S3Storage(config.s3);
  }
  return new DiskStorage({
    dataDir: config.dataDir,
    publicUrl: config.publicUrl,
    secret: config.secret,
    maxVideoBytes: config.maxVideoBytes,
  });
}
