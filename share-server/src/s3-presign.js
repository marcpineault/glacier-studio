/**
 * Zero-dependency AWS Signature Version 4 query-string presigner for S3-compatible storage.
 * Supports GET, PUT, HEAD, and DELETE.
 *
 * Reference: https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 */
import { createHash, createHmac } from "node:crypto";

export const DEFAULT_REGION = "auto";
export const DEFAULT_EXPIRES_SECONDS = 6 * 60 * 60;
const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";
const MAX_EXPIRES_SECONDS = 604_800;
const ALLOWED_METHODS = new Set(["GET", "PUT", "HEAD", "DELETE"]);

/** RFC 3986 percent-encoding required by AWS SigV4. */
export function uriEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** Format a Date as YYYYMMDDTHHMMSSZ. */
export function amzDate(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** Derive the SigV4 signing key. */
export function signingKey(secretAccessKey, dateStamp, region) {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, SERVICE);
  return hmac(kService, "aws4_request");
}

/** Create a presigned S3 URL for GET, PUT, HEAD, or DELETE. */
export function presignUrl(input) {
  const { bucket, key, accessKeyId, secretAccessKey } = input;
  const method = input.method ?? "GET";
  if (!ALLOWED_METHODS.has(method)) {
    throw new Error(`presign: unsupported method ${String(method)}`);
  }
  if (!input.endpoint || !bucket || !key || !accessKeyId || !secretAccessKey) {
    throw new Error("presign: endpoint, bucket, key and credentials are required");
  }
  const region = input.region || DEFAULT_REGION;
  const expiresIn = input.expiresIn ?? DEFAULT_EXPIRES_SECONDS;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_EXPIRES_SECONDS) {
    throw new Error("presign: expiresIn must be an integer from 1 to 604800");
  }

  const base = new URL(input.endpoint);
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new Error("presign: endpoint must use http:// or https://");
  }

  const virtual = input.urlStyle === "virtual";
  const host = virtual ? `${bucket}.${base.host}` : base.host;
  const encodedKey = key
    .replace(/^\/+/, "")
    .split("/")
    .map(uriEncode)
    .join("/");
  const canonicalPath = virtual ? `/${encodedKey}` : `/${uriEncode(bucket)}/${encodedKey}`;

  const date = amzDate(input.now ?? new Date());
  const dateStamp = date.slice(0, 8);
  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`;

  const params = [
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${accessKeyId}/${scope}`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", String(expiresIn)],
    ["X-Amz-SignedHeaders", "host"],
  ];

  const canonicalQuery = params
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    method,
    canonicalPath,
    canonicalQuery,
    `host:${host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [ALGORITHM, date, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", signingKey(secretAccessKey, dateStamp, region))
    .update(stringToSign, "utf8")
    .digest("hex");

  return `${base.protocol}//${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function presignGetUrl(input) {
  return presignUrl({ ...input, method: "GET" });
}

export function presignPutUrl(input) {
  return presignUrl({ ...input, method: "PUT" });
}

export function presignHeadUrl(input) {
  return presignUrl({ ...input, method: "HEAD" });
}

export function presignDeleteUrl(input) {
  return presignUrl({ ...input, method: "DELETE" });
}
