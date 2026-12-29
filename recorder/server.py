#!/usr/bin/env python3
"""Studio local server.

Serves the Studio pages (no directory listings, no-store on html/js/css) plus
the JSON API for recording, finishing, trimming, scripting, and sharing videos.
Names, colours, folders and the sharing server come from ``studio_config``.

Standard library only. Python 3.9+ compatible (Mac and Windows).
"""
from __future__ import annotations

import argparse
import errno
from datetime import datetime, timedelta, timezone
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import studio_config  # noqa: E402
from studio_config import CONFIG, env as studio_env  # noqa: E402

VERSION = "1.1.0"
APP_ID = CONFIG["appId"]
APP_NAME = CONFIG["appName"]
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8123
MAX_SHARE_BYTES = 5 * 1024 * 1024 * 1024  # 5 GB
MAX_JSON_BODY = 4 * 1024 * 1024  # 4 MB
MAX_CHUNK_BYTES = 512 * 1024 * 1024  # 512 MB per single chunk request
DELETED_RETENTION_DAYS = 30

STUDIO_DIR = Path(__file__).resolve().parent
PRIVATE_FILES = {studio_config.CONFIG_NAME}  # never served to a page

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$")
NO_STORE_EXTS = {".html", ".htm", ".js", ".mjs", ".css"}
EXTRA_MIME_TYPES = {
    ".mjs": "application/javascript",
    ".js": "application/javascript",
    ".wasm": "application/wasm",
    ".tflite": "application/octet-stream",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".json": "application/json",
    ".css": "text/css",
    ".html": "text/html",
    ".wav": "audio/wav",
    ".ttf": "font/ttf",
    ".woff2": "font/woff2",
}

for _ext, _mime in EXTRA_MIME_TYPES.items():
    mimetypes.add_type(_mime, _ext)


# ---------------------------------------------------------------------------
# Logging (never log secrets, upload URLs, or share tokens)
# ---------------------------------------------------------------------------

class RedactingFormatter(logging.Formatter):
    _PATTERNS = [
        (re.compile(r"(Bearer\s+)[^\s\"']+", re.I), r"\1[REDACTED]"),
        (re.compile(r"(https?://[^\s\"']+/v/)[A-Za-z0-9_-]+", re.I), r"\1[REDACTED]"),
        (re.compile(r"(X-Amz-Signature=)[^&\s\"']+", re.I), r"\1[REDACTED]"),
        (re.compile(r"(X-Amz-Credential=)[^&\s\"']+", re.I), r"\1[REDACTED]"),
        (re.compile(r"(Signature=)[^&\s\"']+", re.I), r"\1[REDACTED]"),
        (re.compile(r"(uploadUrl|posterUploadUrl)[\"'=:\s]+[^\s,}\"']+", re.I), r"\1=[REDACTED]"),
    ]

    def __init__(self, fmt: str, secret_getter=None) -> None:
        super().__init__(fmt)
        self._secret_getter = secret_getter

    def format(self, record: logging.LogRecord) -> str:
        msg = super().format(record)
        secret = self._secret_getter() if self._secret_getter else None
        if secret and len(secret) >= 4:
            msg = msg.replace(secret, "[REDACTED]")
        for pat, repl in self._PATTERNS:
            msg = pat.sub(repl, msg)
        return msg


logger = logging.getLogger("studio")


def setup_logging(secret_getter=None) -> None:
    logger.setLevel(logging.INFO)
    logger.handlers.clear()
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(
        RedactingFormatter("%(asctime)s [%(levelname)s] %(message)s", secret_getter=secret_getter)
    )
    logger.addHandler(handler)
    logger.propagate = False


# ---------------------------------------------------------------------------
# Utilities
# ---------------------------------------------------------------------------

def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    try:
        s = ts.replace("Z", "+00:00")
        return datetime.fromisoformat(s)
    except ValueError:
        return None


def safe_replace(src: Path, dst: Path) -> None:
    """Atomic replace with brief retry for Windows file-indexer contention."""
    last_err: Optional[OSError] = None
    for attempt in range(8):
        try:
            os.replace(str(src), str(dst))
            return
        except PermissionError as err:
            last_err = err
            time.sleep(0.025 * (attempt + 1))
    if last_err:
        raise last_err


def atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(4)}"
    payload = json.dumps(data, indent=2, ensure_ascii=False).encode("utf-8")
    try:
        with open(tmp, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        safe_replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def file_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def atomic_copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.parent / f".{dst.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}"
    try:
        with open(src, "rb") as rf, open(tmp, "wb") as wf:
            shutil.copyfileobj(rf, wf, length=256 * 1024)
            wf.flush()
            os.fsync(wf.fileno())
        safe_replace(tmp, dst)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def subprocess_kwargs() -> Dict[str, Any]:
    kw: Dict[str, Any] = {}
    if sys.platform == "win32":
        kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return kw


def load_env_file(path: Path) -> Dict[str, str]:
    vals: Dict[str, str] = {}
    if not path.is_file():
        return vals
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return vals
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            vals[key] = val
    return vals


def load_sharing() -> Tuple[Optional[str], str]:
    """The sharing secret and server address. Either one missing means sharing is off."""
    env_path = Path(studio_env("ENV") or CONFIG["secretFile"]).expanduser()
    file_vals = load_env_file(env_path)

    secret = os.environ.get("STUDIO_API_SECRET")
    if secret is None:
        secret = file_vals.get("STUDIO_API_SECRET")
    secret = secret.strip() if secret else None

    site = os.environ.get("STUDIO_SITE")
    if site is None:
        site = file_vals.get("STUDIO_SITE")
    site = (site.strip() if site else CONFIG["shareServer"] or "").rstrip("/")
    return secret, site


def find_media_tools() -> Tuple[Optional[str], Optional[str]]:
    """Find ffmpeg and ffprobe: PATH -> WinGet Links -> /opt/homebrew/bin -> /usr/local/bin."""
    exe = ".exe" if sys.platform == "win32" else ""

    def search_dirs() -> List[Path]:
        dirs: List[Path] = []
        if sys.platform == "win32":
            local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
            dirs.append(Path(local_app) / "Microsoft" / "WinGet" / "Links")
        dirs.append(Path("/opt/homebrew/bin"))
        dirs.append(Path("/usr/local/bin"))
        return dirs

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        for d in search_dirs():
            cand = d / f"ffmpeg{exe}"
            if cand.is_file():
                ffmpeg = str(cand)
                break

    ffprobe: Optional[str] = None
    if ffmpeg:
        sibling = Path(ffmpeg).parent / f"ffprobe{exe}"
        if sibling.is_file():
            ffprobe = str(sibling)
    if not ffprobe:
        ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        for d in search_dirs():
            cand = d / f"ffprobe{exe}"
            if cand.is_file():
                ffprobe = str(cand)
                break
    return ffmpeg, ffprobe


def is_valid_id(value: str) -> bool:
    return bool(value and ID_RE.match(value))


def slugify(text: str, max_len: int = 40) -> str:
    s = re.sub(r"[^A-Za-z0-9]+", "-", text.strip().lower()).strip("-")
    return s[:max_len] or "untitled"


def mp4_moov_before_mdat(path: Path) -> bool:
    """Inspect top-level ISO BMFF boxes and verify moov appears before mdat."""
    moov_pos: Optional[int] = None
    mdat_pos: Optional[int] = None
    try:
        size = path.stat().st_size
        with open(path, "rb") as fh:
            pos = 0
            while pos + 8 <= size:
                fh.seek(pos)
                hdr = fh.read(8)
                if len(hdr) < 8:
                    break
                box_size, box_type = struct.unpack(">I4s", hdr)
                if box_size == 1:
                    ext = fh.read(8)
                    if len(ext) < 8:
                        break
                    box_size = struct.unpack(">Q", ext)[0]
                elif box_size == 0:
                    box_size = size - pos
                if box_size < 8:
                    break
                if box_type == b"moov" and moov_pos is None:
                    moov_pos = pos
                elif box_type == b"mdat" and mdat_pos is None:
                    mdat_pos = pos
                if moov_pos is not None and mdat_pos is not None:
                    break
                pos += box_size
    except OSError:
        return False
    return moov_pos is not None and (mdat_pos is None or moov_pos < mdat_pos)


def clean_say(say: str) -> str:
    text = re.sub(r"^SAY:\s*", "", say or "")
    out: List[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("(") and re.search(r"\)\s*:?$", line):
            continue
        out.append(re.sub(r"^[-•]\s*", "", line))
    return "\n".join(out)


def parse_script_sections(text: str) -> List[Dict[str, str]]:
    """Split plain or markdown script text into [{heading, text}] sections."""
    lines = (text or "").splitlines()
    sections: List[Dict[str, str]] = []
    cur_heading = ""
    cur_lines: List[str] = []
    for line in lines:
        m = re.match(r"^\s*#{1,3}\s+(.+?)\s*$", line)
        if m:
            if cur_heading or any(x.strip() for x in cur_lines):
                sections.append({"heading": cur_heading, "text": "\n".join(cur_lines).strip()})
            cur_heading = m.group(1).strip()
            cur_lines = []
        else:
            cur_lines.append(line)
    if cur_heading or any(x.strip() for x in cur_lines) or not sections:
        sections.append({"heading": cur_heading, "text": "\n".join(cur_lines).strip()})
    return sections


def count_words_in_sections(sections: List[Dict[str, str]]) -> int:
    total = 0
    for sec in sections:
        total += len((sec.get("text") or "").split())
    return total


# ---------------------------------------------------------------------------
# FFmpeg / FFprobe wrapper
# ---------------------------------------------------------------------------

class MediaError(Exception):
    pass


class MediaProcessor:
    def __init__(self, ffmpeg: Optional[str], ffprobe: Optional[str]) -> None:
        self.ffmpeg = ffmpeg
        self.ffprobe = ffprobe
        self._nvenc_lock = threading.Lock()
        self._nvenc_ok: Optional[bool] = None

    @property
    def available(self) -> bool:
        return bool(self.ffmpeg and self.ffprobe)

    def probe(self, path: Path) -> Dict[str, Any]:
        if not self.ffprobe:
            raise MediaError("Video tools (ffprobe) are not installed on this computer.")
        cmd = [
            self.ffprobe,
            "-v", "error",
            "-show_format",
            "-show_streams",
            "-of", "json",
            str(path),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=60, **subprocess_kwargs())
        if res.returncode != 0:
            raise MediaError("Could not read the video file.")
        try:
            data = json.loads(res.stdout)
        except ValueError as err:
            raise MediaError("Could not read video details.") from err
        streams = data.get("streams") or []
        fmt = data.get("format") or {}
        vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
        astream = next((s for s in streams if s.get("codec_type") == "audio"), None)

        duration: Optional[float] = None
        for cand in (
            fmt.get("duration"),
            vstream.get("duration") if vstream else None,
            astream.get("duration") if astream else None,
        ):
            if cand is not None:
                try:
                    val = float(cand)
                    if val > 0:
                        duration = val
                        break
                except (TypeError, ValueError):
                    pass

        return {
            "duration": duration,
            "size": int(fmt.get("size") or path.stat().st_size),
            "video_codec": vstream.get("codec_name") if vstream else None,
            "pix_fmt": vstream.get("pix_fmt") if vstream else None,
            "width": int(vstream["width"]) if vstream and vstream.get("width") else None,
            "height": int(vstream["height"]) if vstream and vstream.get("height") else None,
            "audio_codec": astream.get("codec_name") if astream else None,
            "videoDuration": vstream.get("duration") if vstream else None,
            "audioDuration": astream.get("duration") if astream else None,
            "has_video": vstream is not None,
            "has_audio": astream is not None,
        }

    def supports_nvenc(self) -> bool:
        with self._nvenc_lock:
            if self._nvenc_ok is not None:
                return self._nvenc_ok
            if not self.ffmpeg:
                self._nvenc_ok = False
                return False
            cmd = [
                self.ffmpeg,
                "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=black:s=256x256:d=0.1:r=30",
                "-c:v", "h264_nvenc", "-preset", "p4", "-cq", "20",
                "-pix_fmt", "yuv420p", "-profile:v", "high",
                "-f", "null", "-",
            ]
            try:
                res = subprocess.run(cmd, capture_output=True, timeout=15, **subprocess_kwargs())
                self._nvenc_ok = res.returncode == 0
            except Exception:
                self._nvenc_ok = False
            logger.info("h264_nvenc available: %s", self._nvenc_ok)
            return self._nvenc_ok

    def _run_ffmpeg(self, args: List[str], timeout: int = 1800) -> subprocess.CompletedProcess:
        if not self.ffmpeg:
            raise MediaError("Video tools (ffmpeg) are not installed on this computer.")
        cmd = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y"] + args
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, **subprocess_kwargs())

    def _encode_video_args(self, use_nvenc: bool) -> List[str]:
        if use_nvenc:
            return [
                "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-c:v", "h264_nvenc",
                "-preset", "p4",
                "-cq", "20",
                "-pix_fmt", "yuv420p",
                "-profile:v", "high",
            ]
        return [
            "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "20",
            "-pix_fmt", "yuv420p",
            "-profile:v", "high",
            "-level", "4.1",
        ]

    def verify_playable_mp4(
        self,
        path: Path,
        expected_duration_s: Optional[float] = None,
        strict_duration: bool = True,
        min_tolerance_s: float = 1.5,
        tolerance_ratio: float = 0.15,
    ) -> Dict[str, Any]:
        if not path.is_file() or path.stat().st_size == 0:
            raise MediaError("The finished video file is empty.")
        info = self.probe(path)
        if not info["has_video"]:
            raise MediaError("The finished video has no video track.")
        if info["video_codec"] != "h264":
            raise MediaError("The finished video is not H.264.")
        if info["pix_fmt"] != "yuv420p":
            raise MediaError("The finished video is not iPhone-compatible (yuv420p).")
        if info["has_audio"] and info["audio_codec"] != "aac":
            raise MediaError("The finished video audio is not AAC.")
        out_dur = info["duration"]
        if not out_dur or out_dur <= 0:
            raise MediaError("The finished video has no valid duration.")
        if not mp4_moov_before_mdat(path):
            raise MediaError("The finished video is missing faststart indexing.")
        if strict_duration and expected_duration_s and expected_duration_s > 0:
            tol = max(min_tolerance_s, expected_duration_s * tolerance_ratio)
            if abs(out_dur - expected_duration_s) > tol:
                raise MediaError(
                    f"Finished video length ({out_dur:.1f}s) did not match expected length ({expected_duration_s:.1f}s)."
                )
        return info

    def finish_raw(
        self,
        raw_path: Path,
        out_path: Path,
        client_duration_ms: Optional[int] = None,
        is_recovery: bool = False,
    ) -> Dict[str, Any]:
        if not self.available:
            raise MediaError("Video tools (ffmpeg) are not installed on this computer.")
        if not raw_path.is_file() or raw_path.stat().st_size == 0:
            raise MediaError("No video data was saved for this recording.")

        raw_info: Optional[Dict[str, Any]] = None
        try:
            raw_info = self.probe(raw_path)
        except MediaError:
            raw_info = None

        raw_dur = raw_info["duration"] if raw_info else None
        expected_s: Optional[float] = None
        if raw_dur and raw_dur > 0:
            expected_s = raw_dur
        elif not is_recovery and client_duration_ms and client_duration_ms > 0:
            expected_s = client_duration_ms / 1000.0

        can_copy = (
            raw_info is not None
            and raw_info["has_video"]
            and raw_info["video_codec"] == "h264"
            and raw_info["pix_fmt"] == "yuv420p"
            and (not raw_info["has_audio"] or raw_info["audio_codec"] == "aac")
        )

        tmp_out = out_path.parent / f".video.tmp.{secrets.token_hex(4)}.mp4"
        try:
            # 1. Fast path: stream copy + faststart when already H.264 (yuv420p) + AAC
            if can_copy:
                copy_args = ["-i", str(raw_path), "-map", "0:v:0"]
                if raw_info and raw_info["has_audio"]:
                    copy_args += ["-map", "0:a:0?"]
                copy_args += ["-c", "copy", "-movflags", "+faststart", str(tmp_out)]
                res = self._run_ffmpeg(copy_args)
                if res.returncode == 0:
                    try:
                        info = self.verify_playable_mp4(
                            tmp_out,
                            expected_duration_s=expected_s,
                            strict_duration=not is_recovery,
                        )
                        safe_replace(tmp_out, out_path)
                        return info
                    except MediaError as err:
                        logger.info("Stream-copy verification failed (%s); falling back to re-encode.", err)
                        if tmp_out.exists():
                            tmp_out.unlink()

            # 2. Re-encode path: H.264 yuv420p + AAC + faststart
            has_audio = True if raw_info is None else bool(raw_info["has_audio"])
            attempts = [True, False] if self.supports_nvenc() else [False]
            last_err_text = ""
            for use_nvenc in attempts:
                if tmp_out.exists():
                    tmp_out.unlink()
                enc_args = ["-i", str(raw_path), "-map", "0:v:0"]
                if has_audio:
                    enc_args += ["-map", "0:a:0?"]
                enc_args += self._encode_video_args(use_nvenc)
                if has_audio:
                    enc_args += ["-c:a", "aac", "-b:a", "128k", "-ar", "48000"]
                else:
                    enc_args += ["-an"]
                enc_args += ["-movflags", "+faststart", str(tmp_out)]
                res = self._run_ffmpeg(enc_args)
                if res.returncode == 0:
                    info = self.verify_playable_mp4(
                        tmp_out,
                        expected_duration_s=expected_s,
                        strict_duration=not is_recovery,
                    )
                    safe_replace(tmp_out, out_path)
                    return info
                last_err_text = (res.stderr or "").strip()[-400:]
                if use_nvenc:
                    logger.info("h264_nvenc encode failed; retrying with libx264.")
            raise MediaError(f"Could not process this recording into an MP4. {last_err_text}".strip())
        finally:
            if tmp_out.exists():
                try:
                    tmp_out.unlink()
                except OSError:
                    pass

    def trim_mp4(self, src_path: Path, dst_path: Path, start_ms: float, end_ms: float) -> Dict[str, Any]:
        if not self.available:
            raise MediaError("Video tools (ffmpeg) are not installed on this computer.")
        src_info = self.probe(src_path)
        start_s = max(0.0, start_ms / 1000.0)
        end_s = end_ms / 1000.0
        dur_s = end_s - start_s
        if dur_s <= 0.05:
            raise MediaError("The trimmed clip is too short.")

        pre_s = max(0.0, start_s - 5.0)
        post_s = start_s - pre_s
        tmp_out = dst_path.parent / f".trim.tmp.{secrets.token_hex(4)}.mp4"
        try:
            attempts = [True, False] if self.supports_nvenc() else [False]
            for use_nvenc in attempts:
                if tmp_out.exists():
                    tmp_out.unlink()
                args: List[str] = []
                if pre_s > 0:
                    args += ["-ss", f"{pre_s:.3f}"]
                args += ["-i", str(src_path), "-ss", f"{post_s:.3f}", "-t", f"{dur_s:.3f}"]
                args += ["-map", "0:v:0"]
                if src_info["has_audio"]:
                    args += ["-map", "0:a:0?"]
                args += self._encode_video_args(use_nvenc)
                if src_info["has_audio"]:
                    args += ["-c:a", "aac", "-b:a", "128k", "-ar", "48000"]
                else:
                    args += ["-an"]
                args += ["-movflags", "+faststart", str(tmp_out)]
                res = self._run_ffmpeg(args)
                if res.returncode == 0:
                    info = self.verify_playable_mp4(
                        tmp_out,
                        expected_duration_s=dur_s,
                        strict_duration=True,
                        min_tolerance_s=0.5,
                        tolerance_ratio=0.10,
                    )
                    safe_replace(tmp_out, dst_path)
                    return info
                if use_nvenc:
                    logger.info("h264_nvenc trim failed; retrying with libx264.")
            raise MediaError("Could not trim this recording.")
        finally:
            if tmp_out.exists():
                try:
                    tmp_out.unlink()
                except OSError:
                    pass

    def make_poster(self, video_path: Path, poster_path: Path, duration_s: Optional[float] = None) -> None:
        if not self.available:
            return
        seek_s = 1.0
        if duration_s is not None and duration_s < 1.5:
            seek_s = max(0.0, duration_s * 0.25)
        tmp_jpg = poster_path.parent / f".poster.tmp.{secrets.token_hex(4)}.jpg"
        try:
            for t in (seek_s, 0.0):
                if tmp_jpg.exists():
                    tmp_jpg.unlink()
                args = [
                    "-ss", f"{t:.3f}",
                    "-i", str(video_path),
                    "-frames:v", "1",
                    "-vf", "scale='min(1280,iw)':-2",
                    "-q:v", "3",
                    str(tmp_jpg),
                ]
                res = self._run_ffmpeg(args, timeout=60)
                if res.returncode == 0 and tmp_jpg.is_file() and tmp_jpg.stat().st_size > 0:
                    safe_replace(tmp_jpg, poster_path)
                    return
        finally:
            if tmp_jpg.exists():
                try:
                    tmp_jpg.unlink()
                except OSError:
                    pass


# ---------------------------------------------------------------------------
# Sharing server client (its studio API + presigned PUT uploads)
# ---------------------------------------------------------------------------

class SiteError(Exception):
    def __init__(self, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.status = status


class SiteClient:
    def __init__(self, site_url: str, secret: Optional[str]) -> None:
        self.site_url = site_url.rstrip("/")
        self.secret = secret

    @property
    def connected(self) -> bool:
        return bool(self.secret and self.site_url)

    def _conn_for(self, url: str, timeout: float = 30.0) -> Tuple[http.client.HTTPConnection, str]:
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise SiteError("Invalid remote URL.", status=500)
        if parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
            raise SiteError("Use an HTTPS address for sharing.", status=502)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        if parsed.scheme == "https":
            conn: http.client.HTTPConnection = http.client.HTTPSConnection(
                parsed.hostname, parsed.port or 443, timeout=timeout
            )
        else:
            conn = http.client.HTTPConnection(
                parsed.hostname, parsed.port or 80, timeout=timeout
            )
        return conn, path

    def api_request(
        self,
        method: str,
        endpoint: str,
        body: Optional[Dict[str, Any]] = None,
        timeout: float = 30.0,
    ) -> Tuple[int, Any]:
        if not self.connected:
            raise SiteError("Sharing is not connected on this computer yet.", status=503)
        url = f"{self.site_url}{endpoint}"
        conn, path = self._conn_for(url, timeout=timeout)
        payload = json.dumps(body).encode("utf-8") if body is not None else b""
        headers = {
            "Authorization": f"Bearer {self.secret}",
            "Accept": "application/json",
            "User-Agent": f"StudioRecorder/{VERSION}",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))
        try:
            conn.request(method, path, body=payload if body is not None else None, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            status = resp.status
        except (OSError, http.client.HTTPException) as err:
            raise SiteError("Could not reach the sharing service. Check your internet connection.", status=502) from err
        finally:
            conn.close()

        parsed_body: Any = None
        if raw:
            try:
                parsed_body = json.loads(raw.decode("utf-8"))
            except ValueError:
                parsed_body = None
        if not 200 <= status < 300:
            # A proxy can echo credentials in an error or redirect to a login page.
            # Never relay its body to the local UI or treat a redirect as success.
            raise SiteError(f"Sharing service returned an error (HTTP {status}).", status=status if status >= 400 else 502)
        return status, parsed_body

    def put_file(
        self,
        upload_url: str,
        file_path: Path,
        content_type: str,
        progress_cb=None,
        cancel_event: Optional[threading.Event] = None,
        timeout: float = 120.0,
        expected_digest: Optional[str] = None,
    ) -> None:
        size = file_path.stat().st_size
        conn, path = self._conn_for(upload_url, timeout=timeout)
        try:
            conn.putrequest("PUT", path)
            conn.putheader("Content-Type", content_type)
            conn.putheader("Content-Length", str(size))
            conn.endheaders()

            sent = 0
            digest = hashlib.sha256()
            with open(file_path, "rb") as fh:
                while True:
                    if cancel_event and cancel_event.is_set():
                        raise SiteError("Upload cancelled.", status=499)
                    buf = fh.read(256 * 1024)
                    if not buf:
                        break
                    digest.update(buf)
                    conn.send(buf)
                    sent += len(buf)
                    if progress_cb and size > 0:
                        progress_cb(min(1.0, sent / size))
            if expected_digest and digest.hexdigest() != expected_digest:
                raise SiteError("The file changed during upload. Restore the saved file and try again.", status=409)
            resp = conn.getresponse()
            resp.read()
            if resp.status < 200 or resp.status >= 300:
                raise SiteError(f"Storage upload failed (HTTP {resp.status}).", status=resp.status)
        except SiteError:
            raise
        except (OSError, http.client.HTTPException) as err:
            raise SiteError("Upload was interrupted. Will retry.", status=502) from err
        finally:
            conn.close()


# ---------------------------------------------------------------------------
# Studio Store (recordings, scripts, recovery, uploads, cleanup)
# ---------------------------------------------------------------------------

class StudioError(Exception):
    def __init__(self, message: str, status: int = 400, extra: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra or {}


class StudioManager:
    def __init__(
        self,
        home_dir: Path,
        specs_dir: Optional[Path],
        media: MediaProcessor,
        site: SiteClient,
    ) -> None:
        self.home_dir = home_dir
        self.deleted_dir = home_dir / "Deleted"
        self.scripts_dir = home_dir / "scripts"
        self.specs_dir = specs_dir
        self.media = media
        self.site = site

        self.home_dir.mkdir(parents=True, exist_ok=True)
        self.deleted_dir.mkdir(parents=True, exist_ok=True)
        self.scripts_dir.mkdir(parents=True, exist_ok=True)

        self._global_lock = threading.RLock()
        self._rec_locks: Dict[str, threading.RLock] = {}
        self._upload_cancels: Dict[str, threading.Event] = {}
        self._upload_threads: Dict[str, threading.Thread] = {}
        self._shutdown = threading.Event()

        try:
            self._backoff_base = float(studio_env("UPLOAD_BACKOFF", "2.0"))
        except ValueError:
            self._backoff_base = 2.0

    def _lock_for(self, rec_id: str) -> threading.RLock:
        with self._global_lock:
            lock = self._rec_locks.get(rec_id)
            if lock is None:
                lock = threading.RLock()
                self._rec_locks[rec_id] = lock
            return lock

    def _rec_dir(self, rec_id: str) -> Path:
        if not is_valid_id(rec_id) or rec_id in ("Deleted", "scripts"):
            raise StudioError("Invalid recording ID.", status=400)
        d = (self.home_dir / rec_id).resolve()
        if d.parent != self.home_dir.resolve():
            raise StudioError("Invalid recording ID.", status=400)
        return d

    def _meta_path(self, rec_id: str) -> Path:
        return self._rec_dir(rec_id) / "meta.json"

    def _load_meta(self, rec_id: str) -> Dict[str, Any]:
        mp = self._meta_path(rec_id)
        if not mp.is_file():
            raise StudioError("Recording not found.", status=404)
        if (mp.parent / ".edit.json").exists():
            raise StudioError("An edit was interrupted. Restart the Studio server to finish it.", status=409)
        try:
            meta = json.loads(mp.read_text(encoding="utf-8"))
            if meta.get("id") != rec_id:
                raise StudioError("This video's details belong to another recording.", status=409)
            return meta
        except (OSError, ValueError) as err:
            raise StudioError("Could not read recording details.", status=500) from err

    def _save_meta(self, rec_id: str, meta: Dict[str, Any]) -> None:
        atomic_write_json(self._meta_path(rec_id), meta)

    def _public_share(self, share: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not share:
            return None
        return {
            "url": share.get("url"),
            "state": share.get("state", "uploading"),
            "progress": round(float(share.get("progress") or 0.0), 4),
            "expiresAt": share.get("expiresAt"),
            "views": int(share.get("views") or 0),
            "lastViewedAt": share.get("lastViewedAt"),
            "maxPercent": int(share.get("maxPercent") or 0),
            "cta": share.get("cta"),
            "error": share.get("error"),
            "expiresDays": share.get("expiresDays"),
            "replacing": bool(share.get("replacing")),
            "off": share.get("state") == "off" or bool(share.get("wasOff")),
        }

    def _public_recording(self, meta: Dict[str, Any]) -> Dict[str, Any]:
        rec_dir = self.home_dir / meta["id"]
        return {
            "id": meta["id"],
            "kind": meta.get("kind", "screen"),
            "title": meta.get("title", ""),
            "script": meta.get("script"),
            "createdAt": meta.get("createdAt"),
            "durationMs": int(meta.get("durationMs") or 0),
            "sizeBytes": int(meta.get("sizeBytes") or 0),
            "state": meta.get("state", "failed"),
            "recovered": bool(meta.get("recovered", False)),
            "error": meta.get("error"),
            "revision": meta.get("revision", 0),
            "trimmed": (rec_dir / "original.mp4").is_file(),
            "markers": meta.get("markers") or [],
            "kept": meta.get("kept"),
            "share": self._public_share(meta.get("share")),
        }

    # -- Startup recovery & cleanup --

    def startup_tasks(self) -> None:
        self.purge_expired_deleted()
        to_recover: List[str] = []
        to_resume_upload: List[str] = []

        for entry in sorted(self.home_dir.iterdir()):
            if not entry.is_dir() or entry.name in ("Deleted", "scripts") or entry.name.startswith("."):
                continue
            mp = entry / "meta.json"
            if not mp.is_file():
                continue
            try:
                if (entry / ".edit.json").is_file():
                    self._apply_edit(entry)
                meta = json.loads(mp.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            rec_id = meta.get("id") or entry.name
            if rec_id != entry.name or not is_valid_id(rec_id):
                continue
            state = meta.get("state")
            ext = meta.get("ext", "mp4")
            raw_path = entry / f"raw.{ext}"
            video_path = entry / "video.mp4"

            if state in ("recording", "processing"):
                if raw_path.is_file() and raw_path.stat().st_size > 0:
                    meta["state"] = "processing"
                    meta["recovered"] = True
                    meta["error"] = None
                    atomic_write_json(mp, meta)
                    to_recover.append(rec_id)
                elif video_path.is_file() and video_path.stat().st_size > 0:
                    try:
                        info = self.media.verify_playable_mp4(video_path, strict_duration=False)
                        meta["state"] = "ready"
                        meta["recovered"] = True
                        meta["durationMs"] = int(round((info["duration"] or 0) * 1000))
                        meta["sizeBytes"] = video_path.stat().st_size
                        meta["error"] = None
                        atomic_write_json(mp, meta)
                    except MediaError:
                        meta["state"] = "failed"
                        meta["error"] = "Recording stopped before it could be saved."
                        atomic_write_json(mp, meta)
                else:
                    meta["state"] = "failed"
                    meta["error"] = "Recording stopped before any video was saved."
                    atomic_write_json(mp, meta)
            elif state == "ready":
                share = meta.get("share")
                if (
                    isinstance(share, dict)
                    and share.get("state") == "uploading"
                    and share.get("remoteId")
                    and video_path.is_file()
                    and self.site.connected
                ):
                    to_resume_upload.append(rec_id)

        if to_recover:
            t = threading.Thread(target=self._recover_worker, args=(to_recover,), daemon=True, name="studio-recovery")
            t.start()
        for rec_id in to_resume_upload:
            logger.info("Resuming unfinished upload for %s", rec_id)
            self._start_upload_thread(rec_id, upload_url=None, poster_upload_url=None)

    def _recover_worker(self, rec_ids: List[str]) -> None:
        for rec_id in rec_ids:
            if self._shutdown.is_set():
                return
            logger.info("Recovering unfinished recording %s", rec_id)
            try:
                self.finish_recording(rec_id, duration_ms=None, is_recovery=True)
            except Exception as err:
                logger.warning("Recovery failed for %s: %s", rec_id, err)

    def purge_expired_deleted(self) -> None:
        cutoff = datetime.now(timezone.utc) - timedelta(days=DELETED_RETENTION_DAYS)
        if not self.deleted_dir.is_dir():
            return
        for entry in list(self.deleted_dir.iterdir()):
            deleted_dt: Optional[datetime] = None
            if entry.is_dir():
                mp = entry / "meta.json"
                if mp.is_file():
                    try:
                        m = json.loads(mp.read_text(encoding="utf-8"))
                        deleted_dt = parse_iso(m.get("deletedAt"))
                    except (OSError, ValueError):
                        pass
            if deleted_dt is None:
                try:
                    deleted_dt = datetime.fromtimestamp(entry.stat().st_mtime, tz=timezone.utc)
                except OSError:
                    continue
            if deleted_dt < cutoff:
                try:
                    if entry.is_dir():
                        shutil.rmtree(entry)
                    else:
                        entry.unlink()
                except OSError:
                    pass

    def shutdown(self) -> None:
        self._shutdown.set()
        with self._global_lock:
            for ev in self._upload_cancels.values():
                ev.set()

    # -- Recordings API --

    def create_recording(self, body: Dict[str, Any]) -> Dict[str, Any]:
        kind = body.get("kind")
        if kind not in ("screen", "take"):
            raise StudioError("Kind must be 'screen' or 'take'.", status=400)
        ext = body.get("ext")
        if ext not in ("mp4", "webm"):
            raise StudioError("Format must be 'mp4' or 'webm'.", status=400)
        title = str(body.get("title") or "").strip()[:200]
        if not title:
            title = "Screen recording" if kind == "screen" else "Teleprompter take"
        script = body.get("script")
        if script is not None:
            script = str(script).strip() or None
            if script and not is_valid_id(script):
                raise StudioError("Invalid script ID.", status=400)

        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        rec_id = f"{stamp}-{secrets.token_hex(4)}"
        rec_dir = self._rec_dir(rec_id)
        rec_dir.mkdir(parents=True, exist_ok=False)

        meta = {
            "id": rec_id,
            "kind": kind,
            "title": title,
            "script": script,
            "ext": ext,
            "createdAt": utc_now_iso(),
            "durationMs": 0,
            "sizeBytes": 0,
            "state": "recording",
            "recovered": False,
            "error": None,
            "share": None,
            "nextSeq": 0,
            "lastSeq": -1,
            "rawBytes": 0,
        }
        with self._lock_for(rec_id):
            self._save_meta(rec_id, meta)
        return {"id": rec_id}

    def append_chunk(self, rec_id: str, seq: int, rfile, content_length: int) -> Dict[str, Any]:
        if seq < 0:
            raise StudioError("Chunk sequence number must be 0 or greater.", status=400)
        if content_length < 0 or content_length > MAX_CHUNK_BYTES:
            raise StudioError("Chunk size is not valid.", status=400)

        lock = self._lock_for(rec_id)
        with lock:
            meta = self._load_meta(rec_id)
            if meta.get("state") != "recording":
                raise StudioError("This recording is no longer accepting chunks.", status=409)
            next_seq = int(meta.get("nextSeq", 0))
            last_seq = int(meta.get("lastSeq", -1))

            # Repeating the last sequence number is a safe no-op (network retry)
            if seq == last_seq and seq >= 0:
                self._drain_stream(rfile, content_length)
                return {"ok": True, "seq": seq, "bytes": int(meta.get("rawBytes", 0)), "duplicate": True}

            if seq != next_seq:
                self._drain_stream(rfile, content_length)
                raise StudioError(
                    f"Expected chunk {next_seq}, got {seq}.",
                    status=409,
                    extra={"expected": next_seq},
                )

            rec_dir = self._rec_dir(rec_id)
            raw_path = rec_dir / f"raw.{meta.get('ext', 'mp4')}"
            prev_size = raw_path.stat().st_size if raw_path.is_file() else 0

            # A previous rollback may itself have failed. Let the page replay its
            # complete copy in a fresh folder instead of joining mismatched pieces.
            if prev_size != meta["rawBytes"]:
                raise StudioError("The saved recording changed. Sending it again.", status=409)
            written = 0
            try:
                with open(raw_path, "ab") as fh:
                    remaining = content_length
                    while remaining > 0:
                        chunk = rfile.read(min(65536, remaining))
                        if not chunk:
                            raise StudioError("Connection closed before the full chunk arrived.", status=400)
                        fh.write(chunk)
                        written += len(chunk)
                        remaining -= len(chunk)
                    fh.flush()
                    os.fsync(fh.fileno())

                # The sequence number commits the bytes. A failed metadata write must roll them back too.
                meta["lastSeq"] = seq
                meta["nextSeq"] = seq + 1
                meta["rawBytes"] = prev_size + written
                meta["sizeBytes"] = prev_size + written
                self._save_meta(rec_id, meta)
            except Exception:
                # Never leave partial chunk bytes behind on error
                try:
                    with open(raw_path, "r+b") as fh:
                        fh.truncate(prev_size)
                        fh.flush()
                        os.fsync(fh.fileno())
                except OSError:
                    pass
                raise

            return {"ok": True, "seq": seq, "bytes": meta["rawBytes"]}

    @staticmethod
    def _drain_stream(rfile, length: int) -> None:
        rem = length
        while rem > 0:
            buf = rfile.read(min(65536, rem))
            if not buf:
                break
            rem -= len(buf)

    def finish_recording(
        self,
        rec_id: str,
        duration_ms: Optional[int],
        is_recovery: bool = False,
        markers: Optional[List[int]] = None,
        interrupted: bool = False,
    ) -> Dict[str, Any]:
        lock = self._lock_for(rec_id)
        with lock:
            meta = self._load_meta(rec_id)
            rec_dir = self._rec_dir(rec_id)
            video_path = rec_dir / "video.mp4"
            poster_path = rec_dir / "poster.jpg"
            raw_path = rec_dir / f"raw.{meta.get('ext', 'mp4')}"

            if meta.get("state") == "ready" and video_path.is_file():
                return self._public_recording(meta)

            if meta.get("state") == "processing" and not is_recovery:
                raise StudioError("This recording is already processing.", status=409)

            if not raw_path.is_file() or raw_path.stat().st_size == 0:
                meta["state"] = "failed"
                meta["error"] = "No video data was received for this recording."
                self._save_meta(rec_id, meta)
                raise StudioError(meta["error"], status=400)

            meta["state"] = "processing"
            if markers:
                meta["markers"] = markers
            if is_recovery or interrupted:
                meta["recovered"] = True
            meta["error"] = None
            self._save_meta(rec_id, meta)

        # Run ffmpeg outside the per-recording lock so GET /api/recordings/:id stays responsive
        try:
            info = self.media.finish_raw(
                raw_path,
                video_path,
                client_duration_ms=duration_ms,
                is_recovery=is_recovery,
            )
            self.media.make_poster(video_path, poster_path, duration_s=info.get("duration"))
        except (MediaError, OSError, subprocess.TimeoutExpired) as err:
            message = str(err) if isinstance(err, MediaError) else "Check the free space on this computer and try saving again."
            with lock:
                if self._meta_path(rec_id).is_file():
                    meta = self._load_meta(rec_id)
                    meta["state"] = "failed"
                    meta["error"] = message
                    self._save_meta(rec_id, meta)
            raise StudioError(message, status=500) from err

        with lock:
            if not self._meta_path(rec_id).is_file():
                raise StudioError("Recording was deleted while processing.", status=404)
            meta = self._load_meta(rec_id)
            meta["state"] = "ready"
            meta["durationMs"] = int(round((info["duration"] or 0.0) * 1000))
            meta["sizeBytes"] = video_path.stat().st_size
            meta["videoDigest"] = file_digest(video_path)
            meta["posterDigest"] = file_digest(poster_path) if poster_path.is_file() else None
            meta["error"] = None
            # A valid container alone cannot tell us whether a track stopped early.
            audio, video = info.get("audioDuration"), info.get("videoDuration")
            mismatch = ((duration_ms and abs(meta["durationMs"] - duration_ms) > 1500)
                        or (audio and video and abs(float(audio) - float(video)) > 0.75))
            if mismatch:
                meta["recovered"] = True
            self._save_meta(rec_id, meta)
            if mismatch:
                return self._public_recording(meta)

            # Remove raw ONLY after ffprobe proved video.mp4 good and meta.json is saved
            try:
                raw_path.unlink()
            except OSError:
                pass
            return self._public_recording(meta)

    def list_recordings(self) -> Dict[str, Any]:
        items: List[Dict[str, Any]] = []
        for entry in self.home_dir.iterdir():
            if not entry.is_dir() or entry.name in ("Deleted", "scripts") or entry.name.startswith("."):
                continue
            mp = entry / "meta.json"
            if not mp.is_file():
                continue
            try:
                meta = json.loads(mp.read_text(encoding="utf-8"))
                if meta.get("id") != entry.name or (entry / ".edit.json").exists():
                    continue
                items.append(self._public_recording(meta))
            except (OSError, ValueError):
                continue
        items.sort(key=lambda r: r.get("createdAt") or "", reverse=True)
        return {"recordings": items}

    def get_recording(self, rec_id: str) -> Dict[str, Any]:
        with self._lock_for(rec_id):
            return self._public_recording(self._load_meta(rec_id))

    def patch_recording(self, rec_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        if "title" not in body:
            raise StudioError("Provide a title to update.", status=400)
        title = str(body.get("title") or "").strip()[:200]
        if not title:
            raise StudioError("Title cannot be empty.", status=400)

        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            meta["title"] = title
            self._save_meta(rec_id, meta)
            share = meta.get("share")
            remote_id = share.get("remoteId") if isinstance(share, dict) else None

        if remote_id and self.site.connected:
            try:
                self.site.api_request("PATCH", f"/api/studio/videos/{remote_id}", {"title": title}, timeout=15.0)
            except SiteError as err:
                logger.warning("Could not sync title to site for %s: %s", rec_id, err)

        return self.get_recording(rec_id)

    def delete_recording(self, rec_id: str) -> Dict[str, Any]:
        self._cancel_upload(rec_id, wait=True)

        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            rec_dir = self._rec_dir(rec_id)
            share = meta.get("share")
            remote_id = share.get("remoteId") if isinstance(share, dict) else None

            online_deleted: Optional[bool] = None
            warning: Optional[str] = None
            if remote_id:
                if not self.site.connected:
                    online_deleted = False
                    warning = "Moved to Deleted on this computer, but the online copy could not be deleted because sharing is not connected."
                else:
                    try:
                        self.site.api_request("DELETE", f"/api/studio/videos/{remote_id}", timeout=20.0)
                        online_deleted = True
                    except SiteError as err:
                        if err.status == 404:
                            online_deleted = True
                        else:
                            online_deleted = False
                            warning = "Moved to Deleted on this computer, but the online copy could not be deleted. Check your internet connection."

            meta["deletedAt"] = utc_now_iso()
            self._save_meta(rec_id, meta)

            self.deleted_dir.mkdir(parents=True, exist_ok=True)
            dest = self.deleted_dir / rec_id
            if dest.exists():
                dest = self.deleted_dir / f"{rec_id}-{secrets.token_hex(3)}"
            shutil.move(str(rec_dir), str(dest))

        self.purge_expired_deleted()
        res: Dict[str, Any] = {"ok": True, "id": rec_id, "onlineDeleted": online_deleted}
        if warning:
            res["warning"] = warning
        return res

    def keep_take(self, rec_id: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        body = body or {}
        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            if meta.get("state") != "ready":
                raise StudioError("Wait until the recording finishes processing before keeping it.", status=409)
            rec_dir = self._rec_dir(rec_id)
            video_path = rec_dir / "video.mp4"
            if not video_path.is_file():
                raise StudioError("Finished video file not found.", status=404)
            stamp = datetime.now().strftime("%Y%m%dT%H%M%S")
            script = re.sub(r"[^A-Za-z0-9_-]+", "-", str(body.get("script") or meta.get("script") or "")).strip("-")
            title = re.sub(r"[^\w .-]+", " ", meta.get("title") or "")
            title = re.sub(r"\s+", " ", title).strip(" .")[:80] or "Take"
            name = CONFIG["takeFileName"]
            for key, val in (("script", script or slugify(title)), ("title", title), ("time", stamp)):
                name = name.replace("{" + key + "}", val)
            name = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "-", name)
            filename = name if name.lower().endswith(".mp4") else name + ".mp4"

            folder = studio_config.keep_dir(self.home_dir)
            folder.mkdir(parents=True, exist_ok=True)
            dest = folder / filename
            atomic_copy_file(video_path, dest)
            meta["kept"] = {"filename": filename, "folder": folder.name}
            self._save_meta(rec_id, meta)
            return {"ok": True, "path": str(dest), "filename": filename, "folder": folder.name}

    def trim_recording(self, rec_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        try:
            start_ms = float(body["startMs"])
            end_ms = float(body["endMs"])
        except (KeyError, TypeError, ValueError) as err:
            raise StudioError("Provide valid startMs and endMs numbers.", status=400) from err

        if start_ms < 0 or end_ms <= start_ms:
            raise StudioError("Trim end time must be after the start time.", status=400)
        if end_ms - start_ms < 150:
            raise StudioError("Trimmed video must be at least 0.2 seconds long.", status=400)

        return self._edit_recording(rec_id, (start_ms, end_ms), body.get("revision"))

    def untrim_recording(self, rec_id: str, revision: Optional[int] = None) -> Dict[str, Any]:
        return self._edit_recording(rec_id, None, revision)

    @staticmethod
    def _check_revision(meta: Dict[str, Any], revision: Optional[int]) -> None:
        if revision is not None and revision != meta.get("revision", 0):
            raise StudioError("This video changed in another window. Refresh and check it before continuing.", status=409)

    @staticmethod
    def _apply_edit(folder: Path) -> None:
        # Publish the staged files first and the metadata last. Each step is
        # safe to repeat after a crash, even between two file replacements.
        pending = folder / ".edit.json"
        meta = json.loads(pending.read_text(encoding="utf-8"))
        if meta.get("id") != folder.name:
            raise ValueError("Mismatched edit")
        video, poster = folder / ".edit.mp4", folder / ".edit.jpg"
        original = folder / "original.mp4"
        if video.exists():
            (folder / "poster.jpg").unlink(missing_ok=True)
            safe_replace(video, folder / "video.mp4")
        if poster.exists():
            safe_replace(poster, folder / "poster.jpg")
        if "originalMarkers" not in meta:
            original.unlink(missing_ok=True)
        safe_replace(pending, folder / "meta.json")

    def _edit_recording(self, rec_id: str, cut: Optional[Tuple[float, float]], revision: Optional[int]) -> Dict[str, Any]:
        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            self._check_revision(meta, revision)
            if meta.get("state") != "ready":
                raise StudioError("Wait until the recording is ready before trimming.", status=409)
            share = meta.get("share")
            if share and share.get("state") == "uploading":
                raise StudioError("Wait for the upload to finish, then try the edit again.", status=409)
            if share and not self.site.connected:
                raise StudioError("Reconnect sharing before editing a video with a link.", status=409)
            folder = self._rec_dir(rec_id)
            video, original = folder / "video.mp4", folder / "original.mp4"
            staged, poster = folder / ".edit.mp4", folder / ".edit.jpg"
            poster.unlink(missing_ok=True)
            try:
                if cut is None:
                    if not original.is_file():
                        raise StudioError("There is no original video to restore.", status=400)
                    if meta.get("originalDigest") and file_digest(original) != meta["originalDigest"]:
                        raise StudioError("The original video changed. Restore the original file first.", status=409)
                    meta.pop("originalDigest", None)
                    info = self.media.verify_playable_mp4(original)
                    atomic_copy_file(original, staged)
                    meta["markers"] = meta.pop("originalMarkers", [])
                else:
                    start, end = cut
                    end = min(end, meta["durationMs"])
                    if end - start < 150:
                        raise StudioError("Select at least 0.2 seconds of the recording.", status=400)
                    if meta.get("videoDigest") and file_digest(video) != meta["videoDigest"]:
                        raise StudioError("The video file changed. Restore the saved file first.", status=409)
                    info = self.media.trim_mp4(video, staged, start, end)
                    if not original.is_file():
                        atomic_copy_file(video, original)
                    if "originalDigest" not in meta:
                        meta["originalDigest"] = meta.get("videoDigest") or file_digest(original)
                    meta.setdefault("originalMarkers", meta.get("markers") or [])
                    meta["markers"] = [int(m - start) for m in meta.get("markers") or [] if start <= m <= end]
                self.media.make_poster(staged, poster, duration_s=info["duration"])
                meta["durationMs"] = round(info["duration"] * 1000)
                meta["sizeBytes"] = staged.stat().st_size
                meta["videoDigest"] = file_digest(staged)
                meta["posterDigest"] = file_digest(poster) if poster.is_file() else None
                meta["kept"] = None
                meta["revision"] = meta.get("revision", 0) + 1
                if share:
                    share.update(wasOff=share.get("state") == "off" or bool(share.get("wasOff")),
                                 state="uploading", progress=0.0, error=None, replacing=True)
                atomic_write_json(folder / ".edit.json", meta)
                self._apply_edit(folder)
            except MediaError as err:
                raise StudioError(str(err), status=500) from err
            finally:
                if not (folder / ".edit.json").exists():
                    staged.unlink(missing_ok=True)
                    poster.unlink(missing_ok=True)
            if share:
                self._start_upload_thread(rec_id, upload_url=None, poster_upload_url=None)
            return self._public_recording(meta)

    def reveal_recording(self, rec_id: str) -> Dict[str, Any]:
        with self._lock_for(rec_id):
            self._load_meta(rec_id)
            rec_dir = self._rec_dir(rec_id)
            video_path = rec_dir / "video.mp4"
        if not studio_env("NO_REVEAL"):
            try:
                if sys.platform == "win32":
                    if video_path.is_file():
                        subprocess.Popen(["explorer", f"/select,{video_path}"])
                    else:
                        subprocess.Popen(["explorer", str(rec_dir)])
                elif sys.platform == "darwin":
                    if video_path.is_file():
                        subprocess.Popen(["open", "-R", str(video_path)])
                    else:
                        subprocess.Popen(["open", str(rec_dir)])
                else:
                    subprocess.Popen(["xdg-open", str(rec_dir)])
            except OSError as err:
                raise StudioError("Could not open the folder.", status=500) from err
        return {"ok": True, "path": str(rec_dir)}

    # -- Sharing & Background Upload --

    def share_recording(self, rec_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        # Both copy buttons and other tabs can request a link simultaneously.
        with self._lock_for(rec_id):
            self._check_revision(self._load_meta(rec_id), body.get("revision"))
            return self._share_locked(rec_id, body)

    def _share_locked(self, rec_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        if not self.site.connected:
            raise StudioError("Sharing is not connected on this computer yet.", status=503)

        expires_days = body.get("expiresDays", None)
        if expires_days not in (None, 30, 90):
            raise StudioError("Expiry must be never, 30 days, or 90 days.", status=400)
        cta = body.get("cta", None)
        if cta not in (None, "book"):
            raise StudioError("Call-to-action must be none or 'book'.", status=400)

        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            if meta.get("state") != "ready":
                raise StudioError("Wait until the recording is ready before sharing.", status=409)
            rec_dir = self._rec_dir(rec_id)
            video_path = rec_dir / "video.mp4"
            if not video_path.is_file():
                raise StudioError("Video file not found.", status=404)
            size_bytes = video_path.stat().st_size
            if size_bytes != meta["sizeBytes"] or (meta.get("videoDigest") and file_digest(video_path) != meta["videoDigest"]):
                raise StudioError("This file changed after recording. Restore the saved video before sharing.", status=409)
            if size_bytes > MAX_SHARE_BYTES:
                raise StudioError("This video is over the 5 GB sharing limit.", status=400)
            duration_ms = int(meta.get("durationMs") or 0)
            title = meta.get("title") or "Untitled video"
            existing = meta.get("share") if isinstance(meta.get("share"), dict) else None

        # Existing share: handle live / off / failed / uploading
        if existing and existing.get("remoteId"):
            remote_id = existing["remoteId"]
            st = existing.get("state")
            if st == "uploading":
                return {"url": existing["url"]}
            if st == "failed":
                # Retry upload on existing link
                try:
                    _, url_data = self.site.api_request("POST", f"/api/studio/videos/{remote_id}/upload-url", {})
                except SiteError as err:
                    raise StudioError(str(err), status=err.status) from err
                with self._lock_for(rec_id):
                    meta = self._load_meta(rec_id)
                    sh = meta["share"]
                    sh["state"] = "uploading"
                    sh["progress"] = 0.0
                    sh["error"] = None
                    # Retrying a transfer does not change the remote expiry or CTA.
                    self._save_meta(rec_id, meta)
                    url = sh["url"]
                self._start_upload_thread(
                    rec_id,
                    upload_url=url_data.get("uploadUrl"),
                    poster_upload_url=url_data.get("posterUploadUrl"),
                )
                return {"url": url}

            # live or off -> patch settings & ensure on
            patch_payload: Dict[str, Any] = {"revoked": False, "expiresDays": expires_days, "cta": cta}
            try:
                self.site.api_request("PATCH", f"/api/studio/videos/{remote_id}", patch_payload)
            except SiteError as err:
                raise StudioError(str(err), status=err.status) from err
            with self._lock_for(rec_id):
                meta = self._load_meta(rec_id)
                sh = meta["share"]
                sh["state"] = "live"
                sh["wasOff"] = False
                sh["cta"] = cta
                sh["expiresDays"] = expires_days
                sh["expiresAt"] = (
                    (datetime.now(timezone.utc) + timedelta(days=expires_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
                    if expires_days
                    else None
                )
                sh["error"] = None
                self._save_meta(rec_id, meta)
                return {"url": sh["url"]}

        # Fresh share: create row on site first so we return {url} immediately
        create_payload = {
            "title": title,
            "durationMs": duration_ms,
            "sizeBytes": size_bytes,
            "expiresDays": expires_days,
            "cta": cta,
        }
        try:
            _, data = self.site.api_request("POST", "/api/studio/videos", create_payload)
        except SiteError as err:
            raise StudioError(str(err), status=err.status) from err

        if not isinstance(data, dict) or not data.get("id") or not data.get("url") or not data.get("uploadUrl"):
            raise StudioError("Sharing service returned an unexpected response.", status=502)

        expires_at = data.get("expiresAt")
        if expires_at is None and expires_days:
            expires_at = (datetime.now(timezone.utc) + timedelta(days=expires_days)).strftime("%Y-%m-%dT%H:%M:%SZ")

        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            meta["revision"] = meta.get("revision", 0) + 1
            meta["share"] = {
                "remoteId": data["id"],
                "url": data["url"],
                "state": "uploading",
                "progress": 0.0,
                "expiresAt": expires_at,
                "expiresDays": expires_days,
                "views": 0,
                "lastViewedAt": None,
                "maxPercent": 0,
                "cta": cta,
                "error": None,
                "wasOff": False,
            }
            self._save_meta(rec_id, meta)

        self._start_upload_thread(
            rec_id,
            upload_url=data.get("uploadUrl"),
            poster_upload_url=data.get("posterUploadUrl"),
        )
        return {"url": data["url"]}

    def set_share_enabled(self, rec_id: str, enabled: bool) -> Dict[str, Any]:
        if not self.site.connected:
            raise StudioError("Sharing is not connected on this computer yet.", status=503)
        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            share = meta.get("share")
            if not isinstance(share, dict) or not share.get("remoteId"):
                raise StudioError("This recording has not been shared yet.", status=400)
            if enabled and share.get("replacing"):
                raise StudioError("Wait for the edited video to upload before switching on the link.", status=409)
            remote_id = share["remoteId"]

        try:
            self.site.api_request("PATCH", f"/api/studio/videos/{remote_id}", {"revoked": not enabled})
        except SiteError as err:
            raise StudioError(str(err), status=err.status) from err

        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            share = meta["share"]
            share["wasOff"] = not enabled
            if share.get("state") not in ("uploading", "failed"):
                share["state"] = "live" if enabled else "off"
            self._save_meta(rec_id, meta)
            return self._public_recording(meta)

    def update_share_settings(self, rec_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        """Change when the link switches off or its button. Never switches the link on or off."""
        change = {k: body[k] for k in ("expiresDays", "cta") if k in body}
        if not change:
            raise StudioError("Nothing to change.", status=400)
        if change.get("expiresDays") not in (None, 30, 90):
            raise StudioError("Expiry must be never, 30 days, or 90 days.", status=400)
        if change.get("cta") not in (None, "book"):
            raise StudioError("Call-to-action must be none or 'book'.", status=400)
        with self._lock_for(rec_id):
            share = self._load_meta(rec_id).get("share")
        if not isinstance(share, dict) or not share.get("remoteId"):
            raise StudioError("This recording has not been shared yet.", status=400)
        try:
            self.site.api_request("PATCH", f"/api/studio/videos/{share['remoteId']}", change)
        except SiteError as err:
            raise StudioError(str(err), status=err.status) from err
        with self._lock_for(rec_id):
            meta = self._load_meta(rec_id)
            share = meta["share"]
            share.update(change)
            if "expiresDays" in change:
                days = change["expiresDays"]
                share["expiresAt"] = (
                    (datetime.now(timezone.utc) + timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ") if days else None
                )
            self._save_meta(rec_id, meta)
            return self._public_recording(meta)

    def _cancel_upload(self, rec_id: str, wait: bool = False) -> None:
        thread: Optional[threading.Thread] = None
        with self._global_lock:
            ev = self._upload_cancels.get(rec_id)
            if ev is not None:
                ev.set()
            if wait:
                thread = self._upload_threads.get(rec_id)
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=3.0)

    def _start_upload_thread(
        self,
        rec_id: str,
        upload_url: Optional[str],
        poster_upload_url: Optional[str],
    ) -> None:
        with self._global_lock:
            old_ev = self._upload_cancels.get(rec_id)
            if old_ev is not None:
                old_ev.set()
            cancel_ev = threading.Event()
            self._upload_cancels[rec_id] = cancel_ev
            t = threading.Thread(
                target=self._upload_worker,
                args=(rec_id, upload_url, poster_upload_url, cancel_ev),
                daemon=True,
                name=f"upload-{rec_id}",
            )
            self._upload_threads[rec_id] = t
            t.start()

    def _upload_worker(
        self,
        rec_id: str,
        initial_upload_url: Optional[str],
        initial_poster_url: Optional[str],
        cancel_ev: threading.Event,
    ) -> None:
        max_attempts = 5
        upload_url = initial_upload_url
        poster_url = initial_poster_url
        last_err = "Upload failed. Check your internet connection and try again."

        for attempt in range(max_attempts):
            if self._shutdown.is_set() or cancel_ev.is_set():
                return
            try:
                with self._lock_for(rec_id):
                    meta = self._load_meta(rec_id)
                    share = meta.get("share")
                    if not isinstance(share, dict) or not share.get("remoteId"):
                        return
                    remote_id = share["remoteId"]
                    rec_dir = self._rec_dir(rec_id)
                    video_path = rec_dir / "video.mp4"
                    poster_path = rec_dir / "poster.jpg"
                    if not video_path.is_file():
                        raise SiteError("Video file is missing on this computer.", status=404)
                    size_bytes = video_path.stat().st_size
                    duration_ms = int(meta.get("durationMs") or 0)

                # Check before sending on restart and again on the actual bytes
                # before /complete can make either object visible to a viewer.
                if size_bytes != meta["sizeBytes"] or (meta.get("videoDigest") and file_digest(video_path) != meta["videoDigest"]):
                    last_err = "This video changed. Restore the saved file and try again."
                    break
                if meta.get("posterDigest") and poster_path.exists() and file_digest(poster_path) != meta["posterDigest"]:
                    last_err = "The preview changed. Restore the saved preview and try again."
                    break

                # On retry, trim replacement, or restart resume: request fresh PUT URLs
                if not upload_url:
                    _, url_data = self.site.api_request(
                        "POST", f"/api/studio/videos/{remote_id}/upload-url", {}, timeout=30.0
                    )
                    if not isinstance(url_data, dict) or not url_data.get("uploadUrl"):
                        raise SiteError("Sharing service did not return an upload link.", status=502)
                    upload_url = url_data.get("uploadUrl")
                    poster_url = url_data.get("posterUploadUrl")

                last_saved_progress = [0.0]

                def on_progress(frac: float) -> None:
                    scaled = round(frac * 0.94, 4)
                    if scaled - last_saved_progress[0] >= 0.02 or frac >= 1.0:
                        last_saved_progress[0] = scaled
                        self._update_share_progress(rec_id, scaled, cancel_ev)

                self.site.put_file(
                    upload_url,
                    video_path,
                    "video/mp4",
                    expected_digest=meta.get("videoDigest"),
                    progress_cb=on_progress,
                    cancel_event=cancel_ev,
                )

                if cancel_ev.is_set() or self._shutdown.is_set():
                    return

                if poster_url and poster_path.is_file():
                    self.site.put_file(
                        poster_url,
                        poster_path,
                        "image/jpeg",
                        expected_digest=meta.get("posterDigest"),
                        cancel_event=cancel_ev,
                    )
                    self._update_share_progress(rec_id, 0.98, cancel_ev)

                if cancel_ev.is_set() or self._shutdown.is_set():
                    return

                self.site.api_request(
                    "POST",
                    f"/api/studio/videos/{remote_id}/complete",
                    {"durationMs": duration_ms, "sizeBytes": size_bytes},
                    timeout=30.0,
                )

                with self._lock_for(rec_id):
                    if cancel_ev.is_set():
                        return
                    meta = self._load_meta(rec_id)
                    sh = meta.get("share")
                    if isinstance(sh, dict):
                        sh["state"] = "off" if sh.get("wasOff") else "live"
                        sh.pop("replacing", None)
                        sh["progress"] = 1.0
                        sh["error"] = None
                        self._save_meta(rec_id, meta)
                logger.info("Upload finished for %s", rec_id)
                return

            except StudioError:
                # Recording deleted locally while uploading
                return
            except SiteError as err:
                if cancel_ev.is_set() or self._shutdown.is_set():
                    return
                last_err = str(err)
                # Force fresh upload URLs on next retry
                upload_url = None
                poster_url = None
                logger.warning("Upload attempt %d/%d failed for %s: %s", attempt + 1, max_attempts, rec_id, err)
                if attempt + 1 < max_attempts:
                    delay = self._backoff_base * (2 ** attempt)
                    if cancel_ev.wait(timeout=delay) or self._shutdown.is_set():
                        return
            except Exception as err:
                if cancel_ev.is_set() or self._shutdown.is_set():
                    return
                last_err = "Upload failed unexpectedly. Please try sharing again."
                upload_url = None
                poster_url = None
                logger.warning("Unexpected upload error for %s: %s", rec_id, err)
                if attempt + 1 < max_attempts:
                    delay = self._backoff_base * (2 ** attempt)
                    if cancel_ev.wait(timeout=delay) or self._shutdown.is_set():
                        return

        # All attempts exhausted
        try:
            with self._lock_for(rec_id):
                if cancel_ev.is_set():
                    return
                meta = self._load_meta(rec_id)
                sh = meta.get("share")
                if isinstance(sh, dict):
                    sh["state"] = "failed"
                    sh["error"] = last_err
                    self._save_meta(rec_id, meta)
        except StudioError:
            pass

    def _update_share_progress(self, rec_id: str, progress: float, cancel_ev: threading.Event) -> None:
        try:
            with self._lock_for(rec_id):
                if cancel_ev.is_set():
                    return
                meta = self._load_meta(rec_id)
                sh = meta.get("share")
                if isinstance(sh, dict) and sh.get("state") == "uploading":
                    sh["progress"] = progress
                    self._save_meta(rec_id, meta)
        except StudioError:
            pass

    def list_online(self) -> Dict[str, Any]:
        if not self.site.connected:
            raise StudioError("Sharing is not connected on this computer yet.", status=503)
        try:
            _, data = self.site.api_request("GET", "/api/studio/videos", timeout=20.0)
        except SiteError as err:
            raise StudioError(str(err), status=err.status) from err

        if isinstance(data, list):
            videos = data
        elif isinstance(data, dict) and isinstance(data.get("videos"), list):
            videos = data["videos"]
        else:
            videos = []

        # Sync view stats back into matching local recordings
        by_remote = {v.get("id"): v for v in videos if isinstance(v, dict) and v.get("id")}
        if by_remote:
            for entry in self.home_dir.iterdir():
                if not entry.is_dir() or entry.name in ("Deleted", "scripts") or entry.name.startswith("."):
                    continue
                if not is_valid_id(entry.name):
                    continue
                mp = entry / "meta.json"
                if not mp.is_file():
                    continue
                try:
                    with self._lock_for(entry.name):
                        meta = self._load_meta(entry.name)
                        sh = meta.get("share")
                        if not isinstance(sh, dict):
                            continue
                        remote = by_remote.get(sh.get("remoteId"))
                        if not remote:
                            continue
                        changed = False
                        for key in ("views", "lastViewedAt", "maxPercent"):
                            if key in remote and sh.get(key) != remote[key]:
                                sh[key] = remote[key]
                                changed = True
                        if changed:
                            self._save_meta(entry.name, meta)
                except StudioError:
                    continue
        return {"videos": videos}

    # -- Scripts API --

    def _spec_path(self, script_id: str) -> Optional[Path]:
        if not is_valid_id(script_id) or self.specs_dir is None or not self.specs_dir.is_dir():
            return None
        cand = (self.specs_dir / f"{script_id}.json").resolve()
        if cand.parent != self.specs_dir.resolve() or not cand.is_file():
            return None
        return cand

    def _mine_script_path(self, script_id: str) -> Path:
        if not is_valid_id(script_id):
            raise StudioError("Invalid script ID.", status=400)
        cand = (self.scripts_dir / f"{script_id}.json").resolve()
        if cand.parent != self.scripts_dir.resolve():
            raise StudioError("Invalid script ID.", status=400)
        return cand

    def _read_youtube_script(self, script_id: str, path: Path) -> Dict[str, Any]:
        spec = json.loads(path.read_text(encoding="utf-8"))
        sections: List[Dict[str, str]] = []
        for idx, sl in enumerate(spec.get("slides") or [], 1):
            text = clean_say(sl.get("say", ""))
            heading = str(sl.get("kicker") or sl.get("title") or "").strip()
            if text or heading:
                sections.append({"heading": heading, "text": text})
        return {
            "id": script_id,
            "title": str(spec.get("title") or script_id),
            "source": "youtube",
            "sections": sections,
            "words": count_words_in_sections(sections),
        }

    def _read_mine_script(self, script_id: str, path: Path) -> Dict[str, Any]:
        data = json.loads(path.read_text(encoding="utf-8"))
        text = str(data.get("text") or "")
        sections = parse_script_sections(text)
        return {
            "id": script_id,
            "title": str(data.get("title") or script_id),
            "source": "mine",
            "sections": sections,
            "text": text,
            "words": count_words_in_sections(sections),
        }

    def list_scripts(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        if self.specs_dir is not None and self.specs_dir.is_dir():
            for p in sorted(self.specs_dir.glob("*.json")):
                sid = p.stem
                if not is_valid_id(sid):
                    continue
                try:
                    item = self._read_youtube_script(sid, p)
                    out.append({
                        "id": item["id"],
                        "title": item["title"],
                        "source": "youtube",
                        "words": item["words"],
                    })
                except (OSError, ValueError):
                    continue
        if self.scripts_dir.is_dir():
            for p in sorted(self.scripts_dir.glob("*.json")):
                sid = p.stem
                if not is_valid_id(sid):
                    continue
                try:
                    item = self._read_mine_script(sid, p)
                    out.append({
                        "id": item["id"],
                        "title": item["title"],
                        "source": "mine",
                        "words": item["words"],
                    })
                except (OSError, ValueError):
                    continue
        rank = {x["id"]: i for i, x in enumerate(CONFIG["scriptOrder"])}
        notes = {x["id"]: x["note"] for x in CONFIG["scriptOrder"] if x["note"]}
        for item in out:
            if item["id"] in notes:
                item["note"] = notes[item["id"]]
        out.sort(key=lambda x: rank.get(x["id"], len(rank)))  # stable: the rest stay in name order
        return out

    def get_script(self, script_id: str) -> Dict[str, Any]:
        if not is_valid_id(script_id):
            raise StudioError("Invalid script ID.", status=400)
        mine = self._mine_script_path(script_id)
        if mine.is_file():
            try:
                item = self._read_mine_script(script_id, mine)
                return {
                    "id": item["id"],
                    "title": item["title"],
                    "source": "mine",
                    "sections": item["sections"],
                    "text": item["text"],
                }
            except (OSError, ValueError) as err:
                raise StudioError("Could not read script.", status=500) from err

        yt = self._spec_path(script_id)
        if yt is not None:
            try:
                item = self._read_youtube_script(script_id, yt)
                return {
                    "id": item["id"],
                    "title": item["title"],
                    "source": "youtube",
                    "sections": item["sections"],
                }
            except (OSError, ValueError) as err:
                raise StudioError("Could not read script.", status=500) from err

        raise StudioError("Script not found.", status=404)

    def create_script(self, body: Dict[str, Any]) -> Dict[str, Any]:
        title = str(body.get("title") or "").strip()[:200]
        if not title:
            raise StudioError("Give your script a title.", status=400)
        text = str(body.get("text") or "")
        sid = f"mine-{slugify(title, 30)}-{secrets.token_hex(3)}"
        path = self._mine_script_path(sid)
        now = utc_now_iso()
        atomic_write_json(path, {
            "id": sid,
            "title": title,
            "text": text,
            "createdAt": now,
            "updatedAt": now,
        })
        return self.get_script(sid)

    def update_script(self, script_id: str, body: Dict[str, Any]) -> Dict[str, Any]:
        if not is_valid_id(script_id):
            raise StudioError("Invalid script ID.", status=400)
        if self._spec_path(script_id) is not None:
            raise StudioError("YouTube scripts cannot be edited here.", status=403)
        path = self._mine_script_path(script_id)
        if not path.is_file():
            raise StudioError("Script not found.", status=404)
        title = str(body.get("title") or "").strip()[:200]
        if not title:
            raise StudioError("Give your script a title.", status=400)
        text = str(body.get("text") or "")
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            existing = {}
        atomic_write_json(path, {
            "id": script_id,
            "title": title,
            "text": text,
            "createdAt": existing.get("createdAt") or utc_now_iso(),
            "updatedAt": utc_now_iso(),
        })
        return self.get_script(script_id)

    def delete_script(self, script_id: str) -> Dict[str, Any]:
        if not is_valid_id(script_id):
            raise StudioError("Invalid script ID.", status=400)
        if self._spec_path(script_id) is not None:
            raise StudioError("YouTube scripts cannot be deleted.", status=403)
        path = self._mine_script_path(script_id)
        if not path.is_file():
            raise StudioError("Script not found.", status=404)
        self.deleted_dir.mkdir(parents=True, exist_ok=True)
        dest = self.deleted_dir / f"script-{script_id}-{secrets.token_hex(3)}.json"
        shutil.move(str(path), str(dest))
        return {"ok": True, "id": script_id}


# ---------------------------------------------------------------------------
# HTTP Server & Handler
# ---------------------------------------------------------------------------

class CountingReader:
    """Remembers how much of a request body has been read."""

    def __init__(self, raw: Any) -> None:
        self.raw = raw
        self.count = 0

    def read(self, size: int) -> bytes:
        data = self.raw.read(size)
        self.count += len(data)
        return data


class StudioHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    # Windows: never, or a second server could share the port. Mac and Linux: yes. There it only means a restart after a
    # crash does not wait for old connections to time out; two live servers still cannot share the port.
    allow_reuse_address = os.name != "nt"

    def __init__(
        self,
        server_address: Tuple[str, int],
        manager: StudioManager,
        static_root: Optional[Path],
    ) -> None:
        self.manager = manager
        self.static_root = static_root.resolve() if static_root else None
        super().__init__(server_address, StudioRequestHandler)
        self.bound_port = self.server_address[1]
        self.allowed_hosts = {
            f"localhost:{self.bound_port}",
            f"127.0.0.1:{self.bound_port}",
        }
        self.allowed_origins = {
            f"http://localhost:{self.bound_port}",
            f"http://127.0.0.1:{self.bound_port}",
        }


class StudioRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: StudioHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        # The default message includes the URL, which can contain a client name.
        logger.info("%s - %s", self.client_address[0], getattr(self, "command", "request"))

    def end_headers(self) -> None:
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def _send_json(self, status: int, data: Any, close: bool = False) -> None:
        self._send_text(status, json.dumps(data, ensure_ascii=False), "application/json", close=close)

    def _send_text(self, status: int, text: str, ctype: str, close: bool = False) -> None:
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", f"{ctype}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_error_json(self, status: int, message: str, extra: Optional[Dict[str, Any]] = None) -> None:
        payload: Dict[str, Any] = {"error": message}
        if extra:
            payload.update(extra)
        self._send_json(status, payload, close=True)

    def _check_security(self, method: str) -> bool:
        # 1. Host header check (DNS rebinding protection) on ALL requests
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in self.server.allowed_hosts:
            self._send_error_json(403, "Blocked: invalid host.")
            return False

        # Some browser requests, including embedded media, carry no Origin.
        if self.headers.get("Sec-Fetch-Site") not in (None, "none", "same-origin"):
            self._send_error_json(403, "Open Studio directly on this computer.")
            return False

        # 2. Origin check whenever Origin is present
        origin = self.headers.get("Origin")
        if origin is not None:
            if origin.strip().lower() not in self.server.allowed_origins:
                self._send_error_json(403, "Blocked: requests from other sites are not allowed.")
                return False

        # 3. Every non-GET/HEAD request requires X-Studio: 1
        if method not in ("GET", "HEAD"):
            if (self.headers.get("X-Studio") or "").strip() != "1":
                self._send_error_json(403, "Missing required security header.")
                return False

        return True

    def _read_json_body(self, optional: bool = False) -> Dict[str, Any]:
        cl_raw = self.headers.get("Content-Length")
        if not cl_raw:
            if optional:
                return {}
            raise StudioError("Request body is missing.", status=400)
        try:
            length = int(cl_raw)
        except ValueError as err:
            raise StudioError("Invalid Content-Length.", status=400) from err
        if length < 0 or length > MAX_JSON_BODY:
            raise StudioError("Request body is too large.", status=413)
        if length == 0:
            if optional:
                return {}
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as err:
            raise StudioError("Request body must be valid JSON.", status=400) from err
        if not isinstance(data, dict):
            raise StudioError("Request body must be a JSON object.", status=400)
        return data

    def _dispatch(self, method: str) -> None:
        if not self._check_security(method):
            return

        if method == "OPTIONS":
            self._send_error_json(405, "Method not allowed.")
            return

        parsed = urlparse(self.path)
        raw_path = parsed.path

        # Reject null bytes, backslashes, or encoded traversal attempts early
        decoded_path = unquote(raw_path)
        if "\x00" in decoded_path or "\\" in decoded_path or "\\" in raw_path:
            self._send_error_json(400, "Invalid path.")
            return
        if any(seg == ".." for seg in decoded_path.split("/")):
            self._send_error_json(403, "Path traversal is not allowed.")
            return

        try:
            if raw_path.startswith("/api/"):
                self._handle_api(method, decoded_path, parse_qs(parsed.query))
            elif raw_path.startswith("/media/"):
                if method not in ("GET", "HEAD"):
                    self._send_error_json(405, "Method not allowed.")
                    return
                self._handle_media(decoded_path, head_only=(method == "HEAD"))
            else:
                if method not in ("GET", "HEAD"):
                    self._send_error_json(405, "Method not allowed.")
                    return
                self._handle_static(decoded_path, head_only=(method == "HEAD"))
        except StudioError as err:
            self._send_error_json(err.status, str(err), extra=err.extra)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as err:
            if isinstance(err, OSError) and err.errno == errno.ENOSPC:
                self._send_error_json(507, "The disk is full. Free some space and keep this window open.")
                return
            logger.exception("Unhandled request error: %s", err)
            try:
                self._send_error_json(500, "Something went wrong on the local Studio server.")
            except OSError:
                pass

    def _handle_api(self, method: str, path: str, qs: Dict[str, List[str]]) -> None:
        mgr = self.server.manager

        # GET /api/health
        if path == "/api/health" and method in ("GET", "HEAD"):
            self._send_json(200, {
                "ok": True,
                "app": APP_ID,
                "version": VERSION,
                "ffmpeg": mgr.media.available,
                "connected": mgr.site.connected,
                "home": str(mgr.home_dir),
            })
            return

        # Safe settings for the pages. Both load before the first paint, so nothing flashes.
        if path == "/api/config.js" and method in ("GET", "HEAD"):
            data = json.dumps(studio_config.public(), ensure_ascii=False).replace("<", "\\u003c")
            self._send_text(200, f"window.STUDIO={data};\n", "application/javascript")
            return
        if path == "/api/theme.css" and method in ("GET", "HEAD"):
            self._send_text(200, studio_config.theme_css(), "text/css")
            return

        # GET /api/online
        if path == "/api/online" and method == "GET":
            self._send_json(200, mgr.list_online())
            return

        # /api/recordings
        if path == "/api/recordings":
            if method == "GET":
                self._send_json(200, mgr.list_recordings())
                return
            if method == "POST":
                body = self._read_json_body()
                self._send_json(201, mgr.create_recording(body))
                return
            self._send_error_json(405, "Method not allowed.")
            return

        # /api/recordings/:id and sub-routes
        m = re.match(r"^/api/recordings/([^/]+)(?:/(.*))?$", path)
        if m:
            rec_id = m.group(1)
            sub = m.group(2) or ""
            if not is_valid_id(rec_id):
                raise StudioError("Invalid recording ID.", status=400)

            if not sub:
                if method == "GET":
                    self._send_json(200, mgr.get_recording(rec_id))
                    return
                if method == "PATCH":
                    self._send_json(200, mgr.patch_recording(rec_id, self._read_json_body()))
                    return
                if method == "DELETE":
                    self._read_json_body(optional=True)  # an unread body would spoil the next request on this connection
                    self._send_json(200, mgr.delete_recording(rec_id))
                    return
                self._send_error_json(405, "Method not allowed.")
                return

            if method != "POST":
                self._send_error_json(405, "Method not allowed.")
                return

            if sub == "chunk":
                seq_vals = qs.get("seq")
                if not seq_vals:
                    raise StudioError("Missing seq parameter.", status=400)
                try:
                    seq = int(seq_vals[0])
                except ValueError as err:
                    raise StudioError("Invalid seq parameter.", status=400) from err
                cl_raw = self.headers.get("Content-Length")
                if cl_raw is None:
                    raise StudioError("Content-Length header is required for chunks.", status=411)
                try:
                    cl = int(cl_raw)
                except ValueError as err:
                    raise StudioError("Invalid Content-Length.", status=400) from err
                body = CountingReader(self.rfile)
                try:
                    self._send_json(200, mgr.append_chunk(rec_id, seq, body, cl))
                except (StudioError, OSError):
                    # Take in the rest before saying no. Hanging up on unread data resets the connection, and the
                    # page then never hears that this recording is closed and has to be sent again.
                    if 0 <= cl <= MAX_CHUNK_BYTES:
                        mgr._drain_stream(body, cl - body.count)
                    raise
                return

            if sub == "finish":
                body = self._read_json_body(optional=True)
                dur_raw = body.get("durationMs")
                dur_ms: Optional[int] = None
                if dur_raw is not None:
                    try:
                        dur_ms = int(round(float(dur_raw)))
                    except (TypeError, ValueError) as err:
                        raise StudioError("Invalid durationMs.", status=400) from err
                # "Redo this paragraph" moments in a teleprompter take, in milliseconds
                raw_marks = body.get("markers")
                marks = sorted(
                    int(x) for x in (raw_marks if isinstance(raw_marks, list) else [])[:500]
                    if isinstance(x, (int, float)) and not isinstance(x, bool) and 0 <= x < 1e9
                )
                self._send_json(200, mgr.finish_recording(rec_id, dur_ms, markers=marks, interrupted=body.get("interrupted") is True))
                return

            if sub == "keep":
                body = self._read_json_body(optional=True)
                self._send_json(200, mgr.keep_take(rec_id, body))
                return

            if sub == "trim":
                body = self._read_json_body()
                self._send_json(200, mgr.trim_recording(rec_id, body))
                return

            if sub == "untrim":
                body = self._read_json_body(optional=True)
                self._send_json(200, mgr.untrim_recording(rec_id, body.get("revision")))
                return

            if sub == "share":
                body = self._read_json_body(optional=True)
                self._send_json(200, mgr.share_recording(rec_id, body))
                return

            if sub == "share/settings":
                self._send_json(200, mgr.update_share_settings(rec_id, self._read_json_body()))
                return

            if sub == "share/off":
                self._read_json_body(optional=True)
                self._send_json(200, mgr.set_share_enabled(rec_id, False))
                return

            if sub == "share/on":
                self._read_json_body(optional=True)
                self._send_json(200, mgr.set_share_enabled(rec_id, True))
                return

            if sub == "reveal":
                self._read_json_body(optional=True)
                self._send_json(200, mgr.reveal_recording(rec_id))
                return

            self._send_error_json(404, "Endpoint not found.")
            return

        # /api/scripts
        if path == "/api/scripts":
            if method == "GET":
                self._send_json(200, mgr.list_scripts())
                return
            if method == "POST":
                body = self._read_json_body()
                self._send_json(201, mgr.create_script(body))
                return
            self._send_error_json(405, "Method not allowed.")
            return

        m_sc = re.match(r"^/api/scripts/([^/]+)$", path)
        if m_sc:
            sid = m_sc.group(1)
            if method == "GET":
                self._send_json(200, mgr.get_script(sid))
                return
            if method == "PUT":
                self._send_json(200, mgr.update_script(sid, self._read_json_body()))
                return
            if method == "DELETE":
                self._read_json_body(optional=True)
                self._send_json(200, mgr.delete_script(sid))
                return
            self._send_error_json(405, "Method not allowed.")
            return

        self._send_error_json(404, "API route not found.")

    def _handle_media(self, path: str, head_only: bool = False) -> None:
        m = re.match(r"^/media/([^/]+)/(video\.mp4|poster\.jpg)$", path)
        if not m:
            self._send_error_json(404, "Media file not found.")
            return
        rec_id, filename = m.group(1), m.group(2)
        if not is_valid_id(rec_id) or rec_id in ("Deleted", "scripts"):
            self._send_error_json(400, "Invalid recording ID.")
            return
        rec_dir = (self.server.manager.home_dir / rec_id).resolve()
        if rec_dir.parent != self.server.manager.home_dir.resolve():
            self._send_error_json(403, "Forbidden.")
            return
        file_path = (rec_dir / filename).resolve()
        if file_path.parent != rec_dir or not file_path.is_file():
            self._send_error_json(404, "Media file not found.")
            return

        ctype = "video/mp4" if filename == "video.mp4" else "image/jpeg"
        self._serve_file_with_range(file_path, ctype, cache_control="no-store", head_only=head_only)

    def _handle_static(self, path: str, head_only: bool = False) -> None:
        rel = path.lstrip("/")
        # Disallow hidden files/directories and Windows drive-letter paths
        parts = [p for p in rel.split("/") if p]
        if any(p.startswith(".") or ":" in p for p in parts):
            self._send_error_json(404, "File not found.")
            return

        if not parts:
            self.send_response(302)
            self.send_header("Location", "/studio/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        # The pages live at /studio/ whatever this folder is called on disk.
        if parts[0] == "studio":
            root, rel = STUDIO_DIR, "/".join(parts[1:])
            if parts[-1].lower() in PRIVATE_FILES:
                self._send_error_json(404, "File not found.")
                return
        elif self.server.static_root is not None:
            root = self.server.static_root
        else:
            self._send_error_json(404, "File not found.")
            return

        target = (root / rel).resolve()
        try:
            target.relative_to(root)
        except ValueError:
            self._send_error_json(403, "Forbidden.")
            return

        if target.is_dir():
            index_file = target / "index.html"
            if not index_file.is_file():
                # Never expose directory listings
                self._send_error_json(404, "File not found.")
                return
            if not path.endswith("/"):
                self.send_response(301)
                self.send_header("Location", path + "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            target = index_file

        # The optional static root may also contain the Studio folder or
        # a custom settings file. Check the final path, including aliases.
        private = (
            STUDIO_DIR / studio_config.CONFIG_NAME,
            Path(os.environ.get("STUDIO_CONFIG") or STUDIO_DIR / studio_config.CONFIG_NAME).expanduser(),
            Path(studio_env("ENV") or CONFIG["secretFile"]).expanduser(),
        )
        if target in (p.resolve() for p in private) or not target.is_file():
            self._send_error_json(404, "File not found.")
            return

        ext = target.suffix.lower()
        ctype = EXTRA_MIME_TYPES.get(ext) or mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/javascript":
            ctype_hdr = f"{ctype}; charset=utf-8"
        else:
            ctype_hdr = ctype
        cache_ctrl = "no-store" if ext in NO_STORE_EXTS else "no-cache"
        self._serve_file_with_range(target, ctype_hdr, cache_control=cache_ctrl, head_only=head_only)

    def _serve_file_with_range(
        self,
        file_path: Path,
        content_type: str,
        cache_control: str,
        head_only: bool = False,
    ) -> None:
        total = file_path.stat().st_size
        range_hdr = self.headers.get("Range")

        start = 0
        end = total - 1
        status = 200

        if range_hdr:
            parsed_range = self._parse_range(range_hdr, total)
            if parsed_range is None:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{total}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            start, end = parsed_range
            status = 206

        length = max(0, end - start + 1) if total > 0 else 0
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self.send_header("Content-Length", str(length))
        self.end_headers()

        if head_only or length == 0:
            return

        with open(file_path, "rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                buf = fh.read(min(65536, remaining))
                if not buf:
                    break
                self.wfile.write(buf)
                remaining -= len(buf)

    @staticmethod
    def _parse_range(header: str, total: int) -> Optional[Tuple[int, int]]:
        if total <= 0:
            return None
        m = re.match(r"^\s*bytes=(\d*)-(\d*)\s*$", header)
        if not m:
            return None
        s_str, e_str = m.group(1), m.group(2)
        if not s_str and not e_str:
            return None
        if not s_str:
            # Suffix range: bytes=-N
            suffix = int(e_str)
            if suffix <= 0:
                return None
            start = max(0, total - suffix)
            end = total - 1
        else:
            start = int(s_str)
            if start >= total:
                return None
            end = int(e_str) if e_str else total - 1
            if end < start:
                return None
            end = min(end, total - 1)
        return start, end

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self._dispatch("OPTIONS")


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------

def create_server(
    port: int = DEFAULT_PORT,
    home_dir: Optional[Path] = None,
    static_root: Optional[Path] = None,
    specs_dir: Optional[Path] = None,
) -> StudioHTTPServer:
    secret, site_url = load_sharing()
    setup_logging(secret_getter=lambda: secret)

    home = home_dir or studio_config.home_dir()
    ffmpeg, ffprobe = find_media_tools()
    media = MediaProcessor(ffmpeg, ffprobe)
    site = SiteClient(site_url, secret)
    manager = StudioManager(
        home_dir=home,
        specs_dir=specs_dir or studio_config.folder("scriptsFolder"),
        media=media,
        site=site,
    )
    # A second launch must not recover a live recording or resume its uploads.
    srv = StudioHTTPServer((DEFAULT_HOST, port), manager, static_root or studio_config.folder("staticRoot"))
    try:
        manager.startup_tasks()
    except Exception:
        srv.server_close()
        raise
    return srv


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=f"{APP_NAME} local server")
    parser.add_argument(
        "--port",
        type=int,
        default=int(studio_env("PORT", str(DEFAULT_PORT))),
        help=f"Port on 127.0.0.1 (default: {DEFAULT_PORT}; override for tests only)",
    )
    args = parser.parse_args(argv)

    try:
        srv = create_server(port=args.port)
    except OSError as err:
        sys.stderr.write(f"Could not start {APP_NAME} on {DEFAULT_HOST}:{args.port}: {err}\n")
        return 98  # Distinct exit code for bind failure

    def _handle_sig(signum, _frame):
        logger.info("Shutting down (signal %s)...", signum)
        srv.manager.shutdown()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _handle_sig)
        except (ValueError, OSError):
            pass

    logger.info(
        "%s v%s listening on http://%s:%d (home=%s, ffmpeg=%s, connected=%s)",
        APP_NAME,
        VERSION,
        DEFAULT_HOST,
        srv.bound_port,
        srv.manager.home_dir,
        srv.manager.media.available,
        srv.manager.site.connected,
    )
    try:
        srv.serve_forever()
    finally:
        srv.manager.shutdown()
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
