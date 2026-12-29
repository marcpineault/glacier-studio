/**
 * Local S3-compatible test server that validates AWS SigV4 query signatures.
 * Supports PUT (streaming to disk), HEAD, GET (with Range / 206), and DELETE.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { signingKey, uriEncode } from "../src/s3-presign.js";
import { parseByteRange } from "../src/storage.js";

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseAmzDate(str) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(str || "");
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isFinite(ms) ? ms : null;
}

export async function startFakeS3({ rootDir, bucket, accessKeyId, secretAccessKey, region = "auto" }) {
  fs.mkdirSync(rootDir, { recursive: true });
  const bucketDir = path.join(rootDir, bucket);
  fs.mkdirSync(bucketDir, { recursive: true });

  function verifySigV4(req, url) {
    const sp = url.searchParams;
    const alg = sp.get("X-Amz-Algorithm");
    const cred = sp.get("X-Amz-Credential");
    const amzDateStr = sp.get("X-Amz-Date");
    const expiresStr = sp.get("X-Amz-Expires");
    const signedHeaders = sp.get("X-Amz-SignedHeaders");
    const providedSig = sp.get("X-Amz-Signature");

    if (alg !== "AWS4-HMAC-SHA256" || !cred || !amzDateStr || !expiresStr || signedHeaders !== "host" || !providedSig) {
      return false;
    }

    const credParts = cred.split("/");
    if (credParts.length !== 5) return false;
    const [credKeyId, dateStamp, credRegion, service, term] = credParts;
    if (credKeyId !== accessKeyId || credRegion !== region || service !== "s3" || term !== "aws4_request") {
      return false;
    }

    const signedMs = parseAmzDate(amzDateStr);
    const expiresSec = Number(expiresStr);
    if (!signedMs || !Number.isFinite(expiresSec) || Date.now() > signedMs + expiresSec * 1000) {
      return false;
    }

    const host = String(req.headers.host || "");
    const params = [];
    for (const [k, v] of sp.entries()) {
      if (k === "X-Amz-Signature") continue;
      params.push([uriEncode(k), uriEncode(v)]);
    }
    params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const canonicalQuery = params.map(([k, v]) => `${k}=${v}`).join("&");

    const canonicalRequest = [
      req.method,
      url.pathname,
      canonicalQuery,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");

    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDateStr, scope, sha256Hex(canonicalRequest)].join("\n");
    const expectedSig = createHmac("sha256", signingKey(secretAccessKey, dateStamp, region))
      .update(stringToSign, "utf8")
      .digest("hex");

    if (providedSig.length !== expectedSig.length) return false;
    return timingSafeEqual(Buffer.from(providedSig, "utf8"), Buffer.from(expectedSig, "utf8"));
  }

  function objectPathFor(urlPathname) {
    const prefix = `/${uriEncode(bucket)}/`;
    if (!urlPathname.startsWith(prefix)) return null;
    const key = decodeURIComponent(urlPathname.slice(prefix.length));
    if (!key || key.includes("..") || key.includes("\\") || key.includes("\x00")) return null;
    const full = path.resolve(bucketDir, key);
    const rel = path.relative(bucketDir, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return { key, full };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (!verifySigV4(req, url)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("SignatureDoesNotMatch");
        return;
      }

      const target = objectPathFor(url.pathname);
      if (!target) {
        res.writeHead(404);
        res.end();
        return;
      }

      if (req.method === "PUT") {
        await fsp.mkdir(path.dirname(target.full), { recursive: true });
        const tmp = `${target.full}.tmp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        try {
          await pipeline(req, fs.createWriteStream(tmp));
          await fsp.rename(tmp, target.full);
          res.writeHead(200, { "Content-Length": "0" });
          res.end();
        } catch {
          await fsp.unlink(tmp).catch(() => {});
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }
        return;
      }

      if (req.method === "DELETE") {
        try {
          await fsp.unlink(target.full);
        } catch (err) {
          if (!err || err.code !== "ENOENT") {
            res.writeHead(500);
            res.end();
            return;
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "HEAD" || req.method === "GET") {
        let st;
        try {
          st = await fsp.stat(target.full);
        } catch {
          res.writeHead(404, { "Content-Length": "0" });
          res.end();
          return;
        }
        const total = st.size;
        const ctype = target.key.endsWith(".jpg") ? "image/jpeg" : "video/mp4";
        const range = parseByteRange(req.headers.range, total);
        if (range.kind === "invalid") {
          res.writeHead(416, { "Content-Range": `bytes */${total}`, "Content-Length": "0" });
          res.end();
          return;
        }
        const partial = range.kind === "range";
        const start = partial ? range.start : 0;
        const end = partial ? range.end : Math.max(0, total - 1);
        const len = total === 0 ? 0 : end - start + 1;
        const headers = {
          "Content-Type": ctype,
          "Accept-Ranges": "bytes",
          "Content-Length": String(len),
        };
        if (partial) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
        res.writeHead(partial ? 206 : 200, headers);
        if (req.method === "HEAD" || len === 0) {
          res.end();
          return;
        }
        fs.createReadStream(target.full, { start, end }).pipe(res);
        return;
      }

      res.writeHead(405);
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  function listKeys() {
    const out = [];
    function walk(dir) {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else out.push(path.relative(bucketDir, p).split(path.sep).join("/"));
      }
    }
    walk(bucketDir);
    return out.sort();
  }

  async function close() {
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    listKeys,
    close,
  };
}
