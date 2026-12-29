import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";

/** Strict storage key format: studio/<uuid>/<32-hex>.(mp4|jpg). Blocks any traversal or weird chars. */
export const OBJECT_KEY_RE =
  /^studio\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{32}\.(mp4|jpg)$/i;

export const PRIVATE_HEADERS = Object.freeze({
  "Cache-Control": "private, no-store, max-age=0",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
});

/** Constant-time string comparison via SHA-256 digests so neither length nor content leaks. */
export function timingSafeMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

/** Mint a 192-bit cryptographically random URL-safe share token (32 chars). */
export function generateShareToken() {
  return randomBytes(24).toString("base64url");
}

function derivePurposeKey(secret, purpose) {
  return createHmac("sha256", secret).update(purpose, "utf8").digest();
}

/** Sign an HMAC-protected PUT upload URL for disk storage. */
export function signDiskUploadUrl({ publicUrl, key, maxBytes, expiresAtSec, secret }) {
  if (!isValidObjectKey(key)) throw new Error("Invalid storage object key");
  const signingKey = derivePurposeKey(secret, "disk-upload-v1");
  const payload = `PUT\n${key}\n${maxBytes}\n${expiresAtSec}`;
  const sig = createHmac("sha256", signingKey).update(payload, "utf8").digest("hex");
  const relKey = key.slice("studio/".length);
  return `${publicUrl}/api/studio/upload/${relKey}?exp=${expiresAtSec}&max=${maxBytes}&sig=${sig}`;
}

/** Verify an HMAC-protected PUT upload URL for disk storage. */
export function verifyDiskUploadSignature({ key, maxBytesRaw, expRaw, sig, secret, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!isValidObjectKey(key)) return { ok: false, reason: "invalid-key" };
  if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) return { ok: false, reason: "invalid-sig" };
  if (!/^\d+$/.test(String(expRaw ?? "")) || !/^\d+$/.test(String(maxBytesRaw ?? ""))) {
    return { ok: false, reason: "invalid-params" };
  }
  const exp = Number(expRaw);
  const maxBytes = Number(maxBytesRaw);
  if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return { ok: false, reason: "invalid-params" };
  }
  if (exp < nowSec) return { ok: false, reason: "expired" };
  const signingKey = derivePurposeKey(secret, "disk-upload-v1");
  const payload = `PUT\n${key}\n${maxBytes}\n${exp}`;
  const expected = createHmac("sha256", signingKey).update(payload, "utf8").digest("hex");
  if (!timingSafeMatch(sig.toLowerCase(), expected)) return { ok: false, reason: "mismatch" };
  return { ok: true, maxBytes, exp };
}

/** Sign an HMAC-protected GET media URL for disk storage playback/posters. */
export function signDiskMediaUrl({ publicUrl, key, expiresAtSec, secret }) {
  if (!isValidObjectKey(key)) throw new Error("Invalid storage object key");
  const signingKey = derivePurposeKey(secret, "disk-media-v1");
  const payload = `GET\n${key}\n${expiresAtSec}`;
  const sig = createHmac("sha256", signingKey).update(payload, "utf8").digest("hex");
  const relKey = key.slice("studio/".length);
  return `${publicUrl}/api/studio/media/${relKey}?exp=${expiresAtSec}&sig=${sig}`;
}

/** Verify an HMAC-protected GET media URL for disk storage playback/posters. */
export function verifyDiskMediaSignature({ key, expRaw, sig, secret, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!isValidObjectKey(key)) return { ok: false, reason: "invalid-key" };
  if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) return { ok: false, reason: "invalid-sig" };
  if (!/^\d+$/.test(String(expRaw ?? ""))) return { ok: false, reason: "invalid-params" };
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp < nowSec) return { ok: false, reason: "expired" };
  const signingKey = derivePurposeKey(secret, "disk-media-v1");
  const payload = `GET\n${key}\n${exp}`;
  const expected = createHmac("sha256", signingKey).update(payload, "utf8").digest("hex");
  if (!timingSafeMatch(sig.toLowerCase(), expected)) return { ok: false, reason: "mismatch" };
  return { ok: true, exp };
}

export function isValidObjectKey(key) {
  return typeof key === "string" && OBJECT_KEY_RE.test(key);
}

/** Resolve an object key strictly inside objectsRoot; throws on any traversal attempt. */
export function resolveSafeObjectPath(objectsRoot, key) {
  if (!isValidObjectKey(key)) {
    throw new Error("Invalid storage key.");
  }
  const root = path.resolve(objectsRoot);
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path traversal blocked.");
  }
  return full;
}

/** Reject null bytes, backslashes, or dot-dot segments on raw or percent-decoded paths. */
export function hasPathTraversal(rawPath) {
  if (typeof rawPath !== "string") return true;
  if (rawPath.includes("\x00") || rawPath.includes("\\")) return true;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (decoded.includes("\x00") || decoded.includes("\\")) return true;
  const segments = decoded.split("/");
  return segments.some((seg) => seg === ".." || seg === ".");
}

/** Extract client IP for in-memory rate limiting only (never persisted). */
export function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const first = xff.split(",")[0].trim();
      if (first) return first;
    }
  }
  return req.socket?.remoteAddress || "unknown";
}

/** Check same-origin for browser POST /api/studio/watch calls. */
export function isSameOrigin(req, publicUrl) {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const origin = String(req.headers.origin || "").trim();
  if (!origin) {
    // Allow when Origin is omitted only if Sec-Fetch-Site isn't cross-site (e.g. non-browser test).
    return secFetchSite === "" || secFetchSite === "same-origin" || secFetchSite === "none";
  }

  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }

  const reqHost = String(req.headers.host || "").trim().toLowerCase();
  if (reqHost && originHost === reqHost) return true;

  if (publicUrl) {
    try {
      if (originHost === new URL(publicUrl).host.toLowerCase()) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/** Bounded in-memory fixed-window rate limiter. */
export class RateLimiter {
  constructor(maxEntries = 10_000) {
    this._buckets = new Map();
    this._maxEntries = maxEntries;
  }

  allow(key, max, windowMs, now = Date.now()) {
    const entry = this._buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      if (this._buckets.size >= this._maxEntries) {
        this._prune(now);
      }
      this._buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= max) return false;
    entry.count += 1;
    return true;
  }

  _prune(now) {
    for (const [k, v] of this._buckets) {
      if (now >= v.resetAt) this._buckets.delete(k);
    }
    if (this._buckets.size >= this._maxEntries) {
      const oldest = this._buckets.keys().next().value;
      if (oldest !== undefined) this._buckets.delete(oldest);
    }
  }
}

/** Redact secrets, tokens, and signed URL parameters before writing to stderr/stdout. */
export function redactLog(message, secret) {
  let out = String(message);
  if (secret && secret.length >= 4) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]");
  out = out.replace(/(\/v\/)[A-Za-z0-9_-]{8,}/g, "$1[REDACTED]");
  out = out.replace(/([?&](?:sig|t|X-Amz-Signature|X-Amz-Credential)=)[^&\s"']+/gi, "$1[REDACTED]");
  return out;
}
