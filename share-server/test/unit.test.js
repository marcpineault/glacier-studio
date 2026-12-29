import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError, loadConfig, validateSecret } from "../src/config.js";
import {
  presignDeleteUrl,
  presignGetUrl,
  presignHeadUrl,
  presignPutUrl,
} from "../src/s3-presign.js";
import {
  clientIp,
  isSameOrigin,
  hasPathTraversal,
  redactLog,
  resolveSafeObjectPath,
  signDiskMediaUrl,
  signDiskUploadUrl,
  timingSafeMatch,
  verifyDiskMediaSignature,
  verifyDiskUploadSignature,
} from "../src/security.js";
import { startServer } from "../src/server.js";
import { parseByteRange } from "../src/storage.js";
import {
  createWatchTracker,
  formatDuration,
  onWatchPause,
  onWatchPlaying,
  onWatchTimeUpdate,
} from "../src/watch-tracker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "..", "src", "server.js");
const STRONG_SECRET = "k8Q9mR2xP7vL4nW6jT1cF5bH3yD0zA9sE2uG4hK8";

function makeTempDir(prefix = "studio-unit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("config and secret strength", () => {
  it("refuses missing, short, weak, or low-entropy secrets", () => {
    assert.throws(() => validateSecret(""), ConfigError);
    assert.throws(() => validateSecret(undefined), ConfigError);
    assert.throws(() => validateSecret("short-but-random-1234567890"), ConfigError);
    assert.throws(() => validateSecret("changeme-this-is-long-enough-1234567890"), ConfigError);
    assert.throws(() => validateSecret("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), ConfigError);
    assert.throws(() => validateSecret("has space in the middle 1234567890abcdef"), ConfigError);
    assert.equal(validateSecret(STRONG_SECRET), STRONG_SECRET);
  });

  it("refuses to start CLI process with missing or weak secret", t => {
    const cwd = makeTempDir();
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const resMissing = spawnSync(process.execPath, [SERVER_ENTRY], {
      windowsHide: true, cwd,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(resMissing.status, 1);
    assert.match(resMissing.stderr, /STUDIO_API_SECRET is required/i);

    const resWeak = spawnSync(process.execPath, [SERVER_ENTRY], {
      windowsHide: true, cwd,
      env: { PATH: process.env.PATH, STUDIO_API_SECRET: "too-short" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(resWeak.status, 1);
    assert.match(resWeak.stderr, /too short/i);
  });

  it("uses loopback, validates HTTPS origins and trusts only the nearest proxy", () => {
    const env = { STUDIO_API_SECRET: STRONG_SECRET };
    assert.equal(loadConfig(env).host, "127.0.0.1");
    for (const url of ["http://example.org", "https://example.org/path", "https://example.org/?q=1"]) {
      assert.throws(() => loadConfig({ ...env, PUBLIC_URL: url }), ConfigError);
    }
    const req = { headers: { "x-forwarded-for": "203.0.113.8, 192.0.2.9", origin: "http://example.org" },
      socket: { remoteAddress: "127.0.0.1" } };
    assert.equal(clientIp(req, true), "192.0.2.9");
    assert.equal(clientIp(req, false), "127.0.0.1");
    assert.equal(isSameOrigin(req, "https://example.org"), false);
  });

  it("validates accent color, CTA safety, and S3 config", () => {
    assert.throws(
      () => loadConfig({ STUDIO_API_SECRET: STRONG_SECRET, ACCENT_COLOR: "red; background:url(x)" }),
      ConfigError,
    );
    assert.throws(
      () => loadConfig({ STUDIO_API_SECRET: STRONG_SECRET, CTA_TEXT: "Book" }),
      ConfigError,
    );
    assert.throws(
      () => loadConfig({ STUDIO_API_SECRET: STRONG_SECRET, CTA_TEXT: "Book", CTA_URL: "javascript:alert(1)" }),
      ConfigError,
    );
    assert.throws(
      () => loadConfig({ STUDIO_API_SECRET: STRONG_SECRET, STORAGE_DRIVER: "s3" }),
      ConfigError,
    );

    const lightAccent = loadConfig({ STUDIO_API_SECRET: STRONG_SECRET, ACCENT_COLOR: "#FACC15" });
    assert.equal(lightAccent.branding.accentInk, "#0F172A");

    const darkAccent = loadConfig({ STUDIO_API_SECRET: STRONG_SECRET, ACCENT_COLOR: "#1D4ED8" });
    assert.equal(darkAccent.branding.accentInk, "#FFFFFF");
  });
});

describe("AWS SigV4 presigner", () => {
  it("matches AWS official SigV4 query-string worked example vector", () => {
    // From https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = presignGetUrl({
      endpoint: "https://s3.amazonaws.com",
      bucket: "examplebucket",
      key: "test.txt",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      urlStyle: "virtual",
      expiresIn: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
    });
    const parsed = new URL(url);
    assert.equal(parsed.host, "examplebucket.s3.amazonaws.com");
    assert.equal(parsed.pathname, "/test.txt");
    assert.equal(
      parsed.searchParams.get("X-Amz-Signature"),
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("produces distinct valid signatures for PUT, HEAD, and DELETE", () => {
    const base = {
      endpoint: "http://127.0.0.1:9000",
      bucket: "studio",
      key: "studio/11111111-1111-1111-1111-111111111111/0123456789abcdef0123456789abcdef.mp4",
      accessKeyId: "testkey",
      secretAccessKey: "testsecret",
      region: "auto",
      urlStyle: "path",
      now: new Date("2026-12-29T12:00:00Z"),
    };
    const sigs = new Set([
      new URL(presignGetUrl(base)).searchParams.get("X-Amz-Signature"),
      new URL(presignPutUrl(base)).searchParams.get("X-Amz-Signature"),
      new URL(presignHeadUrl(base)).searchParams.get("X-Amz-Signature"),
      new URL(presignDeleteUrl(base)).searchParams.get("X-Amz-Signature"),
    ]);
    assert.equal(sigs.size, 4);
  });
});

describe("security helpers and Range parsing", () => {
  it("compares secrets in constant time and signs/verifies disk URLs", () => {
    assert.equal(timingSafeMatch(STRONG_SECRET, STRONG_SECRET), true);
    assert.equal(timingSafeMatch(STRONG_SECRET, STRONG_SECRET + "x"), false);
    assert.equal(timingSafeMatch(STRONG_SECRET, "different"), false);

    const key = "studio/11111111-1111-4111-8111-111111111111/0123456789abcdef0123456789abcdef.mp4";
    const nowSec = 1_800_000_000;
    const uploadUrl = new URL(
      signDiskUploadUrl({
        publicUrl: "https://videos.example.com",
        key,
        maxBytes: 1024,
        expiresAtSec: nowSec + 3600,
        secret: STRONG_SECRET,
      }),
    );
    assert.equal(
      verifyDiskUploadSignature({
        key,
        maxBytesRaw: uploadUrl.searchParams.get("max"),
        expRaw: uploadUrl.searchParams.get("exp"),
        sig: uploadUrl.searchParams.get("sig"),
        secret: STRONG_SECRET,
        nowSec,
      }).ok,
      true,
    );
    // Tampered maxBytes fails
    assert.equal(
      verifyDiskUploadSignature({
        key,
        maxBytesRaw: "999999",
        expRaw: uploadUrl.searchParams.get("exp"),
        sig: uploadUrl.searchParams.get("sig"),
        secret: STRONG_SECRET,
        nowSec,
      }).ok,
      false,
    );
    // Expired fails
    assert.equal(
      verifyDiskUploadSignature({
        key,
        maxBytesRaw: uploadUrl.searchParams.get("max"),
        expRaw: uploadUrl.searchParams.get("exp"),
        sig: uploadUrl.searchParams.get("sig"),
        secret: STRONG_SECRET,
        nowSec: nowSec + 7200,
      }).ok,
      false,
    );

    const mediaUrl = new URL(
      signDiskMediaUrl({
        publicUrl: "https://videos.example.com",
        key,
        expiresAtSec: nowSec + 3600,
        secret: STRONG_SECRET,
      }),
    );
    assert.equal(
      verifyDiskMediaSignature({
        key,
        expRaw: mediaUrl.searchParams.get("exp"),
        sig: mediaUrl.searchParams.get("sig"),
        secret: STRONG_SECRET,
        nowSec,
      }).ok,
      true,
    );
  });

  it("blocks path traversal and redacts logs", () => {
    assert.equal(hasPathTraversal("/v/../etc/passwd"), true);
    assert.equal(hasPathTraversal("/v/%2e%2e/secret"), true);
    assert.equal(hasPathTraversal("/v/abc\\def"), true);
    assert.equal(hasPathTraversal("/v/abc%00def"), true);
    assert.equal(hasPathTraversal("/v/abcDEF123_-"), false);

    const root = makeTempDir("studio-path-");
    try {
      assert.throws(() => resolveSafeObjectPath(root, "../../etc/passwd"));
      assert.throws(() => resolveSafeObjectPath(root, "studio/not-a-uuid/file.mp4"));
      const ok = resolveSafeObjectPath(
        root,
        "studio/11111111-1111-4111-8111-111111111111/0123456789abcdef0123456789abcdef.mp4",
      );
      assert.ok(ok.startsWith(path.resolve(root)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }

    const cleaned = redactLog(
      `Bearer ${STRONG_SECRET} https://videos.example.com/v/AbCdEfGhIjKlMnOpQrStUvWx?sig=deadbeef`,
      STRONG_SECRET,
    );
    assert.ok(!cleaned.includes(STRONG_SECRET));
    assert.ok(!cleaned.includes("AbCdEfGhIjKlMnOpQrStUvWx"));
    assert.ok(!cleaned.includes("deadbeef"));
  });

  it("parses HTTP Range headers properly for iPhone Safari seeking", () => {
    assert.deepEqual(parseByteRange("bytes=0-1", 1000), { kind: "range", start: 0, end: 1 });
    assert.deepEqual(parseByteRange("bytes=500-", 1000), { kind: "range", start: 500, end: 999 });
    assert.deepEqual(parseByteRange("bytes=-200", 1000), { kind: "range", start: 800, end: 999 });
    assert.deepEqual(parseByteRange("bytes=0-99999", 1000), { kind: "range", start: 0, end: 999 });
    assert.deepEqual(parseByteRange("bytes=1000-1001", 1000), { kind: "invalid" });
    assert.deepEqual(parseByteRange("bytes=500-400", 1000), { kind: "invalid" });
    assert.deepEqual(parseByteRange("bytes=0-1", 0), { kind: "invalid" });
    assert.deepEqual(parseByteRange("bytes=0-1, 2-3", 1000), { kind: "none" });
    assert.deepEqual(parseByteRange(undefined, 1000), { kind: "none" });
  });
});

describe("watch tracker rules", () => {
  it("counts played intervals, excluding seeks, paused time and skipped endings", () => {
    const sample = (state, now, ranges, options = {}) => onWatchTimeUpdate(state, {
      duration: 100,
      played: { length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1] },
      ...options,
    }, now);
    const state = createWatchTracker();
    onWatchPlaying(state, 0);
    assert.equal(sample(state, 4000, [[0, 4]]), null);
    onWatchPause(state, 4000);
    onWatchPlaying(state, 24000);
    assert.equal(sample(state, 25000, [[0, 5]]), 0);
    assert.equal(sample(state, 26000, [[0, 5], [99, 100]], { ended: true }), null);
    assert.equal(sample(state, 46000, [[0, 25]]), 25);
    assert.equal(sample(state, 47000, [[0, 26]]), null);

    const skip = createWatchTracker();
    onWatchPlaying(skip, 0);
    assert.equal(sample(skip, 100, [], { seeking: true, currentTime: 99 }), null);
    assert.equal(sample(skip, 1100, [[99, 100]], { ended: true }), null);
    assert.equal(skip.counted, false);
    const short = createWatchTracker();
    assert.equal(sample(short, 2300, [[0, 2.3]], { duration: 3 }), 75);
    assert.equal(sample(short, 3000, [[0, 3]], { duration: 3, ended: true }), 100);
    assert.equal(sample(short, 3001, [[0, 3]], { duration: 3, ended: true }), null);

    assert.equal(formatDuration(45_000), "45 sec");
    assert.equal(formatDuration(135_000), "2 min 15 sec");
  });
});

describe("HTTP server resilience and privacy", () => {
  it("serializes publication, rejects replay and retries retired files after restart", async t => {
    const tmp = makeTempDir();
    const start = () => startServer(loadConfig({
      STUDIO_API_SECRET: STRONG_SECRET, PORT: "0", DATA_DIR: tmp, HOST: "127.0.0.1",
    }));
    let srv = await start();
    await assert.rejects(start(), /locked|busy/i);
    t.after(async () => {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    const post = (suffix, data = {}) => fetch(srv.url + "/api/studio/videos" + suffix, {
      method: "POST", headers: { Authorization: "Bearer " + STRONG_SECRET }, body: JSON.stringify(data),
    });
    const video = await (await post("", { title: "test", sizeBytes: 3 })).json();
    const route = "/" + video.id;
    const complete = () => post(route + "/complete", { sizeBytes: 3 });
    const upload = url => fetch(url, { method: "PUT", body: "abc" });
    assert.equal((await upload(video.uploadUrl)).status, 200);
    assert.equal((await complete()).status, 200);
    assert.equal((await upload(video.uploadUrl)).status, 409);
    const old = srv.db.getById(video.id).storage_key;
    const next = await (await post(route + "/upload-url")).json();
    assert.equal((await upload(next.uploadUrl)).status, 200);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const head = srv.storage.headObject.bind(srv.storage);
    srv.storage.headObject = async key => {
      entered.resolve();
      await release.promise;
      return head(key);
    };
    srv.storage.deleteObjects = async () => false;
    const first = complete();
    await entered.promise;
    try {
      assert.equal((await complete()).status, 409);
      assert.equal((await post(route + "/upload-url")).status, 409);
    } finally {
      release.resolve();
    }
    assert.equal((await first).status, 200);
    assert.ok(srv.db.retired().includes(old));
    const live = srv.db.getById(video.id).storage_key;
    assert.notEqual(live, old);
    const staged = path.join(tmp, "objects", "studio", video.id, ".upload-" + "a".repeat(24) + ".tmp");
    fs.writeFileSync(staged, "partial");
    await srv.close();
    srv = await start();
    for (let i = 0; i < 100 && srv.db.retired().length; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(srv.db.retired(), []);
    assert.equal(fs.existsSync(staged), false);
    assert.equal((await srv.storage.headObject(old)).exists, false);
    assert.equal((await srv.storage.headObject(live)).exists, true);
  });

  it("enforces streaming upload limit and preserves live video when replacement fails", async (t) => {
    const tmp = makeTempDir("studio-http-");
    const cfg = loadConfig({
      STUDIO_API_SECRET: STRONG_SECRET,
      PORT: "0",
      HOST: "127.0.0.1",
      DATA_DIR: tmp,
      MAX_VIDEO_BYTES: "4096",
      DISPLAY_NAME: "Jordan Lee",
      CTA_TEXT: "Schedule a chat",
      CTA_URL: "https://cal.example.com/jordan",
    });
    const srv = await startServer(cfg);
    t.after(async () => {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const authHeaders = {
      Authorization: `Bearer ${STRONG_SECRET}`,
      "Content-Type": "application/json",
    };

    // Unauthorized fails with 401
    const unauth = await fetch(`${srv.url}/api/studio/videos`);
    assert.equal(unauth.status, 401);

    // robots.txt disallows all
    const robots = await fetch(`${srv.url}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Disallow:\s*\//);

    // Oversize create rejected with 413
    const tooBigCreate = await fetch(`${srv.url}/api/studio/videos`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Too big", sizeBytes: 10_000, durationMs: 2000 }),
    });
    assert.equal(tooBigCreate.status, 413);

    // Create & upload v1 (2048 bytes)
    const v1Bytes = Buffer.alloc(2048, 0x41);
    const createdRes = await fetch(`${srv.url}/api/studio/videos`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Secret Client Review", sizeBytes: v1Bytes.length, durationMs: 6000, cta: "book" }),
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    const token = created.url.split("/v/")[1];

    // Simulate other in-flight writes consuming the remaining free space.
    srv.storage.reservedBytes = Number.MAX_SAFE_INTEGER;
    assert.equal((await fetch(created.uploadUrl, { method: "PUT", body: v1Bytes })).status, 507);
    srv.storage.reservedBytes = 0;
    assert.equal((await fetch(created.uploadUrl, { method: "PUT", body: Buffer.alloc(4097) })).status, 413);
    const unsigned = new URL(created.uploadUrl);
    unsigned.search = "";
    assert.equal((await fetch(unsigned, { method: "PUT", body: v1Bytes })).status, 403);

    const putV1 = await fetch(created.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "video/mp4" },
      body: v1Bytes,
    });
    assert.equal(putV1.status, 200);

    const compV1 = await fetch(`${srv.url}/api/studio/videos/${created.id}/complete`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sizeBytes: v1Bytes.length, durationMs: 6000 }),
    });
    assert.equal(compV1.status, 200);

    // Verify viewer privacy headers & generic OG metadata (no title leak in OG/title)
    const viewerRes = await fetch(`${srv.url}/v/${token}`);
    assert.equal(viewerRes.status, 200);
    assert.match(viewerRes.headers.get("x-robots-tag") || "", /noindex/);
    assert.equal(viewerRes.headers.get("referrer-policy"), "no-referrer");
    const html = await viewerRes.text();
    assert.match(html, /<title>A video from Jordan Lee<\/title>/);
    assert.match(html, /<meta property="og:title" content="A video from Jordan Lee">/);
    assert.match(html, /Secret Client Review/); // shown in h1
    assert.match(html, /Schedule a chat/);

    // Now start a replacement upload (v2) and fail it in TWO ways:
    // (a) chunked upload exceeding MAX_VIDEO_BYTES (4096) without Content-Length
    const freshRes = await fetch(`${srv.url}/api/studio/videos/${created.id}/upload-url`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.equal(freshRes.status, 200);
    const fresh = await freshRes.json();

    const oversizedStatus = await new Promise((resolve, reject) => {
      const u = new URL(fresh.uploadUrl);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: `${u.pathname}${u.search}`,
          method: "PUT",
          headers: { "Content-Type": "video/mp4", "Transfer-Encoding": "chunked" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.write(Buffer.alloc(3000, 0x42));
      req.write(Buffer.alloc(3000, 0x42));
      req.end();
    });
    assert.equal(oversizedStatus, 411);

    // (b) calling complete with an oversize sizeBytes returns 413, and with a valid sizeBytes returns 409 because pending v2 does not exist
    const oversizeComplete = await fetch(`${srv.url}/api/studio/videos/${created.id}/complete`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sizeBytes: 6000, durationMs: 4000 }),
    });
    assert.equal(oversizeComplete.status, 413);

    const failedComplete = await fetch(`${srv.url}/api/studio/videos/${created.id}/complete`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sizeBytes: 2048, durationMs: 4000 }),
    });
    assert.equal(failedComplete.status, 409);

    // Verify live v1 video is STILL intact and playable!
    const watchRes = await fetch(`${srv.url}/api/studio/watch?t=${token}`);
    assert.equal(watchRes.status, 200);
    const watchData = await watchRes.json();
    assert.equal(watchData.status, "live");
    const mediaRes = await fetch(watchData.src);
    assert.equal(mediaRes.status, 200);
    const downloaded = Buffer.from(await mediaRes.arrayBuffer());
    assert.equal(Buffer.compare(downloaded, v1Bytes), 0);

    // Cross-origin POST /api/studio/watch is rejected with 403
    const crossOrigin = await fetch(`${srv.url}/api/studio/watch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example.net",
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ t: token, session: "session-1234567890abcdef", percent: 50 }),
    });
    assert.equal(crossOrigin.status, 403);
  });
});
