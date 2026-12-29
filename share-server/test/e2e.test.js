/**
 * Full end-to-end integration test running the REAL Glacier Studio recorder server.py
 * (copied to an isolated temp folder with temp home/downloads/env and spare port)
 * against this share server on BOTH disk storage and S3-compatible storage (fake-s3).
 *
 * Covers: record + finish -> share -> watch + iPhone Safari Range seek -> view tracking ->
 * trim & replace at the same link -> switch off & on -> expire -> delete.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.js";
import { startServer } from "../src/server.js";
import { startFakeS3 } from "./fake-s3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_STUDIO_DIR =
  process.env.STUDIO_RECORDER_DIR || path.resolve(__dirname, "..", "..", "recorder");
const SOURCE_RECORDER = path.join(SOURCE_STUDIO_DIR, "server.py");
const SOURCE_RECORDER_CONFIG = path.join(SOURCE_STUDIO_DIR, "studio_config.py");
const HAS_RECORDER = fs.existsSync(SOURCE_RECORDER);
const STRONG_SECRET = "Z4mN9pQ2rS7tV1wX6yB3cD8fG5hJ0kL2mP4qR8sT";

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function makeTestVideo(outPath) {
  const res = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=6",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      outPath,
    ],
    { windowsHide: true, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(res.status, 0, `ffmpeg failed: ${res.stderr}`);
  assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 10_000);
}

async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Recorder at ${url} did not become healthy within ${timeoutMs}ms`);
}

async function waitForShareState(recorderUrl, recId, expectedState, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await fetch(`${recorderUrl}/api/recordings/${recId}`);
    if (res.ok) {
      last = await res.json();
      if (last.share?.state === expectedState) return last;
      if (last.share?.state === "failed" && expectedState !== "failed") {
        throw new Error(`Upload failed: ${last.share.error}`);
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for share.state=${expectedState}; last=${JSON.stringify(last?.share)}`);
}

async function runFullLifecycle(t, { driver }) {
  assert.ok(fs.existsSync(SOURCE_RECORDER), `Expected recorder at ${SOURCE_RECORDER}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `glacier-e2e-${driver}-`));
  const shareDataDir = path.join(tmpRoot, "share-data");
  const recCodeDir = path.join(tmpRoot, "recorder", "studio");
  const recHome = path.join(tmpRoot, "studio-home");
  const recDownloads = path.join(tmpRoot, "downloads");
  const recEnvFile = path.join(tmpRoot, "glacier-studio.env");
  const videoFixture = path.join(tmpRoot, "sample.mp4");

  fs.mkdirSync(recCodeDir, { recursive: true });
  fs.mkdirSync(recHome, { recursive: true });
  fs.mkdirSync(recDownloads, { recursive: true });
  fs.copyFileSync(SOURCE_RECORDER, path.join(recCodeDir, "server.py"));
  if (fs.existsSync(SOURCE_RECORDER_CONFIG)) {
    fs.copyFileSync(SOURCE_RECORDER_CONFIG, path.join(recCodeDir, "studio_config.py"));
  }

  makeTestVideo(videoFixture);
  const sampleBytes = fs.readFileSync(videoFixture);

  let fakeS3 = null;
  if (driver === "s3") {
    fakeS3 = await startFakeS3({
      rootDir: path.join(tmpRoot, "s3-data"),
      bucket: "studio-e2e-bucket",
      accessKeyId: "E2EACCESSKEY123456",
      secretAccessKey: "E2ESecretKey9876543210abcdef",
      region: "auto",
    });
  }

  const shareEnv = {
    STUDIO_API_SECRET: STRONG_SECRET,
    HOST: "127.0.0.1",
    PORT: "0",
    DATA_DIR: shareDataDir,
    DISPLAY_NAME: "Alex Rivera",
    ACCENT_COLOR: "#2563EB",
    CTA_TEXT: "Book a call",
    CTA_URL: "https://cal.example.com/alex",
    STORAGE_DRIVER: driver,
    ...(fakeS3
      ? {
          S3_ENDPOINT: fakeS3.endpoint,
          S3_BUCKET: fakeS3.bucket,
          S3_ACCESS_KEY_ID: fakeS3.accessKeyId,
          S3_SECRET_ACCESS_KEY: fakeS3.secretAccessKey,
          S3_REGION: fakeS3.region,
          S3_URL_STYLE: "path",
        }
      : {}),
  };

  const shareServer = await startServer(loadConfig(shareEnv));
  const recPort = await findFreePort();
  const recUrl = `http://127.0.0.1:${recPort}`;

  fs.writeFileSync(
    recEnvFile,
    `STUDIO_SITE=${shareServer.url}\nSTUDIO_API_SECRET=${STRONG_SECRET}\n`,
    "utf8",
  );

  const pyProc = spawn("python", [path.join(recCodeDir, "server.py"), "--port", String(recPort)], {
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: tmpRoot, TMP: tmpRoot, HOME: tmpRoot, USERPROFILE: tmpRoot,
      STUDIO_SITE: shareServer.url,
      STUDIO_API_SECRET: STRONG_SECRET,
      STUDIO_HOME: recHome,
      STUDIO_DOWNLOADS: recDownloads,
      STUDIO_ENV: recEnvFile,
      STUDIO_UPLOAD_BACKOFF: "0.2",
      GLACIER_STUDIO_HOME: recHome,
      GLACIER_STUDIO_DOWNLOADS: recDownloads,
      GLACIER_STUDIO_ENV: recEnvFile,
      GLACIER_STUDIO_UPLOAD_BACKOFF: "0.2",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let pyStderr = "";
  pyProc.stderr.on("data", (d) => {
    pyStderr += d.toString("utf8");
  });

  t.after(async () => {
    if (!pyProc.killed) {
      pyProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (pyProc.exitCode === null) pyProc.kill("SIGKILL");
    }
    await shareServer.close();
    if (fakeS3) await fakeS3.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const health = await waitForHealth(recUrl).catch((err) => {
    throw new Error(`${err.message}\nRecorder stderr:\n${pyStderr}`);
  });
  assert.equal(health.ok, true);
  assert.equal(health.ffmpeg, true);
  assert.equal(health.connected, true);

  const recHeaders = {
    "X-Studio": "1",
    Origin: recUrl,
    "Content-Type": "application/json",
  };

  // 1. Create recording, stream chunk, finish
  const createRec = await fetch(`${recUrl}/api/recordings`, {
    method: "POST",
    headers: recHeaders,
    body: JSON.stringify({ kind: "screen", title: "Quarterly Walkthrough", ext: "mp4" }),
  });
  assert.equal(createRec.status, 201);
  const { id: recId } = await createRec.json();

  const chunkRes = await fetch(`${recUrl}/api/recordings/${recId}/chunk?seq=0`, {
    method: "POST",
    headers: { "X-Studio": "1", Origin: recUrl, "Content-Type": "application/octet-stream" },
    body: sampleBytes,
  });
  assert.equal(chunkRes.status, 200);

  const finishRes = await fetch(`${recUrl}/api/recordings/${recId}/finish`, {
    method: "POST",
    headers: recHeaders,
    body: JSON.stringify({ durationMs: 6000 }),
  });
  assert.equal(finishRes.status, 200);
  const finished = await finishRes.json();
  assert.equal(finished.state, "ready");
  assert.ok(finished.durationMs >= 5000 && finished.durationMs <= 7000);

  // 2. Share via real recorder -> wait until live on share server
  const shareRes = await fetch(`${recUrl}/api/recordings/${recId}/share`, {
    method: "POST",
    headers: recHeaders,
    body: JSON.stringify({ expiresDays: 30, cta: "book" }),
  });
  assert.equal(shareRes.status, 200);
  const { url: shareUrl } = await shareRes.json();
  assert.ok(shareUrl.startsWith(`${shareServer.url}/v/`));
  const token = shareUrl.split("/v/")[1];
  assert.ok(token.length >= 22);

  const liveRec = await waitForShareState(recUrl, recId, "live");
  assert.equal(liveRec.share.state, "live");
  assert.equal(liveRec.share.progress, 1);

  const dbRowV1 = shareServer.db.getByToken(token);
  assert.ok(dbRowV1);
  const v1StorageKey = dbRowV1.storage_key;
  const v1PosterKey = dbRowV1.poster_key;
  assert.ok(v1PosterKey, "Poster should have been uploaded and verified");

  // 3. Watch page, poster redirect, iPhone Safari Range probe (bytes=0-1), and view tracking
  const pageRes = await fetch(shareUrl);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get("x-robots-tag") || "", /noindex/);
  assert.equal(pageRes.headers.get("referrer-policy"), "no-referrer");
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /Quarterly Walkthrough/);
  assert.match(pageHtml, /From Alex Rivera/);
  assert.match(pageHtml, /Book a call/);
  // Generic OG metadata must NEVER include the video title
  assert.ok(!/<meta[^>]+og:title[^>]+Quarterly Walkthrough/i.test(pageHtml));
  // No third-party external URLs in page (except configured CTA link)
  assert.ok(!/fonts\.googleapis\.com|googletagmanager|posthog|facebook/i.test(pageHtml));

  // Poster redirect (302) -> valid JPEG
  const posterRedirect = await fetch(`${shareUrl}/poster.jpg`, { redirect: "manual" });
  assert.equal(posterRedirect.status, 302);
  const posterLocation = posterRedirect.headers.get("location");
  assert.ok(posterLocation);
  const posterImgRes = await fetch(posterLocation);
  assert.equal(posterImgRes.status, 200);
  const posterBuf = Buffer.from(await posterImgRes.arrayBuffer());
  assert.equal(posterBuf[0], 0xff);
  assert.equal(posterBuf[1], 0xd8);

  // Watch GET gives signed playback URL and does NOT count a view
  const watchGet = await fetch(`${shareServer.url}/api/studio/watch?t=${token}`);
  assert.equal(watchGet.status, 200);
  const watchData = await watchGet.json();
  assert.equal(watchData.status, "live");
  assert.ok(watchData.src);

  // iPhone Safari probe: Range: bytes=0-1 -> 206 Partial Content with 2 bytes
  const safariProbe = await fetch(watchData.src, { headers: { Range: "bytes=0-1" } });
  assert.equal(safariProbe.status, 206);
  assert.equal(safariProbe.headers.get("accept-ranges"), "bytes");
  assert.equal(safariProbe.headers.get("content-type"), "video/mp4");
  assert.match(safariProbe.headers.get("content-range") || "", /^bytes 0-1\/\d+$/);
  const probeBytes = Buffer.from(await safariProbe.arrayBuffer());
  assert.equal(probeBytes.length, 2);

  // Mid-file seek Range request
  const midSeek = await fetch(watchData.src, { headers: { Range: "bytes=1024-2047" } });
  assert.equal(midSeek.status, 206);
  assert.equal((await midSeek.arrayBuffer()).byteLength, 1024);

  // Confirm email scanners / page loads / Range reads counted ZERO views
  const onlineBeforePlay = await (await fetch(`${recUrl}/api/online`)).json();
  assert.equal(onlineBeforePlay.videos.length, 1);
  assert.equal(onlineBeforePlay.videos[0].views, 0);

  // Simulate real playback watch milestones (25% then 100%)
  const sessionId = "e2e-viewer-session-0123456789abcdef";
  const post25 = await fetch(`${shareServer.url}/api/studio/watch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: shareServer.url },
    body: JSON.stringify({ t: token, session: sessionId, percent: 25 }),
  });
  assert.equal(post25.status, 200);

  const post100 = await fetch(`${shareServer.url}/api/studio/watch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: shareServer.url },
    body: JSON.stringify({ t: token, session: sessionId, percent: 100 }),
  });
  assert.equal(post100.status, 200);

  const onlineAfterPlay = await (await fetch(`${recUrl}/api/online`)).json();
  assert.equal(onlineAfterPlay.videos[0].views, 1);
  assert.equal(onlineAfterPlay.videos[0].maxPercent, 100);
  assert.ok(onlineAfterPlay.videos[0].lastViewedAt);

  // 4. Trim & replace via real recorder -> same share link, new object, old object cleaned up
  const trimRes = await fetch(`${recUrl}/api/recordings/${recId}/trim`, {
    method: "POST",
    headers: recHeaders,
    body: JSON.stringify({ startMs: 1000, endMs: 4000 }),
  });
  assert.equal(trimRes.status, 200);
  const trimmedRec = await waitForShareState(recUrl, recId, "live", 25_000);
  assert.equal(trimmedRec.share.url, shareUrl);
  assert.ok(trimmedRec.durationMs >= 2400 && trimmedRec.durationMs <= 3600);

  const dbRowV2 = shareServer.db.getByToken(token);
  assert.notEqual(dbRowV2.storage_key, v1StorageKey, "Trim must replace object at a new storage key");
  assert.equal(dbRowV2.pending_storage_key, null);

  // Old v1 objects must have been deleted from storage
  const oldHead = await shareServer.storage.headObject(v1StorageKey);
  assert.equal(oldHead.exists, false, "Replaced old video object should be deleted");
  if (fakeS3) {
    assert.deepEqual(fakeS3.listKeys().sort(), [dbRowV2.poster_key, dbRowV2.storage_key].sort());
  }

  // 5. Switch off & back on via real recorder
  assert.equal((await fetch(watchData.src)).status, 404);
  const saved = await (await fetch(`${shareServer.url}/api/studio/watch?t=${token}`)).json();
  for (const media of [saved.src, saved.poster]) {
    assert.equal(new URL(media).origin, shareServer.url);
    assert.equal((await fetch(new URL(media).origin + new URL(media).pathname)).status, 404);
    const suffix = await fetch(media, { headers: { Range: "bytes=-2" } });
    assert.equal(suffix.status, 206);
    assert.equal((await suffix.arrayBuffer()).byteLength, 2);
    const head = await fetch(media, { method: "HEAD", headers: { Range: "bytes=0-1" } });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get("content-length")) > 2);
    assert.equal((await fetch(media, { headers: { Range: "bytes=99999999999-" } })).status, 416);
  }
  const offRes = await fetch(`${recUrl}/api/recordings/${recId}/share/off`, {
    method: "POST",
    headers: recHeaders,
    body: "{}",
  });
  assert.equal(offRes.status, 200);

  for (const media of [saved.src, saved.poster]) {
    assert.equal((await fetch(media, { headers: { Range: "bytes=0-1" } })).status, 404);
    assert.equal((await fetch(media, { method: "HEAD" })).status, 404);
  }
  const offPage = await fetch(shareUrl);
  assert.equal(offPage.status, 404);
  const offHtml = await offPage.text();
  assert.match(offHtml, /Video unavailable/);
  assert.equal((await fetch(`${shareServer.url}/api/studio/watch?t=${token}`)).status, 404);
  assert.equal((await fetch(`${shareUrl}/poster.jpg`, { redirect: "manual" })).status, 404);

  const onRes = await fetch(`${recUrl}/api/recordings/${recId}/share/on`, {
    method: "POST",
    headers: recHeaders,
    body: "{}",
  });
  assert.equal(onRes.status, 200);
  assert.equal((await fetch(shareUrl)).status, 200);

  // 6. Expiry -> identical 404 response as switched off and invalid token
  const expiredIso = new Date(Date.now() - 60_000).toISOString();
  shareServer.db.db.prepare("UPDATE studio_videos SET expires_at = ? WHERE token = ?").run(expiredIso, token);

  const expPage = await fetch(shareUrl);
  assert.equal(expPage.status, 404);
  const expHtml = await expPage.text();
  const badTokenPage = await fetch(`${shareServer.url}/v/nonexistentToken1234567890`);
  assert.equal(badTokenPage.status, 404);
  const badHtml = await badTokenPage.text();
  assert.equal(expHtml, offHtml, "Expired and switched-off pages must be identical");
  assert.equal(expHtml, badHtml, "Expired and bad-token pages must be identical");
  assert.equal((await fetch(`${shareServer.url}/api/studio/watch?t=${token}`)).status, 404);
  assert.equal((await fetch(`${shareUrl}/poster.jpg`, { redirect: "manual" })).status, 404);
  assert.equal((await fetch(saved.src)).status, 404);
  assert.equal((await fetch(saved.poster)).status, 404);

  // 7. Delete via real recorder -> removes online copy & storage files
  const delRes = await fetch(`${recUrl}/api/recordings/${recId}`, {
    method: "DELETE",
    headers: { "X-Studio": "1", Origin: recUrl },
  });
  assert.equal(delRes.status, 200);
  const delData = await delRes.json();
  assert.equal(delData.ok, true);
  assert.equal(delData.onlineDeleted, true);

  assert.equal(shareServer.db.getByToken(token), null);
  assert.equal((await shareServer.storage.headObject(dbRowV2.storage_key)).exists, false);
  assert.equal((await shareServer.storage.headObject(dbRowV2.poster_key)).exists, false);
  if (fakeS3) {
    assert.deepEqual(fakeS3.listKeys(), [], "All S3 objects must be deleted");
  }

  // Confirm recorder stderr never leaked the secret
  assert.ok(!pyStderr.includes(STRONG_SECRET), "Recorder logs must never contain STUDIO_API_SECRET");
}

describe("end-to-end with real Glacier Studio recorder (server.py)", {
  skip: !HAS_RECORDER && "Set STUDIO_RECORDER_DIR to the folder containing server.py to run recorder E2E tests",
}, () => {
  it("runs full share/watch/trim/off/expire/delete lifecycle on disk storage", async (t) => {
    await runFullLifecycle(t, { driver: "disk" });
  });

  it("runs full share/watch/trim/off/expire/delete lifecycle on S3-compatible storage", async (t) => {
    await runFullLifecycle(t, { driver: "s3" });
  });
});
