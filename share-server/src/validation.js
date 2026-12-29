export const MAX_DURATION_MS = 12 * 60 * 60 * 1000;
export const MAX_TITLE_CHARS = 200;
export const MAX_EXPIRES_DAYS = 3650;

export const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SESSION_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function isValidToken(value) {
  return typeof value === "string" && TOKEN_RE.test(value);
}

export function isValidUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isValidSessionId(value) {
  return typeof value === "string" && SESSION_RE.test(value);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cleanText(raw, maxLen) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function toNullableInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

export function toIsoOrNull(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** True when not revoked and not expired (allows both uploading and live). */
export function isVideoAccessible(row, now = new Date()) {
  if (!row) return false;
  if (row.revoked_at) return false;
  if (row.expires_at) {
    const expMs = new Date(row.expires_at).getTime();
    if (!Number.isFinite(expMs) || expMs <= now.getTime()) return false;
  }
  return true;
}

/** True when live, not revoked, and not expired. */
export function isVideoPlayable(row, now = new Date()) {
  return Boolean(row && row.status === "live" && isVideoAccessible(row, now));
}

function parseExpiresDays(raw, now) {
  if (raw === undefined || raw === null) return { ok: true, expiresAt: null };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_EXPIRES_DAYS) {
    return { ok: false, error: `expiresDays must be null or a whole number from 1 to ${MAX_EXPIRES_DAYS}.` };
  }
  return { ok: true, expiresAt: new Date(now.getTime() + raw * 86_400_000) };
}

function parseCta(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, cta: null };
  if (raw === "book") return { ok: true, cta: "book" };
  return { ok: false, error: 'cta must be null or "book".' };
}

function parseDurationMs(raw) {
  if (raw === undefined || raw === null) return { ok: true, durationMs: null };
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_DURATION_MS) {
    return { ok: false, error: "durationMs must be a non-negative number of milliseconds." };
  }
  return { ok: true, durationMs: Math.round(raw) };
}

export function parseSizeBytes(raw, maxVideoBytes) {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    return { ok: false, status: 400, error: "sizeBytes must be a positive whole number." };
  }
  if (raw > maxVideoBytes) {
    const limitMb = Math.round(maxVideoBytes / (1024 * 1024));
    return { ok: false, status: 413, error: `Video exceeds the ${limitMb} MB size limit.` };
  }
  return { ok: true, data: raw };
}

export function validateCreateVideo(body, maxVideoBytes, now = new Date()) {
  if (!isPlainObject(body)) return { ok: false, status: 400, error: "JSON object required." };
  const title = cleanText(body.title, MAX_TITLE_CHARS);
  if (!title) return { ok: false, status: 400, error: "Title is required." };

  const size = parseSizeBytes(body.sizeBytes, maxVideoBytes);
  if (!size.ok) return size;

  const duration = parseDurationMs(body.durationMs);
  if (!duration.ok) return { ok: false, status: 400, error: duration.error };

  const exp = parseExpiresDays(body.expiresDays, now);
  if (!exp.ok) return { ok: false, status: 400, error: exp.error };

  const cta = parseCta(body.cta);
  if (!cta.ok) return { ok: false, status: 400, error: cta.error };

  return {
    ok: true,
    data: {
      title,
      durationMs: duration.durationMs,
      sizeBytes: size.data,
      expiresAt: exp.expiresAt,
      cta: cta.cta,
    },
  };
}

export function validateCompleteVideo(body, maxVideoBytes) {
  if (!isPlainObject(body)) return { ok: false, status: 400, error: "JSON object required." };
  const size = parseSizeBytes(body.sizeBytes, maxVideoBytes);
  if (!size.ok) return size;

  const duration = parseDurationMs(body.durationMs);
  if (!duration.ok) return { ok: false, status: 400, error: duration.error };

  return { ok: true, data: { durationMs: duration.durationMs, sizeBytes: size.data } };
}

export function validatePatchVideo(body, now = new Date()) {
  if (!isPlainObject(body)) return { ok: false, status: 400, error: "JSON object required." };
  const out = {};
  let anyField = false;

  if (Object.prototype.hasOwnProperty.call(body, "title")) {
    const title = cleanText(body.title, MAX_TITLE_CHARS);
    if (!title) return { ok: false, status: 400, error: "Title cannot be empty." };
    out.title = title;
    anyField = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "revoked")) {
    if (typeof body.revoked !== "boolean") {
      return { ok: false, status: 400, error: "revoked must be true or false." };
    }
    out.revoked = body.revoked;
    anyField = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "expiresDays")) {
    const exp = parseExpiresDays(body.expiresDays, now);
    if (!exp.ok) return { ok: false, status: 400, error: exp.error };
    out.expiresAt = exp.expiresAt;
    out.hasExpires = true;
    anyField = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "cta")) {
    const cta = parseCta(body.cta);
    if (!cta.ok) return { ok: false, status: 400, error: cta.error };
    out.cta = cta.cta;
    out.hasCta = true;
    anyField = true;
  }

  if (!anyField) return { ok: false, status: 400, error: "No valid fields to update." };
  return { ok: true, data: out };
}

export function validateWatchProgress(body) {
  if (!isPlainObject(body)) return { ok: false, status: 400 };
  if (!isValidToken(body.t)) return { ok: false, status: 404 };
  if (!isValidSessionId(body.session)) return { ok: false, status: 400 };
  if (typeof body.percent !== "number" || !Number.isFinite(body.percent)) {
    return { ok: false, status: 400 };
  }
  const pct = Math.round(body.percent);
  if (pct < 0 || pct > 100) return { ok: false, status: 400 };
  return { ok: true, data: { token: body.t, session: body.session, percent: pct } };
}

export function toVideoSummary(row, publicUrl) {
  return {
    id: row.id,
    url: `${publicUrl}/v/${row.token}`,
    title: row.title,
    durationMs: toNullableInt(row.duration_ms),
    sizeBytes: toNullableInt(row.size_bytes),
    status: row.status,
    revoked: Boolean(row.revoked_at),
    revokedAt: toIsoOrNull(row.revoked_at),
    cta: row.cta === "book" ? "book" : null,
    createdAt: toIsoOrNull(row.created_at) ?? new Date(0).toISOString(),
    uploadedAt: toIsoOrNull(row.uploaded_at),
    expiresAt: toIsoOrNull(row.expires_at),
    views: toNullableInt(row.views) ?? 0,
    lastViewedAt: toIsoOrNull(row.last_viewed_at),
    maxPercent: toNullableInt(row.max_percent) ?? 0,
  };
}
