import fs from "node:fs";
import path from "node:path";

export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_ACCENT_COLOR = "#2563EB";
export const DEFAULT_MAX_VIDEO_MB = 5120; // 5 GiB
export const MAX_ALLOWED_VIDEO_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB (S3 single-PUT ceiling)
export const MIN_SECRET_LENGTH = 32;
export const MIN_SECRET_UNIQUE_CHARS = 8;

const WEAK_SECRET_SUBSTRINGS = [
  "changeme",
  "change-me",
  "change_me",
  "replace-me",
  "replace_me",
  "your-secret",
  "your_secret",
  "example-secret",
  "example_secret",
  "secret-key",
  "password",
  "12345678",
  "qwertyui",
  "letmein",
];

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Parse a simple .env file (KEY=VALUE, optional single/double quotes, # comments).
 * Never overwrites variables that are already set in targetEnv.
 */
export function loadDotEnv(filePath, targetEnv = process.env) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (targetEnv[key] !== undefined && targetEnv[key] !== "") continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    targetEnv[key] = value;
  }
}

/** Validate that STUDIO_API_SECRET is present and not weak/placeholder. */
export function validateSecret(raw) {
  const secret = typeof raw === "string" ? raw.trim() : "";
  if (!secret) {
    throw new ConfigError(
      "STUDIO_API_SECRET is required. Generate a strong secret (at least 32 characters), for example: openssl rand -base64 32",
    );
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(
      `STUDIO_API_SECRET is too short (${secret.length} characters; minimum is ${MIN_SECRET_LENGTH}). Generate one with: openssl rand -base64 32`,
    );
  }
  if (/\s/.test(secret)) {
    throw new ConfigError("STUDIO_API_SECRET must not contain spaces or newlines.");
  }
  const lower = secret.toLowerCase();
  for (const weak of WEAK_SECRET_SUBSTRINGS) {
    if (lower.includes(weak)) {
      throw new ConfigError(
        "STUDIO_API_SECRET looks like a placeholder or weak secret. Generate a random value with: openssl rand -base64 32",
      );
    }
  }
  const uniqueChars = new Set(secret).size;
  if (uniqueChars < MIN_SECRET_UNIQUE_CHARS) {
    throw new ConfigError(
      "STUDIO_API_SECRET does not have enough randomness. Generate a random value with: openssl rand -base64 32",
    );
  }
  return secret;
}

function parseBoolean(raw, defaultValue = false) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  throw new ConfigError(`Invalid boolean value: "${raw}". Use true or false.`);
}

function parseHttpUrl(raw, name) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be a valid http:// or https:// URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${name} must use http:// or https://.`);
  }
  if (url.username || url.password) {
    throw new ConfigError(`${name} must not contain embedded credentials.`);
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new ConfigError(`${name} requires HTTPS outside loopback.`);
  }
  if (name !== "CTA_URL" && url.href !== url.origin + "/") {
    throw new ConfigError(`${name} must be an origin without a path, query or fragment.`);
  }
  return url.toString().replace(/\/+$/, "");
}

function parseAccentColor(raw) {
  const value = (raw || "").trim();
  if (!value) return DEFAULT_ACCENT_COLOR;
  if (!HEX_COLOR_RE.test(value)) {
    throw new ConfigError('ACCENT_COLOR must be a 6-digit hex color like "#2563EB".');
  }
  return value.toUpperCase();
}

function hexToRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function darkenHex(hex, factor = 0.84) {
  const [r, g, b] = hexToRgb(hex).map((c) => Math.max(0, Math.min(255, Math.round(c * factor))));
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function cleanLabel(raw, maxLen) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** Build and validate the full runtime configuration from an env object. */
export function loadConfig(env = process.env) {
  const secret = validateSecret(env.STUDIO_API_SECRET);

  const host = (env.HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const portRaw = env.PORT !== undefined && String(env.PORT).trim() !== "" ? String(env.PORT).trim() : String(DEFAULT_PORT);
  if (!/^\d+$/.test(portRaw)) {
    throw new ConfigError("PORT must be a whole number between 0 and 65535.");
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError("PORT must be a whole number between 0 and 65535.");
  }

  const publicUrlRaw = (env.PUBLIC_URL || "").trim();
  const publicUrl = publicUrlRaw
    ? parseHttpUrl(publicUrlRaw, "PUBLIC_URL")
    : `http://localhost:${port || DEFAULT_PORT}`;

  const dataDir = path.resolve((env.DATA_DIR || "./data").trim() || "./data");
  const trustProxy = parseBoolean(env.TRUST_PROXY, false);

  let maxVideoBytes = DEFAULT_MAX_VIDEO_MB * 1024 * 1024;
  if (env.MAX_VIDEO_BYTES !== undefined && String(env.MAX_VIDEO_BYTES).trim() !== "") {
    const rawBytes = Number(String(env.MAX_VIDEO_BYTES).trim());
    if (!Number.isSafeInteger(rawBytes) || rawBytes < 1024 || rawBytes > MAX_ALLOWED_VIDEO_BYTES) {
      throw new ConfigError(`MAX_VIDEO_BYTES must be an integer between 1024 and ${MAX_ALLOWED_VIDEO_BYTES}.`);
    }
    maxVideoBytes = rawBytes;
  } else if (env.MAX_VIDEO_MB !== undefined && String(env.MAX_VIDEO_MB).trim() !== "") {
    const rawMb = Number(String(env.MAX_VIDEO_MB).trim());
    if (!Number.isSafeInteger(rawMb) || rawMb < 1 || rawMb > DEFAULT_MAX_VIDEO_MB) {
      throw new ConfigError(`MAX_VIDEO_MB must be a whole number between 1 and ${DEFAULT_MAX_VIDEO_MB}.`);
    }
    maxVideoBytes = rawMb * 1024 * 1024;
  }

  const displayName = cleanLabel(env.DISPLAY_NAME || "", 80);
  const accentColor = parseAccentColor(env.ACCENT_COLOR);
  const accentInk = relativeLuminance(accentColor) > 0.42 ? "#0F172A" : "#FFFFFF";
  const accentHover = darkenHex(accentColor, 0.85);

  const ctaText = cleanLabel(env.CTA_TEXT || "", 80);
  const ctaUrlRaw = (env.CTA_URL || "").trim();
  if ((ctaText && !ctaUrlRaw) || (!ctaText && ctaUrlRaw)) {
    throw new ConfigError("Set both CTA_TEXT and CTA_URL together, or leave both empty.");
  }
  const ctaUrl = ctaUrlRaw ? parseHttpUrl(ctaUrlRaw, "CTA_URL") : "";
  const ctaPrompt = cleanLabel(env.CTA_PROMPT || "", 140) || "Want to continue the conversation?";

  const unavailableMessage =
    cleanLabel(env.UNAVAILABLE_MESSAGE || "", 240) ||
    "This video is no longer available. Ask the person who sent you this link for a new one.";

  const storageDriver = ((env.STORAGE_DRIVER || "disk").trim().toLowerCase()) || "disk";
  if (storageDriver !== "disk" && storageDriver !== "s3") {
    throw new ConfigError('STORAGE_DRIVER must be "disk" or "s3".');
  }

  let s3 = null;
  if (storageDriver === "s3") {
    const endpointRaw = (env.S3_ENDPOINT || "").trim();
    const bucket = (env.S3_BUCKET || "").trim();
    const accessKeyId = (env.S3_ACCESS_KEY_ID || "").trim();
    const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || "").trim();
    const region = (env.S3_REGION || "auto").trim() || "auto";
    const urlStyleRaw = (env.S3_URL_STYLE || "path").trim().toLowerCase();

    if (!endpointRaw || !bucket || !accessKeyId || !secretAccessKey) {
      throw new ConfigError(
        "STORAGE_DRIVER=s3 requires S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY.",
      );
    }
    if (urlStyleRaw !== "path" && urlStyleRaw !== "virtual") {
      throw new ConfigError('S3_URL_STYLE must be "path" or "virtual".');
    }
    const endpoint = parseHttpUrl(endpointRaw, "S3_ENDPOINT");
    s3 = {
      endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      region,
      urlStyle: urlStyleRaw,
    };
  }

  return {
    secret,
    host,
    port,
    publicUrl,
    dataDir,
    trustProxy,
    maxVideoBytes,
    storageDriver,
    s3,
    branding: {
      displayName,
      accentColor,
      accentHover,
      accentInk,
      ctaText,
      ctaUrl,
      ctaPrompt,
      unavailableMessage,
    },
  };
}
