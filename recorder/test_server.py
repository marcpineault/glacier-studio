#!/usr/bin/env python3
"""End-to-end and unit tests for the Studio local server and launcher.

Runs real ffmpeg-generated fragmented MP4 and WebM files, real chunk uploads,
process kill + restart recovery, ffprobe verification, Range/206 playback,
trim/untrim, hostile security checks, fake site/storage sharing + retries +
resume, scripts API, and launcher checks.

Runs with its own settings file, and temporary STUDIO_HOME, STUDIO_DOWNLOADS, STUDIO_ENV,
and spare local ports only. Never touches real ~/Downloads, Videos, Desktop,
Start Menu, or live websites.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import http.client
import io
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

STUDIO_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(STUDIO_DIR))

os.environ["STUDIO_CONFIG"] = str(STUDIO_DIR / "no-such-config.json")  # test the neutral defaults
import server as studio_server  # noqa: E402


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_fmp4(path: Path, duration_s: float = 3.0) -> None:
    """Create a real fragmented MP4 (H.264 yuv420p + AAC) like Chrome MediaRecorder."""
    ffmpeg, _ = studio_server.find_media_tools()
    assert ffmpeg, "ffmpeg is required for tests"
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc2=size=640x360:rate=30:duration={duration_s}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={duration_s}",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
        "-c:a", "aac", "-b:a", "96k",
        "-movflags", "frag_keyframe+empty_moov+default_base_moof",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, **studio_server.subprocess_kwargs())
    assert res.returncode == 0, f"ffmpeg fMP4 failed: {res.stderr}"


def make_webm(path: Path, duration_s: float = 2.5) -> None:
    """Create a real WebM (VP8 + Opus) like Chrome MediaRecorder fallback."""
    ffmpeg, _ = studio_server.find_media_tools()
    assert ffmpeg, "ffmpeg is required for tests"
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc2=size=640x360:rate=25:duration={duration_s}",
        "-f", "lavfi", "-i", f"sine=frequency=520:sample_rate=48000:duration={duration_s}",
        "-c:v", "libvpx", "-b:v", "400k", "-deadline", "realtime",
        "-c:a", "libopus", "-b:a", "64k",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, **studio_server.subprocess_kwargs())
    assert res.returncode == 0, f"ffmpeg WebM failed: {res.stderr}"


def raw_http(
    port: int,
    method: str,
    path: str,
    body: Optional[bytes] = None,
    headers: Optional[Dict[str, str]] = None,
    host_header: Optional[str] = None,
) -> Tuple[int, Dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    hdrs: Dict[str, str] = {"Host": host_header if host_header is not None else f"127.0.0.1:{port}"}
    if headers:
        hdrs.update(headers)
    if body is not None and "Content-Length" not in hdrs:
        hdrs["Content-Length"] = str(len(body))
    try:
        conn.putrequest(method, path, skip_host=True)
        for k, v in hdrs.items():
            conn.putheader(k, v)
        conn.endheaders()
        if body:
            conn.send(body)
        resp = conn.getresponse()
        data = resp.read()
        resp_hdrs = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, resp_hdrs, data
    finally:
        conn.close()


def api_json(
    port: int,
    method: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    x_studio: Optional[str] = "1",
    extra_headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Any]:
    hdrs: Dict[str, str] = {}
    if method not in ("GET", "HEAD") and x_studio is not None:
        hdrs["X-Studio"] = x_studio
    body: Optional[bytes] = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    if extra_headers:
        hdrs.update(extra_headers)
    status, _, raw = raw_http(port, method, path, body=body, headers=hdrs)
    parsed = json.loads(raw.decode("utf-8")) if raw else None
    return status, parsed


def upload_chunks(port: int, rec_id: str, data: bytes, chunk_size: int = 32768) -> int:
    seq = 0
    for offset in range(0, len(data), chunk_size):
        piece = data[offset:offset + chunk_size]
        status, _, raw = raw_http(
            port,
            "POST",
            f"/api/recordings/{rec_id}/chunk?seq={seq}",
            body=piece,
            headers={"X-Studio": "1", "Content-Type": "application/octet-stream"},
        )
        assert status == 200, f"chunk {seq} failed: {status} {raw}"
        seq += 1
    return seq


def wait_until(predicate, timeout: float = 15.0, interval: float = 0.1):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(interval)
    return last


# ---------------------------------------------------------------------------
# Fake sharing server + fake S3/R2 storage (in-process, zero network)
# ---------------------------------------------------------------------------

class FakeSiteState:
    def __init__(self, secret: str) -> None:
        self.secret = secret
        self.lock = threading.RLock()
        self.videos: Dict[str, Dict[str, Any]] = {}
        self.objects: Dict[str, bytes] = {}
        self.put_failures_remaining = 0
        self.put_block_event: Optional[threading.Event] = None
        self.fail_delete = False
        self.upload_url_calls = 0
        self.complete_calls = 0
        self.put_calls = 0
        self.patch_calls: List[Tuple[str, Dict[str, Any]]] = []
        self.extra_remote_videos: List[Dict[str, Any]] = []


def start_fake_site(secret: str) -> Tuple[ThreadingHTTPServer, FakeSiteState, str]:
    state = FakeSiteState(secret)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def _send(self, code: int, obj: Any = None):
            raw = json.dumps(obj).encode("utf-8") if obj is not None else b""
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            if self.command != "HEAD" and raw:
                self.wfile.write(raw)

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization") or ""
            if auth != f"Bearer {state.secret}":
                self._send(401, {"error": "Unauthorized"})
                return False
            return True

        def _read_json(self) -> Dict[str, Any]:
            n = int(self.headers.get("Content-Length") or "0")
            if n <= 0:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8"))

        def _base_url(self) -> str:
            return f"http://127.0.0.1:{self.server.server_address[1]}"

        def do_PUT(self):
            # Fake S3/R2 presigned PUT endpoint: /storage/<key>?X-Amz-Signature=...
            parsed = urlparse(self.path)
            if not parsed.path.startswith("/storage/"):
                self._send(404, {"error": "Not found"})
                return
            key = parsed.path[len("/storage/"):]
            n = int(self.headers.get("Content-Length") or "0")
            data = self.rfile.read(n) if n > 0 else b""
            if state.put_block_event is not None:
                state.put_block_event.wait(timeout=10.0)
            with state.lock:
                state.put_calls += 1
                if state.put_failures_remaining > 0:
                    state.put_failures_remaining -= 1
                    self._send(500, {"error": "Simulated storage failure"})
                    return
                state.objects[key] = data
            try:
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def do_GET(self):
            if self.path == "/api/studio/videos":
                if not self._check_auth():
                    return
                with state.lock:
                    items = []
                    for v in state.videos.values():
                        items.append({
                            "id": v["id"],
                            "url": v["url"],
                            "title": v["title"],
                            "status": v["status"],
                            "revoked": v["revoked"],
                            "views": v["views"],
                            "lastViewedAt": v["lastViewedAt"],
                            "maxPercent": v["maxPercent"],
                            "cta": v["cta"],
                        })
                    items.extend(state.extra_remote_videos)
                self._send(200, items)
                return
            self._send(404, {"error": "Not found"})

        def do_POST(self):
            if not self._check_auth():
                return
            if self.path == "/api/studio/videos":
                body = self._read_json()
                vid = f"vid-{secrets.token_hex(6)}"
                tok = secrets.token_urlsafe(18)
                vkey = f"studio/{vid}/{secrets.token_hex(4)}.mp4"
                pkey = f"studio/{vid}/{secrets.token_hex(4)}.jpg"
                url = f"{self._base_url()}/v/{tok}"
                with state.lock:
                    state.videos[vid] = {
                        "id": vid,
                        "token": tok,
                        "url": url,
                        "title": body.get("title"),
                        "durationMs": body.get("durationMs"),
                        "sizeBytes": body.get("sizeBytes"),
                        "cta": body.get("cta"),
                        "expiresDays": body.get("expiresDays"),
                        "status": "uploading",
                        "revoked": False,
                        "storage_key": vkey,
                        "poster_key": pkey,
                        "pending_key": vkey,
                        "pending_poster_key": pkey,
                        "views": 0,
                        "lastViewedAt": None,
                        "maxPercent": 0,
                    }
                self._send(200, {
                    "id": vid,
                    "url": url,
                    "uploadUrl": f"{self._base_url()}/storage/{vkey}?X-Amz-Signature=fakesig123",
                    "posterUploadUrl": f"{self._base_url()}/storage/{pkey}?X-Amz-Signature=fakepostersig456",
                })
                return

            parts = self.path.strip("/").split("/")
            if len(parts) == 5 and parts[:3] == ["api", "studio", "videos"] and parts[4] == "upload-url":
                vid = parts[3]
                with state.lock:
                    v = state.videos.get(vid)
                    if not v:
                        self._send(404, {"error": "Not found"})
                        return
                    state.upload_url_calls += 1
                    vkey = f"studio/{vid}/{secrets.token_hex(4)}.mp4"
                    pkey = f"studio/{vid}/{secrets.token_hex(4)}.jpg"
                    v["pending_key"] = vkey
                    v["pending_poster_key"] = pkey
                self._send(200, {
                    "uploadUrl": f"{self._base_url()}/storage/{vkey}?X-Amz-Signature=fakesigretry789",
                    "posterUploadUrl": f"{self._base_url()}/storage/{pkey}?X-Amz-Signature=fakeposterretry012",
                })
                return

            if len(parts) == 5 and parts[:3] == ["api", "studio", "videos"] and parts[4] == "complete":
                vid = parts[3]
                body = self._read_json()
                with state.lock:
                    v = state.videos.get(vid)
                    if not v:
                        self._send(404, {"error": "Not found"})
                        return
                    key = v["pending_key"]
                    obj = state.objects.get(key)
                    if obj is None or len(obj) != int(body.get("sizeBytes", -1)):
                        self._send(400, {"error": "Uploaded object missing or wrong size"})
                        return
                    # Delete replaced old object
                    old_key = v["storage_key"]
                    if old_key != key and old_key in state.objects:
                        del state.objects[old_key]
                    v["storage_key"] = key
                    v["poster_key"] = v["pending_poster_key"]
                    v["durationMs"] = body.get("durationMs")
                    v["sizeBytes"] = body.get("sizeBytes")
                    v["status"] = "live"
                    state.complete_calls += 1
                self._send(200, {"ok": True, "status": "live"})
                return

            self._send(404, {"error": "Not found"})

        def do_PATCH(self):
            if not self._check_auth():
                return
            parts = self.path.strip("/").split("/")
            if len(parts) == 4 and parts[:3] == ["api", "studio", "videos"]:
                vid = parts[3]
                body = self._read_json()
                with state.lock:
                    v = state.videos.get(vid)
                    if not v:
                        self._send(404, {"error": "Not found"})
                        return
                    state.patch_calls.append((vid, body))
                    if "title" in body:
                        v["title"] = body["title"]
                    if "revoked" in body:
                        v["revoked"] = bool(body["revoked"])
                    if "cta" in body:
                        v["cta"] = body["cta"]
                    if "expiresDays" in body:
                        v["expiresDays"] = body["expiresDays"]
                self._send(200, {"ok": True})
                return
            self._send(404, {"error": "Not found"})

        def do_DELETE(self):
            if not self._check_auth():
                return
            parts = self.path.strip("/").split("/")
            if len(parts) == 4 and parts[:3] == ["api", "studio", "videos"]:
                vid = parts[3]
                with state.lock:
                    if state.fail_delete:
                        self._send(500, {"error": "Simulated remote delete failure"})
                        return
                    v = state.videos.pop(vid, None)
                    if not v:
                        self._send(404, {"error": "Not found"})
                        return
                    state.objects.pop(v["storage_key"], None)
                    state.objects.pop(v["poster_key"], None)
                self._send(200, {"ok": True})
                return
            self._send(404, {"error": "Not found"})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.daemon_threads = True
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, state, f"http://127.0.0.1:{srv.server_address[1]}"


# ---------------------------------------------------------------------------
# Subprocess server helper (for real kill/restart + log inspection tests)
# ---------------------------------------------------------------------------

class ServerProcess:
    def __init__(
        self,
        home_dir: Path,
        downloads_dir: Path,
        port: Optional[int] = None,
        secret: Optional[str] = None,
        site_url: Optional[str] = None,
        env_file: Optional[Path] = None,
        config: Optional[Path] = None,
        keep_env: bool = True,
    ) -> None:
        self.config = config
        self.keep_env = keep_env
        self.home_dir = home_dir
        self.downloads_dir = downloads_dir
        self.port = port or find_free_port()
        self.secret = secret
        self.site_url = site_url
        self.env_file = env_file or (home_dir / "_no_such_env.env")
        self.log_path = home_dir / f"_test_server_{self.port}_{secrets.token_hex(3)}.log"
        self.proc: Optional[subprocess.Popen] = None

    def start(self) -> None:
        env = os.environ.copy()
        env["STUDIO_HOME"] = str(self.home_dir)
        if self.keep_env:
            env["STUDIO_DOWNLOADS"] = str(self.downloads_dir)
        else:
            env.pop("STUDIO_DOWNLOADS", None)
        env["STUDIO_CONFIG"] = str(self.config or self.home_dir / "no-config.json")
        env["STUDIO_ENV"] = str(self.env_file)
        env["STUDIO_UPLOAD_BACKOFF"] = "0.1"
        env["STUDIO_NO_REVEAL"] = "1"
        if self.secret is not None:
            env["STUDIO_API_SECRET"] = self.secret
        else:
            env.pop("STUDIO_API_SECRET", None)
        if self.site_url is not None:
            env["STUDIO_SITE"] = self.site_url
        else:
            env.pop("STUDIO_SITE", None)

        log_fh = open(self.log_path, "ab")
        try:
            self.proc = subprocess.Popen(
                [sys.executable, str(STUDIO_DIR / "server.py"), "--port", str(self.port)],
                env=env,
                stdout=log_fh,
                stderr=log_fh,
                **studio_server.subprocess_kwargs(),
            )
        finally:
            log_fh.close()

        ok = wait_until(self._is_healthy, timeout=10.0, interval=0.1)
        if not ok:
            log_txt = self.read_logs()
            self.stop()
            raise AssertionError(f"Server did not become healthy on port {self.port}:\n{log_txt}")

    def _is_healthy(self) -> bool:
        if self.proc and self.proc.poll() is not None:
            return False
        try:
            status, data = api_json(self.port, "GET", "/api/health")
            return status == 200 and isinstance(data, dict) and data.get("ok") is True
        except OSError:
            return False

    def kill_hard(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(timeout=5)
        self.proc = None

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.proc = None

    def read_logs(self) -> str:
        if self.log_path.is_file():
            return self.log_path.read_text(encoding="utf-8", errors="replace")
        return ""


# ---------------------------------------------------------------------------
# Test Suite
# ---------------------------------------------------------------------------

class StudioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.fixtures_dir = Path(tempfile.mkdtemp(prefix="studio_fixtures_"))
        cls.fmp4_path = cls.fixtures_dir / "sample_fmp4.mp4"
        cls.fmp4_long_path = cls.fixtures_dir / "sample_fmp4_4s.mp4"
        cls.webm_path = cls.fixtures_dir / "sample_webm.webm"
        make_fmp4(cls.fmp4_path, duration_s=3.0)
        make_fmp4(cls.fmp4_long_path, duration_s=4.0)
        make_webm(cls.webm_path, duration_s=2.5)

        ffmpeg, ffprobe = studio_server.find_media_tools()
        cls.media = studio_server.MediaProcessor(ffmpeg, ffprobe)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.fixtures_dir, ignore_errors=True)

    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="studio_test_"))
        self.home_dir = self.tmp_dir / "home"
        self.downloads_dir = self.tmp_dir / "downloads"
        self.home_dir.mkdir(parents=True, exist_ok=True)
        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        site = self.tmp_dir / "www"
        (site / "scripts").mkdir(parents=True)
        (site / "scripts" / "01-raised-beds.json").write_text(json.dumps({
            "title": "Raised beds in one afternoon",
            "slides": [
                {"kicker": "Start here", "say": "SAY: Pick a sunny spot.\n(hold up the plan)\n- Mark the corners first."},
                {"title": "Soil", "say": "Fill it with good soil."},
            ],
        }), encoding="utf-8")
        self.config_path = self.tmp_dir / "test.config.json"
        self.config_path.write_text(json.dumps({
            "appName": "Garden <Studio>",
            "colors": {"accent": "#ABCDEF", "base": "red;}body{display:none"},
            "takeFileName": "take-{script}-{time}.mp4",
            "scriptsFolder": str(site / "scripts"),
            "scriptOrder": [{"id": "01-raised-beds", "note": "Film first"}],
            "staticRoot": str(site),
            "secretFile": str(self.tmp_dir / "private-place.env"),
            "shareServer": "https://share.example",
        }), encoding="utf-8")
        self._servers: List[ServerProcess] = []
        self._fake_sites: List[ThreadingHTTPServer] = []

    def tearDown(self) -> None:
        for sp in self._servers:
            sp.stop()
        for fs in self._fake_sites:
            fs.shutdown()
            fs.server_close()
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _spawn_server(
        self,
        port: Optional[int] = None,
        secret: Optional[str] = None,
        site_url: Optional[str] = None,
        env_file: Optional[Path] = None,
        neutral: bool = False,
    ) -> ServerProcess:
        sp = ServerProcess(
            self.home_dir,
            self.downloads_dir,
            port=port,
            secret=secret,
            site_url=site_url,
            env_file=env_file,
            config=None if neutral else self.config_path,
            keep_env=not neutral,
        )
        self._servers.append(sp)
        sp.start()
        return sp

    def _spawn_fake_site(self, secret: str) -> Tuple[FakeSiteState, str]:
        srv, state, url = start_fake_site(secret)
        self._fake_sites.append(srv)
        return state, url

    # ------------------------------------------------------------------
    # 1. Recording lifecycle: real fragmented MP4, WebM, chunks, ffprobe,
    #    faststart, Range/206, trim/untrim, keep, corrupt raw retention
    # ------------------------------------------------------------------

    def test_fmp4_chunks_finish_range_trim_untrim_and_keep(self) -> None:
        sp = self._spawn_server()
        port = sp.port

        # Health (disconnected mode)
        st, health = api_json(port, "GET", "/api/health")
        self.assertEqual(st, 200)
        self.assertTrue(health["ok"])
        self.assertTrue(health["ffmpeg"])
        self.assertFalse(health["connected"])
        self.assertEqual(health["home"], str(self.home_dir))

        # Create recording (take linked to a shared script)
        st, created = api_json(port, "POST", "/api/recordings", {
            "kind": "take",
            "title": "Garden Walkthrough",
            "ext": "mp4",
            "script": "01-raised-beds",
        })
        self.assertEqual(st, 201)
        rec_id = created["id"]
        rec_dir = self.home_dir / rec_id

        raw_bytes = self.fmp4_path.read_bytes()
        part0 = raw_bytes[:20000]
        part1 = raw_bytes[20000:50000]
        part2 = raw_bytes[50000:]

        # Gap before seq 0 -> 409 {expected: 0}
        st, _, raw = raw_http(port, "POST", f"/api/recordings/{rec_id}/chunk?seq=1", body=part1, headers={"X-Studio": "1"})
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(raw)["expected"], 0)

        # seq 0 -> written to disk immediately
        st, _, raw = raw_http(port, "POST", f"/api/recordings/{rec_id}/chunk?seq=0", body=part0, headers={"X-Studio": "1"})
        self.assertEqual(st, 200)
        self.assertEqual((rec_dir / "raw.mp4").stat().st_size, len(part0))

        # Repeating last seq (0) -> idempotent no-op, size unchanged
        st, _, raw = raw_http(port, "POST", f"/api/recordings/{rec_id}/chunk?seq=0", body=part0, headers={"X-Studio": "1"})
        self.assertEqual(st, 200)
        self.assertTrue(json.loads(raw).get("duplicate"))
        self.assertEqual((rec_dir / "raw.mp4").stat().st_size, len(part0))

        # Gap seq 2 -> 409 {expected: 1}
        st, _, raw = raw_http(port, "POST", f"/api/recordings/{rec_id}/chunk?seq=2", body=part2, headers={"X-Studio": "1"})
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(raw)["expected"], 1)

        # seq 1 & seq 2
        st, _, _ = raw_http(port, "POST", f"/api/recordings/{rec_id}/chunk?seq=1", body=part1, headers={"X-Studio": "1"})
        self.assertEqual(st, 200)
        st, _, _ = raw_http(port, "POST", f"/api/recordings/{rec_id}/chunk?seq=2", body=part2, headers={"X-Studio": "1"})
        self.assertEqual(st, 200)
        self.assertEqual((rec_dir / "raw.mp4").stat().st_size, len(raw_bytes))

        # Finish
        st, rec = api_json(port, "POST", f"/api/recordings/{rec_id}/finish", {"durationMs": 3000})
        self.assertEqual(st, 200)
        self.assertEqual(rec["state"], "ready")
        self.assertFalse(rec["recovered"])
        self.assertGreater(rec["durationMs"], 2500)
        self.assertLess(rec["durationMs"], 3500)

        # Verify raw.mp4 removed after proof, video.mp4 & poster.jpg exist
        video_path = rec_dir / "video.mp4"
        poster_path = rec_dir / "poster.jpg"
        self.assertTrue(video_path.is_file())
        self.assertTrue(poster_path.is_file())
        self.assertFalse((rec_dir / "raw.mp4").exists())

        # ffprobe & iPhone faststart verification
        info = self.media.probe(video_path)
        self.assertEqual(info["video_codec"], "h264")
        self.assertEqual(info["pix_fmt"], "yuv420p")
        self.assertEqual(info["audio_codec"], "aac")
        self.assertAlmostEqual(info["duration"], 3.0, delta=0.4)
        self.assertTrue(studio_server.mp4_moov_before_mdat(video_path), "moov must come before mdat")

        # Range / 206 requests
        full_bytes = video_path.read_bytes()
        total_len = len(full_bytes)

        st, hdrs, data = raw_http(port, "GET", f"/media/{rec_id}/video.mp4")
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get("accept-ranges"), "bytes")
        self.assertEqual(hdrs.get("content-type"), "video/mp4")
        self.assertEqual(data, full_bytes)

        st, hdrs, data = raw_http(port, "HEAD", f"/media/{rec_id}/video.mp4")
        self.assertEqual(st, 200)
        self.assertEqual(int(hdrs["content-length"]), total_len)
        self.assertEqual(data, b"")

        st, hdrs, data = raw_http(port, "GET", f"/media/{rec_id}/video.mp4", headers={"Range": "bytes=0-1023"})
        self.assertEqual(st, 206)
        self.assertEqual(hdrs.get("content-range"), f"bytes 0-1023/{total_len}")
        self.assertEqual(data, full_bytes[:1024])

        st, hdrs, data = raw_http(port, "GET", f"/media/{rec_id}/video.mp4", headers={"Range": "bytes=1024-2047"})
        self.assertEqual(st, 206)
        self.assertEqual(data, full_bytes[1024:2048])

        st, hdrs, data = raw_http(port, "GET", f"/media/{rec_id}/video.mp4", headers={"Range": "bytes=-512"})
        self.assertEqual(st, 206)
        self.assertEqual(hdrs.get("content-range"), f"bytes {total_len - 512}-{total_len - 1}/{total_len}")
        self.assertEqual(data, full_bytes[-512:])

        st, hdrs, _ = raw_http(port, "GET", f"/media/{rec_id}/video.mp4", headers={"Range": "bytes=999999999-"})
        self.assertEqual(st, 416)
        self.assertEqual(hdrs.get("content-range"), f"bytes */{total_len}")

        # Poster served properly
        st, hdrs, jpg = raw_http(port, "GET", f"/media/{rec_id}/poster.jpg")
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get("content-type"), "image/jpeg")
        self.assertTrue(jpg.startswith(b"\xff\xd8"))

        # Keep take -> downloads/take-01-raised-beds-<YYYYMMDDTHHMMSS>.mp4
        st, kept = api_json(port, "POST", f"/api/recordings/{rec_id}/keep", {})
        self.assertEqual(st, 200)
        self.assertTrue(kept["ok"])
        kept_path = Path(kept["path"])
        self.assertTrue(kept_path.is_file())
        self.assertEqual(kept_path.parent, self.downloads_dir)
        self.assertRegex(kept_path.name, r"^take-01-raised-beds-\d{8}T\d{6}\.mp4$")
        self.assertEqual(kept_path.read_bytes(), full_bytes)

        # Trim 500ms..2000ms -> ~1.5s, original.mp4 preserved
        st, trimmed = api_json(port, "POST", f"/api/recordings/{rec_id}/trim", {"startMs": 500, "endMs": 2000})
        self.assertEqual(st, 200)
        self.assertTrue(trimmed["trimmed"])
        self.assertTrue((rec_dir / "original.mp4").is_file())
        trimmed_info = self.media.probe(video_path)
        self.assertEqual(trimmed_info["video_codec"], "h264")
        self.assertEqual(trimmed_info["pix_fmt"], "yuv420p")
        self.assertEqual(trimmed_info["audio_codec"], "aac")
        self.assertAlmostEqual(trimmed_info["duration"], 1.5, delta=0.25)
        self.assertTrue(studio_server.mp4_moov_before_mdat(video_path))

        # Untrim -> restores original ~3.0s
        st, untrimmed = api_json(port, "POST", f"/api/recordings/{rec_id}/untrim", {})
        self.assertEqual(st, 200)
        self.assertFalse(untrimmed["trimmed"])
        self.assertFalse((rec_dir / "original.mp4").exists())
        restored_info = self.media.probe(video_path)
        self.assertAlmostEqual(restored_info["duration"], 3.0, delta=0.4)

        # Reveal endpoint (STUDIO_NO_REVEAL=1 in test env)
        st, rev = api_json(port, "POST", f"/api/recordings/{rec_id}/reveal", {})
        self.assertEqual(st, 200)
        self.assertTrue(rev["ok"])

        # Share while disconnected -> plain error 503
        st, err = api_json(port, "POST", f"/api/recordings/{rec_id}/share", {"expiresDays": 30, "cta": "book"})
        self.assertEqual(st, 503)
        self.assertIn("not connected", err["error"].lower())

        st, err = api_json(port, "GET", "/api/online")
        self.assertEqual(st, 503)

    def test_webm_reencode_and_corrupt_raw_kept(self) -> None:
        sp = self._spawn_server()
        port = sp.port

        # 1. Real WebM (VP8 + Opus) -> re-encoded to H.264 yuv420p + AAC + faststart
        st, created = api_json(port, "POST", "/api/recordings", {
            "kind": "screen",
            "title": "Spring Garden Walkthrough",
            "ext": "webm",
        })
        self.assertEqual(st, 201)
        rec_id = created["id"]
        upload_chunks(port, rec_id, self.webm_path.read_bytes(), chunk_size=24000)

        st, rec = api_json(port, "POST", f"/api/recordings/{rec_id}/finish", {"durationMs": 2500})
        self.assertEqual(st, 200)
        self.assertEqual(rec["state"], "ready")
        rec_dir = self.home_dir / rec_id
        video_path = rec_dir / "video.mp4"
        self.assertFalse((rec_dir / "raw.webm").exists())
        info = self.media.probe(video_path)
        self.assertEqual(info["video_codec"], "h264")
        self.assertEqual(info["pix_fmt"], "yuv420p")
        self.assertEqual(info["audio_codec"], "aac")
        self.assertAlmostEqual(info["duration"], 2.5, delta=0.4)
        self.assertTrue(studio_server.mp4_moov_before_mdat(video_path))
        self.assertTrue((rec_dir / "poster.jpg").is_file())

        # 2. Corrupt raw bytes -> finish fails AND raw.mp4 MUST remain on disk!
        st, created_bad = api_json(port, "POST", "/api/recordings", {
            "kind": "screen",
            "title": "Corrupt Test",
            "ext": "mp4",
        })
        bad_id = created_bad["id"]
        upload_chunks(port, bad_id, b"not a valid video file at all" * 100)
        st, err = api_json(port, "POST", f"/api/recordings/{bad_id}/finish", {"durationMs": 2000})
        self.assertEqual(st, 500)
        self.assertIn("error", err)
        self.assertTrue((self.home_dir / bad_id / "raw.mp4").is_file(), "raw.mp4 MUST be kept when finish fails")

        st, bad_rec = api_json(port, "GET", f"/api/recordings/{bad_id}")
        self.assertEqual(st, 200)
        self.assertEqual(bad_rec["state"], "failed")

    # ------------------------------------------------------------------
    # 2. Kill server mid-recording + restart recovery
    # ------------------------------------------------------------------

    def test_kill_mid_recording_and_recover_on_restart(self) -> None:
        port = find_free_port()
        sp1 = self._spawn_server(port=port)

        st, created = api_json(port, "POST", "/api/recordings", {
            "kind": "screen",
            "title": "Crash Recovery Test",
            "ext": "mp4",
        })
        self.assertEqual(st, 201)
        rec_id = created["id"]

        # Upload first ~75% of a real 4-second fragmented MP4 AND ~80% of a real WebM, then HARD KILL!
        raw_full = self.fmp4_long_path.read_bytes()
        partial = raw_full[: int(len(raw_full) * 0.75)]
        upload_chunks(port, rec_id, partial, chunk_size=25000)

        st, created_w = api_json(port, "POST", "/api/recordings", {
            "kind": "screen",
            "title": "WebM Crash Recovery Test",
            "ext": "webm",
        })
        self.assertEqual(st, 201)
        webm_id = created_w["id"]
        webm_full = self.webm_path.read_bytes()
        webm_partial = webm_full[: int(len(webm_full) * 0.80)]
        upload_chunks(port, webm_id, webm_partial, chunk_size=20000)

        # Hard kill mid-recording (finish was never called!)
        sp1.kill_hard()

        # Verify raw files are safely on disk before restart
        self.assertEqual((self.home_dir / rec_id / "raw.mp4").stat().st_size, len(partial))
        self.assertEqual((self.home_dir / webm_id / "raw.webm").stat().st_size, len(webm_partial))

        # Restart server on the same home_dir
        sp2 = self._spawn_server(port=port)

        for rid, raw_name in ((rec_id, "raw.mp4"), (webm_id, "raw.webm")):
            def check_recovered(target_id=rid):
                st, r = api_json(port, "GET", f"/api/recordings/{target_id}")
                if st == 200 and r.get("state") in ("ready", "failed"):
                    return r
                return None

            rec = wait_until(check_recovered, timeout=15.0, interval=0.15)
            self.assertIsNotNone(rec, f"Recording {rid} did not finish recovering")
            self.assertEqual(rec["state"], "ready", f"Recovery failed for {rid}: {rec}")
            self.assertTrue(rec["recovered"], f"Recovered recording {rid} must have recovered=True")
            self.assertGreater(rec["durationMs"], 500)

            video_path = self.home_dir / rid / "video.mp4"
            self.assertTrue(video_path.is_file())
            self.assertTrue((self.home_dir / rid / "poster.jpg").is_file())
            self.assertFalse((self.home_dir / rid / raw_name).exists())
            info = self.media.probe(video_path)
            self.assertEqual(info["video_codec"], "h264")
            self.assertEqual(info["pix_fmt"], "yuv420p")
            self.assertTrue(studio_server.mp4_moov_before_mdat(video_path))
        sp2.stop()

    # ------------------------------------------------------------------
    # 3. Security: hostile Host, Origin, missing X-Studio, no CORS,
    #    path traversal, no directory listings, no secret/token leakage
    # ------------------------------------------------------------------

    def test_security_host_origin_csrf_traversal_and_static(self) -> None:
        secret = "super-secret-studio-token-99887766"
        fake_state, site_url = self._spawn_fake_site(secret)
        sp = self._spawn_server(secret=secret, site_url=site_url)
        port = sp.port

        for site in ("cross-site", "same-site"):
            st, _, _ = raw_http(port, "GET", "/api/recordings", headers={"Sec-Fetch-Site": site})
            self.assertEqual(st, 403)
        st, headers, _ = raw_http(port, "GET", "/studio/?title=PrivateQuery", headers={"Sec-Fetch-Site": "none"})
        self.assertEqual(st, 200)
        self.assertEqual(headers["cross-origin-resource-policy"], "same-origin")
        self.assertEqual(headers["content-security-policy"], "frame-ancestors 'none'")
        self.assertNotIn("PrivateQuery", sp.read_logs())

        # Hostile Host headers (DNS rebinding)
        for bad_host in ("evil.com:8123", f"evil.com:{port}", f"localhost.evil.com:{port}", "localhost", ""):
            st, hdrs, _ = raw_http(port, "GET", "/api/health", host_header=bad_host)
            self.assertEqual(st, 403, f"Host {bad_host!r} should be blocked")
            self.assertFalse(any(k.startswith("access-control-") for k in hdrs))

        # Valid localhost:<port> host works
        st, _, _ = raw_http(port, "GET", "/api/health", host_header=f"localhost:{port}")
        self.assertEqual(st, 200)

        # Missing or wrong X-Studio on non-GET
        st, _ = api_json(port, "POST", "/api/recordings", {"kind": "screen", "title": "x", "ext": "mp4"}, x_studio=None)
        self.assertEqual(st, 403)
        st, _ = api_json(port, "POST", "/api/recordings", {"kind": "screen", "title": "x", "ext": "mp4"}, x_studio="0")
        self.assertEqual(st, 403)

        # Hostile Origin on POST and GET
        for bad_origin in ("https://evil.com", "http://evil.com", "null", "https://localhost:" + str(port), "http://localhost:9999"):
            st, hdrs, _ = raw_http(
                port, "POST", "/api/recordings",
                body=b'{"kind":"screen","title":"x","ext":"mp4"}',
                headers={"X-Studio": "1", "Origin": bad_origin, "Content-Type": "application/json"},
            )
            self.assertEqual(st, 403, f"POST Origin {bad_origin!r} should be blocked")
            self.assertFalse(any(k.startswith("access-control-") for k in hdrs))

            st, hdrs, _ = raw_http(port, "GET", "/api/recordings", headers={"Origin": bad_origin})
            self.assertEqual(st, 403, f"GET Origin {bad_origin!r} should be blocked")

        # Valid Origin works
        st, hdrs, _ = raw_http(
            port, "GET", "/api/recordings",
            headers={"Origin": f"http://localhost:{port}"},
            host_header=f"localhost:{port}",
        )
        self.assertEqual(st, 200)
        self.assertFalse(any(k.startswith("access-control-") for k in hdrs))

        # OPTIONS never returns CORS headers
        st, hdrs, _ = raw_http(port, "OPTIONS", "/api/recordings", headers={"X-Studio": "1"})
        self.assertEqual(st, 405)
        self.assertFalse(any(k.startswith("access-control-") for k in hdrs))

        # Path traversal & directory listings & dotfiles
        for bad_path in (
            "/../README.md",
            "/studio/%2e%2e/%2e%2e/README.md",
            "/media/..%2Ffoo/video.mp4",
            "/api/recordings/..%2Ffoo",
            "/studio/..\\..\\README.md",
            "/C:/Windows/win.ini",
            "/studio/.gitignore",
            "/studio/studio.config.json",
            "/studio/ui/",
        ):
            st, _, _ = raw_http(port, "GET", bad_path)
            self.assertIn(st, (400, 403, 404), f"Path {bad_path!r} should be rejected, got {st}")

        # Existing static pages still work with Cache-Control: no-store
        for static_path in ("/studio/", "/studio/index.html", "/studio/prompter.html", "/studio/screen.html"):
            st, hdrs, body = raw_http(port, "GET", static_path)
            self.assertEqual(st, 200, f"{static_path} should load")
            self.assertEqual(hdrs.get("cache-control"), "no-store")
            self.assertIn(b"Studio", body)

        st, _, spec_raw = raw_http(port, "GET", "/scripts/01-raised-beds.json")
        self.assertEqual(st, 200)
        self.assertIn("slides", json.loads(spec_raw.decode("utf-8")))

        # Secret never appears in /api/health or logs
        st, health = api_json(port, "GET", "/api/health")
        self.assertEqual(st, 200)
        self.assertTrue(health["connected"])
        self.assertNotIn(secret, json.dumps(health))

        # Share once so we also verify secret, upload URLs, and share tokens never hit logs
        st, c = api_json(port, "POST", "/api/recordings", {"kind": "screen", "title": "Log Check", "ext": "mp4"})
        rid = c["id"]
        upload_chunks(port, rid, self.fmp4_path.read_bytes())
        api_json(port, "POST", f"/api/recordings/{rid}/finish", {"durationMs": 3000})
        st, shared = api_json(port, "POST", f"/api/recordings/{rid}/share", {"expiresDays": None, "cta": None})
        self.assertEqual(st, 200)
        share_url = shared["url"]
        share_tok = share_url.rsplit("/", 1)[-1]
        wait_until(lambda: api_json(port, "GET", f"/api/recordings/{rid}")[1]["share"]["state"] == "live", timeout=10.0)

        logs = sp.read_logs()
        self.assertNotIn(secret, logs)
        self.assertNotIn("X-Amz-Signature", logs)
        self.assertNotIn("fakesig", logs)
        self.assertNotIn(share_tok, logs)

        meta_text = (self.home_dir / rid / "meta.json").read_text(encoding="utf-8")
        self.assertNotIn(secret, meta_text)
        self.assertNotIn("X-Amz-Signature", meta_text)

    # ------------------------------------------------------------------
    # 4. Sharing: upload failure -> retry with backoff, trim replaces
    #    online copy at same link, off/on, /api/online view sync,
    #    resume on restart, delete (success + online failure)
    # ------------------------------------------------------------------

    def test_share_retry_trim_replace_toggle_online_resume_and_delete(self) -> None:
        secret = "test-secret-share-flow-12345"
        fake_state, site_url = self._spawn_fake_site(secret)

        # Load secret via ~/.config/studio.env style file too!
        env_file = self.tmp_dir / "studio.env"
        env_file.write_text(f'# comment\nSTUDIO_API_SECRET="{secret}"\nSTUDIO_SITE={site_url}\n', encoding="utf-8")

        port = find_free_port()
        sp = self._spawn_server(port=port, secret=None, site_url=None, env_file=env_file)

        st, health = api_json(port, "GET", "/api/health")
        self.assertEqual(st, 200)
        self.assertTrue(health["connected"], "Should load secret from env file")

        # Create & finish recording
        st, created = api_json(port, "POST", "/api/recordings", {
            "kind": "screen",
            "title": "Greenhouse Tour",
            "ext": "mp4",
        })
        rec_id = created["id"]
        upload_chunks(port, rec_id, self.fmp4_path.read_bytes())
        st, rec = api_json(port, "POST", f"/api/recordings/{rec_id}/finish", {"durationMs": 3000})
        self.assertEqual(st, 200)

        # Force 2 storage PUT failures so retry + /upload-url + backoff are proven!
        fake_state.put_failures_remaining = 2

        st, share_res = api_json(port, "POST", f"/api/recordings/{rec_id}/share", {
            "expiresDays": 30,
            "cta": "book",
        })
        self.assertEqual(st, 200)
        share_url = share_res["url"]
        self.assertIn("/v/", share_url)

        # A review tab opened before sharing cannot silently replace a now-public copy.
        st, _ = api_json(port, "POST", f"/api/recordings/{rec_id}/trim", {
            "startMs": 100, "endMs": 1100, "revision": rec["revision"],
        })
        self.assertEqual(st, 409)

        # Wait for retry to succeed and become live
        def is_live():
            _, r = api_json(port, "GET", f"/api/recordings/{rec_id}")
            return r if r.get("share") and r["share"]["state"] == "live" else None

        rec_live = wait_until(is_live, timeout=15.0, interval=0.1)
        self.assertIsNotNone(rec_live)
        self.assertEqual(rec_live["share"]["progress"], 1.0)
        self.assertEqual(rec_live["share"]["cta"], "book")
        self.assertIsNotNone(rec_live["share"]["expiresAt"])
        self.assertGreaterEqual(fake_state.upload_url_calls, 2, "Retries must request fresh upload URLs")
        self.assertEqual(fake_state.complete_calls, 1)

        # PATCH title syncs locally and to site
        st, renamed = api_json(port, "PATCH", f"/api/recordings/{rec_id}", {"title": "Updated Tour Title"})
        self.assertEqual(st, 200)
        self.assertEqual(renamed["title"], "Updated Tour Title")
        self.assertTrue(any(p[1].get("title") == "Updated Tour Title" for p in fake_state.patch_calls))

        # Trim while shared -> replaces online copy at the SAME link!
        prev_complete = fake_state.complete_calls
        st, trimmed = api_json(port, "POST", f"/api/recordings/{rec_id}/trim", {"startMs": 400, "endMs": 1900})
        self.assertEqual(st, 200)
        self.assertEqual(trimmed["share"]["url"], share_url)

        rec_replaced = wait_until(
            lambda: (
                api_json(port, "GET", f"/api/recordings/{rec_id}")[1]
                if fake_state.complete_calls > prev_complete
                and api_json(port, "GET", f"/api/recordings/{rec_id}")[1]["share"]["state"] == "live"
                else None
            ),
            timeout=15.0,
            interval=0.1,
        )
        self.assertIsNotNone(rec_replaced, "Trimmed video must re-upload and complete")
        self.assertEqual(rec_replaced["share"]["url"], share_url)
        vid_row = next(iter(fake_state.videos.values()))
        self.assertEqual(vid_row["sizeBytes"], (self.home_dir / rec_id / "video.mp4").stat().st_size)

        # Share off & on
        st, off_rec = api_json(port, "POST", f"/api/recordings/{rec_id}/share/off", {})
        self.assertEqual(st, 200)
        self.assertEqual(off_rec["share"]["state"], "off")
        self.assertTrue(vid_row["revoked"])

        st, on_rec = api_json(port, "POST", f"/api/recordings/{rec_id}/share/on", {})
        self.assertEqual(st, 200)
        self.assertEqual(on_rec["share"]["state"], "live")
        self.assertFalse(vid_row["revoked"])

        # /api/online returns videos from other computer too + syncs views back into local recording
        vid_row["views"] = 4
        vid_row["lastViewedAt"] = "2026-12-29T12:00:00Z"
        vid_row["maxPercent"] = 75
        fake_state.extra_remote_videos.append({
            "id": "vid-other-mac",
            "url": f"{site_url}/v/othermactoken",
            "title": "Made on Mac",
            "status": "live",
            "revoked": False,
            "views": 2,
            "lastViewedAt": "2026-12-29T11:00:00Z",
            "maxPercent": 100,
            "cta": None,
        })
        st, online = api_json(port, "GET", "/api/online")
        self.assertEqual(st, 200)
        self.assertEqual(len(online["videos"]), 2)
        st, synced_rec = api_json(port, "GET", f"/api/recordings/{rec_id}")
        self.assertEqual(synced_rec["share"]["views"], 4)
        self.assertEqual(synced_rec["share"]["maxPercent"], 75)

        # Delete when online delete fails -> local moved to Deleted/, clear warning returned
        fake_state.fail_delete = True
        st, del_res = api_json(port, "DELETE", f"/api/recordings/{rec_id}")
        self.assertEqual(st, 200)
        self.assertFalse(del_res["onlineDeleted"])
        self.assertIn("warning", del_res)
        self.assertFalse((self.home_dir / rec_id).exists())
        self.assertTrue((self.home_dir / "Deleted" / rec_id).is_dir())
        fake_state.fail_delete = False

        # Resume unfinished upload across server kill & restart
        st, c2 = api_json(port, "POST", "/api/recordings", {"kind": "screen", "title": "Resume Upload", "ext": "mp4"})
        rec2_id = c2["id"]
        upload_chunks(port, rec2_id, self.fmp4_path.read_bytes())
        api_json(port, "POST", f"/api/recordings/{rec2_id}/finish", {"durationMs": 3000})

        block_ev = threading.Event()
        fake_state.put_block_event = block_ev
        st, _ = api_json(port, "POST", f"/api/recordings/{rec2_id}/share", {"expiresDays": 90, "cta": None})
        self.assertEqual(st, 200)
        time.sleep(0.25)

        # Hard kill while upload is in progress
        sp.kill_hard()
        fake_state.put_block_event = None
        block_ev.set()

        # Also plant a 35-day-old deleted folder to verify 30-day purge on startup
        old_del = self.home_dir / "Deleted" / "old-expired-rec"
        old_del.mkdir(parents=True, exist_ok=True)
        old_ts = (datetime.now(timezone.utc) - timedelta(days=35)).strftime("%Y-%m-%dT%H:%M:%SZ")
        (old_del / "meta.json").write_text(json.dumps({"id": "old-expired-rec", "deletedAt": old_ts}), encoding="utf-8")

        # Restart server -> should resume upload for rec2_id AND purge old_del
        sp2 = self._spawn_server(port=port, secret=None, site_url=None, env_file=env_file)
        resumed = wait_until(
            lambda: (
                api_json(port, "GET", f"/api/recordings/{rec2_id}")[1]
                if api_json(port, "GET", f"/api/recordings/{rec2_id}")[1]["share"]["state"] == "live"
                else None
            ),
            timeout=15.0,
            interval=0.1,
        )
        self.assertIsNotNone(resumed, "Unfinished upload must resume on restart")
        self.assertFalse(old_del.exists(), "Deleted folders older than 30 days must be purged")

        # Clean online delete succeeds
        st, del2 = api_json(port, "DELETE", f"/api/recordings/{rec2_id}")
        self.assertEqual(st, 200)
        self.assertTrue(del2["onlineDeleted"])
        self.assertNotIn("warning", del2)

        # Exhaust all 5 retries -> share.state == "failed", then manual retry succeeds at SAME link
        st, c3 = api_json(port, "POST", "/api/recordings", {"kind": "screen", "title": "Manual Retry", "ext": "mp4"})
        rec3_id = c3["id"]
        upload_chunks(port, rec3_id, self.fmp4_path.read_bytes())
        api_json(port, "POST", f"/api/recordings/{rec3_id}/finish", {"durationMs": 3000})

        fake_state.put_failures_remaining = 10
        st, s3 = api_json(port, "POST", f"/api/recordings/{rec3_id}/share", {"expiresDays": None, "cta": None})
        self.assertEqual(st, 200)
        failed_url = s3["url"]

        failed_rec = wait_until(
            lambda: (
                api_json(port, "GET", f"/api/recordings/{rec3_id}")[1]
                if api_json(port, "GET", f"/api/recordings/{rec3_id}")[1]["share"]["state"] == "failed"
                else None
            ),
            timeout=15.0,
            interval=0.1,
        )
        self.assertIsNotNone(failed_rec, "Exhausted upload retries must transition to failed")
        self.assertTrue(failed_rec["share"]["error"])

        # Storage recovers; calling /share again retries on the same link and goes live
        fake_state.put_failures_remaining = 0
        st, s3_retry = api_json(port, "POST", f"/api/recordings/{rec3_id}/share", {"expiresDays": None, "cta": None})
        self.assertEqual(st, 200)
        self.assertEqual(s3_retry["url"], failed_url)
        retried_rec = wait_until(
            lambda: (
                api_json(port, "GET", f"/api/recordings/{rec3_id}")[1]
                if api_json(port, "GET", f"/api/recordings/{rec3_id}")[1]["share"]["state"] == "live"
                else None
            ),
            timeout=15.0,
            interval=0.1,
        )
        self.assertIsNotNone(retried_rec)
        sp2.stop()

    # ------------------------------------------------------------------
    # 5. Scripts API (read-only shared scripts + own scripts)
    # ------------------------------------------------------------------

    def test_scripts_api(self) -> None:
        sp = self._spawn_server()
        port = sp.port

        st, scripts = api_json(port, "GET", "/api/scripts")
        self.assertEqual(st, 200)
        self.assertIsInstance(scripts, list)
        yt_scripts = [s for s in scripts if s["source"] == "youtube"]
        self.assertGreater(len(yt_scripts), 0)
        first_yt = next(s for s in yt_scripts if s["id"] == "01-raised-beds")
        self.assertEqual(first_yt["words"], 13)
        self.assertEqual(first_yt["note"], "Film first")

        # GET shared script sections
        st, sc = api_json(port, "GET", "/api/scripts/01-raised-beds")
        self.assertEqual(st, 200)
        self.assertEqual(sc["source"], "youtube")
        self.assertEqual(len(sc["sections"]), 2)
        self.assertIn("heading", sc["sections"][0])
        self.assertIn("text", sc["sections"][0])

        # Shared scripts are strictly read-only
        st, _ = api_json(port, "PUT", "/api/scripts/01-raised-beds", {"title": "Hacked", "text": "Nope"})
        self.assertEqual(st, 403)
        st, _ = api_json(port, "DELETE", "/api/scripts/01-raised-beds")
        self.assertEqual(st, 403)

        # Create, read, update, delete an own script
        st, created = api_json(port, "POST", "/api/scripts", {
            "title": "Welcome Note",
            "text": "# Intro\nHi there, welcome to the garden club.\n\n# Next Steps\nHere is what we will review.",
        })
        self.assertEqual(st, 201)
        sid = created["id"]
        self.assertEqual(created["source"], "mine")
        self.assertEqual(len(created["sections"]), 2)
        self.assertEqual(created["sections"][0]["heading"], "Intro")

        st, updated = api_json(port, "PUT", f"/api/scripts/{sid}", {
            "title": "Welcome Note v2",
            "text": "Updated body text here.",
        })
        self.assertEqual(st, 200)
        self.assertEqual(updated["title"], "Welcome Note v2")
        self.assertEqual(updated["text"], "Updated body text here.")

        st, deleted = api_json(port, "DELETE", f"/api/scripts/{sid}")
        self.assertEqual(st, 200)
        self.assertTrue(deleted["ok"])
        self.assertFalse((self.home_dir / "scripts" / f"{sid}.json").exists())
        deleted_files = list((self.home_dir / "Deleted").glob(f"script-{sid}-*.json"))
        self.assertEqual(len(deleted_files), 1)

    # ------------------------------------------------------------------
    # 6. Launcher (launch.pyw), foreign port detection, icon, PS1 syntax
    # ------------------------------------------------------------------

    @unittest.skipUnless(os.name == "nt", "the Windows launcher")
    def test_launcher_foreign_port_and_startup_plus_icon_and_ps1(self) -> None:
        spec = importlib.util.spec_from_file_location("studio_launch", str(STUDIO_DIR / "launch.pyw"))
        assert spec and spec.loader
        launch_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(launch_mod)

        # 1. Foreign program on port is reported and NEVER killed
        class ForeignHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", "5")
                self.end_headers()
                self.wfile.write(b"hello")

        foreign_srv = ThreadingHTTPServer(("127.0.0.1", 0), ForeignHandler)
        foreign_port = foreign_srv.server_address[1]
        t = threading.Thread(target=foreign_srv.serve_forever, daemon=True)
        t.start()
        try:
            old_env = os.environ.copy()
            os.environ["STUDIO_NO_GUI"] = "1"
            os.environ["STUDIO_NO_BROWSER"] = "1"
            try:
                rc = launch_mod.launch(port=foreign_port)
            finally:
                os.environ.clear()
                os.environ.update(old_env)
            self.assertEqual(rc, 2, "Foreign program on port must return exit code 2")
            # Prove the foreign server is still alive!
            st, _, body = raw_http(foreign_port, "GET", "/anything")
            self.assertEqual(st, 200)
            self.assertEqual(body, b"hello")
        finally:
            foreign_srv.shutdown()
            foreign_srv.server_close()

        # 1b. Launcher starts server.py hidden on a free port and exits 0 once healthy
        free_port = find_free_port()
        spawned: List[subprocess.Popen] = []
        orig_start = launch_mod.start_server_hidden

        def tracked_start(p: int):
            proc = orig_start(p)
            spawned.append(proc)
            return proc

        old_env = os.environ.copy()
        os.environ["STUDIO_PORT"] = str(free_port)
        os.environ["STUDIO_HOME"] = str(self.home_dir)
        os.environ["STUDIO_ENV"] = str(self.home_dir / "_no_env.env")
        os.environ["STUDIO_NO_GUI"] = "1"
        os.environ["STUDIO_NO_BROWSER"] = "1"
        launch_mod.start_server_hidden = tracked_start
        try:
            rc = launch_mod.launch(port=free_port)
            self.assertEqual(rc, 0, "Launcher should start server cleanly on a free port")
            self.assertEqual(len(spawned), 1)
            st, h = api_json(free_port, "GET", "/api/health")
            self.assertEqual(st, 200)
            self.assertTrue(h["ok"])
            # Second launch while already healthy should NOT spawn a second server
            rc2 = launch_mod.launch(port=free_port)
            self.assertEqual(rc2, 0)
            self.assertEqual(len(spawned), 1)
        finally:
            launch_mod.start_server_hidden = orig_start
            os.environ.clear()
            os.environ.update(old_env)
            for p in spawned:
                if p.poll() is None:
                    p.terminate()
                    try:
                        p.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        p.kill()
                        p.wait(timeout=5)

        # 2. Verify icon structure (valid ICO with 6 PNG sizes: 16..256)
        ico = (STUDIO_DIR / "studio.ico").read_bytes()
        reserved, img_type, count = struct.unpack("<HHH", ico[:6])
        self.assertEqual((reserved, img_type, count), (0, 1, 6))
        widths = []
        for i in range(count):
            w, h, _, _, _, bpp, size, offset = struct.unpack("<BBBBHHII", ico[6 + i * 16:6 + (i + 1) * 16])
            widths.append(256 if w == 0 else w)
            self.assertEqual(bpp, 32)
            self.assertTrue(ico[offset:offset + 8] == b"\x89PNG\r\n\x1a\n")
        self.assertEqual(widths, [16, 32, 48, 64, 128, 256])

        # 3. Verify install-windows.ps1 syntax & -WhatIfOnly (never touches real Desktop/Start Menu)
        if sys.platform == "win32":
            ps1 = STUDIO_DIR / "install-windows.ps1"
            res = subprocess.run(
                [
                    "powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-File", str(ps1),
                    "-DesktopDir", str(self.tmp_dir / "fake_desktop"),
                    "-StartMenuDir", str(self.tmp_dir / "fake_start"),
                    "-WhatIfOnly",
                ],
                capture_output=True,
                text=True,
                timeout=20,
                **studio_server.subprocess_kwargs(),
            )
            self.assertEqual(res.returncode, 0, f"PS1 WhatIfOnly failed: {res.stderr}\n{res.stdout}")
            self.assertIn("Studio.lnk", res.stdout)
            self.assertFalse((self.tmp_dir / "fake_desktop").exists())

    # ------------------------------------------------------------------
    # 7. Settings file, neutral defaults, markers, keep, link settings
    # ------------------------------------------------------------------

    def _ready_recording(self, port: int, **body: Any) -> str:
        st, c = api_json(port, "POST", "/api/recordings", {"kind": "take", "title": "Tomatoes: part 1", "ext": "mp4", **body})
        self.assertEqual(st, 201)
        upload_chunks(port, c["id"], self.fmp4_path.read_bytes())
        return c["id"]

    def test_settings_reach_the_pages_without_private_values(self) -> None:
        port = self._spawn_server(secret="do-not-show-this-secret").port
        st, hdrs, js = raw_http(port, "GET", "/api/config.js")
        self.assertEqual(st, 200)
        self.assertTrue(hdrs["content-type"].startswith("application/javascript"))
        self.assertIn(b"Garden \\u003cStudio>", js)
        for private in (b"do-not-show", b"private-place", b"share.example", b"www", str(self.tmp_dir.name).encode()):
            self.assertNotIn(private, js)
        st, _, css = raw_http(port, "GET", "/api/theme.css")
        self.assertIn(b"--accent:#ABCDEF", css)
        self.assertNotIn(b"display", css)  # a colour that isn't a colour is ignored
        st, hdrs, _ = raw_http(port, "GET", "/")
        self.assertEqual((st, hdrs["location"]), (302, "/studio/"))

    def test_neutral_defaults_work_without_any_settings_file(self) -> None:
        port = self._spawn_server(neutral=True).port
        st, health = api_json(port, "GET", "/api/health")
        self.assertEqual(health["app"], "studio")
        self.assertFalse(health["connected"])
        self.assertIn(b'"appName": "Studio"', raw_http(port, "GET", "/api/config.js")[2])
        self.assertEqual(api_json(port, "GET", "/api/scripts"), (200, []))
        self.assertEqual(raw_http(port, "GET", "/studio/")[0], 200)
        self.assertEqual(raw_http(port, "GET", "/README.md")[0], 404)  # nothing outside the Studio folder

        rid = self._ready_recording(port)
        self.assertEqual(api_json(port, "POST", f"/api/recordings/{rid}/finish", {})[0], 200)
        st, kept = api_json(port, "POST", f"/api/recordings/{rid}/keep", {})
        self.assertEqual(st, 200)
        self.assertRegex(kept["filename"], r"^Tomatoes part 1 \d{8}T\d{6}\.mp4$")
        self.assertEqual(Path(kept["path"]).parent, self.home_dir / "Kept takes")
        self.assertTrue(Path(kept["path"]).is_file())
        st, err = api_json(port, "POST", f"/api/recordings/{rid}/share", {})
        self.assertEqual(st, 503)

    def test_secret_without_a_server_address_is_not_connected(self) -> None:
        port = self._spawn_server(neutral=True, secret="only-a-secret").port
        self.assertFalse(api_json(port, "GET", "/api/health")[1]["connected"])

    def test_redo_markers_follow_a_trim_and_kept_is_remembered(self) -> None:
        port = self._spawn_server().port
        rid = self._ready_recording(port, script="01-raised-beds")
        st, rec = api_json(port, "POST", f"/api/recordings/{rid}/finish", {"markers": [2500, 700, "x", -4, True, 1500.6]})
        self.assertEqual(st, 200)
        self.assertEqual(rec["markers"], [700, 1500, 2500])
        self.assertIsNone(rec["kept"])
        api_json(port, "POST", f"/api/recordings/{rid}/keep", {})
        self.assertRegex(api_json(port, "GET", f"/api/recordings/{rid}")[1]["kept"]["filename"], r"^take-01-raised-beds-")
        st, rec = api_json(port, "POST", f"/api/recordings/{rid}/trim", {"startMs": 1000, "endMs": 2000})
        self.assertEqual((st, rec["markers"], rec["kept"]), (200, [500], None))
        st, rec = api_json(port, "POST", f"/api/recordings/{rid}/untrim", {})
        self.assertEqual((st, rec["markers"]), (200, [700, 1500, 2500]))

    def test_delete_with_a_body_leaves_the_connection_usable(self) -> None:
        port = self._spawn_server().port
        rid = self._ready_recording(port)
        sid = api_json(port, "POST", "/api/scripts", {"title": "Compost", "text": "Turn it weekly."})[1]["id"]
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        self.addCleanup(conn.close)
        for path in (f"/api/recordings/{rid}", f"/api/scripts/{sid}"):
            conn.request("DELETE", path, body=b"{}", headers={"X-Studio": "1"})
            res = conn.getresponse()
            res.read()
            self.assertEqual(res.status, 200)
            conn.request("POST", "/api/recordings", body=b'{"kind":"take","ext":"mp4"}', headers={"X-Studio": "1"})
            res = conn.getresponse()
            res.read()
            self.assertEqual(res.status, 201)

    def test_sharing_requires_transport_security_and_keeps_remote_errors_private(self) -> None:
        client = studio_server.SiteClient("https://share.example", "private-value")
        with self.assertRaises(studio_server.SiteError):
            client._conn_for("http://share.example/upload")
        with patch.object(client, "_conn_for") as conn:
            response = conn.return_value = (unittest.mock.Mock(), "/")
            reply = response[0].getresponse.return_value
            reply.read.return_value = b'{"error":"private-value"}'
            for status in (302, 401):
                reply.status = status
                with self.assertRaises(studio_server.SiteError) as err:
                    client.api_request("POST", "/")
                self.assertNotIn("private-value", str(err.exception))

    def test_short_recording_is_flagged_and_keeps_the_source(self) -> None:
        port = self._spawn_server().port
        rid = self._ready_recording(port)
        status, rec = api_json(port, "POST", f"/api/recordings/{rid}/finish", {"durationMs": 20000})
        self.assertEqual(status, 200)
        self.assertTrue(rec["recovered"])
        self.assertTrue((self.home_dir / rid / "raw.mp4").is_file())

    def test_changed_video_never_reaches_sharing_service(self) -> None:
        state, url = self._spawn_fake_site("test-secret")
        port = self._spawn_server(secret="test-secret", site_url=url).port
        rid = self._ready_recording(port)
        path = f"/api/recordings/{rid}"
        self.assertEqual(api_json(port, "POST", path + "/finish", {})[0], 200)
        file = self.home_dir / rid / "video.mp4"
        with file.open("r+b") as handle:
            handle.write(b"same size, other video")
        self.assertEqual(api_json(port, "POST", path + "/share", {})[0], 409)
        self.assertEqual(state.videos, {})

    def test_interrupted_edit_resumes_without_a_stale_poster(self) -> None:
        mgr = studio_server.StudioManager(self.home_dir, None, None, None)
        rid = mgr.create_recording({"kind": "screen", "ext": "mp4"})["id"]
        folder = self.home_dir / rid
        (folder / "video.mp4").write_bytes(b"old")
        (folder / "poster.jpg").write_bytes(b"private old frame")
        (folder / ".edit.mp4").write_bytes(b"new")
        meta = mgr._load_meta(rid)
        meta.update(state="ready", sizeBytes=3, durationMs=500)
        studio_server.atomic_write_json(folder / ".edit.json", meta)
        replace = studio_server.safe_replace

        def interrupt(src, dst):
            if dst.name == "meta.json":
                raise OSError("Interrupted before metadata commit")
            replace(src, dst)

        with patch.object(studio_server, "safe_replace", side_effect=interrupt):
            with self.assertRaises(OSError):
                mgr._apply_edit(folder)
        with self.assertRaises(studio_server.StudioError):
            mgr.get_recording(rid)
        mgr.startup_tasks()
        self.assertEqual(mgr.get_recording(rid)["durationMs"], 500)
        self.assertEqual((folder / "video.mp4").read_bytes(), b"new")
        self.assertFalse((folder / "poster.jpg").exists())

    def test_occupied_port_does_not_start_recovery(self) -> None:
        with socket.socket() as sock, patch.object(studio_server.StudioManager, "startup_tasks") as recover:
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            with patch.object(studio_server, "load_sharing", return_value=(None, "")):
                with self.assertRaises(OSError):
                    studio_server.create_server(port=sock.getsockname()[1], home_dir=self.home_dir)
            recover.assert_not_called()

    def test_chunk_metadata_failure_does_not_duplicate_bytes(self) -> None:
        mgr = studio_server.StudioManager(self.home_dir, None, None, None)
        rid = mgr.create_recording({"kind": "screen", "ext": "mp4"})["id"]
        mgr.append_chunk(rid, 0, io.BytesIO(b"one"), 3)
        raw = self.home_dir / rid / "raw.mp4"
        with patch.object(mgr, "_save_meta", side_effect=OSError(28, "Disk full")):
            with self.assertRaises(OSError):
                mgr.append_chunk(rid, 1, io.BytesIO(b"two"), 3)
        self.assertEqual(raw.read_bytes(), b"one")
        mgr.append_chunk(rid, 1, io.BytesIO(b"two"), 3)
        self.assertEqual(raw.read_bytes(), b"onetwo")
        raw.write_bytes(b"one")
        with self.assertRaises(studio_server.StudioError) as err:
            mgr.append_chunk(rid, 2, io.BytesIO(b"three"), 5)
        self.assertEqual(err.exception.status, 409)

    def test_a_refused_chunk_still_gets_its_answer(self) -> None:
        port = self._spawn_server().port
        rid = self._ready_recording(port)
        api_json(port, "POST", f"/api/recordings/{rid}/finish", {})
        big = b"x" * (6 * 1024 * 1024)  # more than the network buffers hold
        for target, want in ((rid, 409), ("20200101-000000-gone", 404)):
            st, _, _ = raw_http(port, "POST", f"/api/recordings/{target}/chunk?seq=5", body=big, headers={"X-Studio": "1"})
            self.assertEqual(st, want)

    def test_link_settings_never_switch_a_link_back_on(self) -> None:
        state, url = self._spawn_fake_site("link-settings-secret")
        port = self._spawn_server(secret="link-settings-secret", site_url=url).port
        rid = self._ready_recording(port)
        api_json(port, "POST", f"/api/recordings/{rid}/finish", {})
        path = f"/api/recordings/{rid}"
        self.assertEqual(api_json(port, "POST", f"{path}/share/settings", {"cta": "book"})[0], 400)  # no link yet
        api_json(port, "POST", f"{path}/share", {"expiresDays": 30, "cta": None})
        wait_until(lambda: api_json(port, "GET", path)[1]["share"]["state"] == "live")
        self.assertTrue(api_json(port, "POST", f"{path}/share/off")[1]["share"]["off"])
        before = api_json(port, "GET", path)[1]["share"]["expiresAt"]
        st, rec = api_json(port, "POST", f"{path}/share/settings", {"cta": "book"})
        self.assertEqual((st, rec["share"]["state"], rec["share"]["cta"]), (200, "off", "book"))
        self.assertEqual((rec["share"]["expiresAt"], rec["share"]["expiresDays"]), (before, 30))
        self.assertEqual(state.patch_calls[-1][1], {"cta": "book"})
        st, rec = api_json(port, "POST", f"{path}/share/settings", {"expiresDays": None})
        self.assertIsNone(rec["share"]["expiresAt"])
        self.assertEqual(api_json(port, "POST", f"{path}/share/settings", {"expiresDays": 7})[0], 400)
        self.assertEqual(api_json(port, "POST", f"{path}/share/settings", {})[0], 400)

    def test_stdlib_only_and_py39_compat(self) -> None:
        import ast

        stdlib = set(getattr(sys, "stdlib_module_names", ())) | {"studio_config"}
        if not hasattr(sys, "stdlib_module_names"):  # Python 3.9
            stdlib.update(sys.builtin_module_names)
            stdlib.update(p.stem for p in Path(os.__file__).parent.iterdir())
        for fname in ("server.py", "launch.pyw", "studio_config.py"):
            src = (STUDIO_DIR / fname).read_text(encoding="utf-8")
            self.assertIn("from __future__ import annotations", src, f"{fname} must use future annotations for 3.9")
            self.assertNotIn("datetime.UTC", src, f"{fname} must use timezone.utc for Python 3.9")
            tree = ast.parse(src, filename=fname)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".")[0]
                        self.assertIn(top, stdlib, f"{fname} imports non-stdlib module {top}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    top = node.module.split(".")[0]
                    self.assertIn(top, stdlib, f"{fname} imports non-stdlib module {top}")
                self.assertNotEqual(type(node).__name__, "Match", f"{fname} uses Python 3.10+ match statement")


if __name__ == "__main__":
    unittest.main(verbosity=2)
