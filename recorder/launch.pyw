#!/usr/bin/env python3
"""Studio launcher (no console window via pythonw.exe).

1. Checks whether Studio is already healthy on 127.0.0.1:8123.
2. If another program occupies port 8123, reports it plainly and never kills it.
3. Otherwise starts server.py hidden in the background and waits until healthy.
4. Opens Chrome in app mode at http://localhost:8123/studio/.

Standard library only. Python 3.9+ compatible.
"""
from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
from typing import Optional, Tuple
import webbrowser

STUDIO_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(STUDIO_DIR))
import studio_config  # noqa: E402
from studio_config import CONFIG, env as studio_env  # noqa: E402

HOST = "127.0.0.1"
DEFAULT_PORT = 8123
APP_ID = CONFIG["appId"]
APP_NAME = CONFIG["appName"]
SERVER_SCRIPT = STUDIO_DIR / "server.py"


def get_port() -> int:
    raw = studio_env("PORT")
    if raw:
        try:
            return int(raw)
        except ValueError:
            pass
    return DEFAULT_PORT


def get_log_path() -> Path:
    home = studio_config.home_dir()
    home.mkdir(parents=True, exist_ok=True)
    return home / "server.log"


def show_error(title: str, message: str) -> None:
    if studio_env("NO_GUI"):
        sys.stderr.write(f"{title}: {message}\n")
        return
    if sys.platform == "win32":
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(0, message, title, 0x10)
            return
        except Exception:
            pass
    sys.stderr.write(f"{title}: {message}\n")


def _is_port_free(port: int) -> bool:
    """Return True if nothing is bound to 127.0.0.1:<port> (instant, no SYN wait)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((HOST, port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def probe_port(port: int, timeout: float = 2.5, check_bind: bool = True) -> Tuple[str, str]:
    """Check what is on 127.0.0.1:<port>.

    Returns one of:
      ("healthy", "")        -- Studio server is up and healthy
      ("free", "")           -- Nothing is listening on the port
      ("foreign", reason)    -- Another program is listening on the port
    """
    if check_bind and _is_port_free(port):
        return ("free", "")

    conn = http.client.HTTPConnection(HOST, port, timeout=timeout)
    try:
        conn.request("GET", "/api/health", headers={"Host": f"{HOST}:{port}"})
        resp = conn.getresponse()
        body = resp.read(8192)
        if resp.status == 200:
            try:
                data = json.loads(body.decode("utf-8"))
                if isinstance(data, dict) and data.get("ok") is True and data.get("app") == APP_ID:
                    return ("healthy", "")
            except ValueError:
                pass
        return ("foreign", f"HTTP {resp.status} from another program")
    except ConnectionRefusedError:
        return ("free", "")
    except socket.timeout:
        return ("foreign", f"another program is not responding as {APP_NAME}")
    except OSError as err:
        err_no = getattr(err, "errno", None)
        win_err = getattr(err, "winerror", None)
        if err_no in (61, 111, 10061) or win_err == 10061:
            return ("free", "")
        return ("foreign", str(err))
    except http.client.HTTPException:
        return ("foreign", "non-HTTP program is listening on the port")
    finally:
        try:
            conn.close()
        except Exception:
            pass


def find_pythonw() -> str:
    exe = Path(sys.executable)
    if sys.platform == "win32":
        if exe.name.lower() == "pythonw.exe":
            return str(exe)
        cand = exe.parent / "pythonw.exe"
        if cand.is_file():
            return str(cand)
        found = shutil.which("pythonw")
        if found:
            return found
    return str(exe)


def start_server_hidden(port: int) -> subprocess.Popen:
    py = find_pythonw()
    cmd = [py, str(SERVER_SCRIPT)]
    if port != DEFAULT_PORT:
        cmd += ["--port", str(port)]

    log_path = get_log_path()
    log_fh = open(log_path, "ab")
    kw = {
        "cwd": str(STUDIO_DIR),
        "stdin": subprocess.DEVNULL,
        "stdout": log_fh,
        "stderr": log_fh,
        "close_fds": True,
    }
    if sys.platform == "win32":
        create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        detached = getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
        new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        kw["creationflags"] = create_no_window | detached | new_group
    else:
        kw["start_new_session"] = True

    try:
        proc = subprocess.Popen(cmd, **kw)
    finally:
        log_fh.close()
    return proc


def find_chrome() -> Optional[str]:
    if sys.platform == "win32":
        candidates = [
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
        ]
        for cand in candidates:
            if cand.is_file():
                return str(cand)
        for name in ("chrome", "msedge"):
            found = shutil.which(name)
            if found:
                return found
    elif sys.platform == "darwin":
        mac_chrome = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        if mac_chrome.is_file():
            return str(mac_chrome)
    else:
        for name in ("google-chrome", "chromium", "chromium-browser"):
            found = shutil.which(name)
            if found:
                return found
    return None


def open_studio_window(port: int) -> None:
    if studio_env("NO_BROWSER"):
        return
    url = f"http://localhost:{port}/studio/"
    chrome = find_chrome()
    if chrome:
        kw = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if sys.platform == "win32":
            kw["creationflags"] = getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
        subprocess.Popen([chrome, f"--app={url}"], **kw)
    else:
        webbrowser.open(url)


def launch(port: Optional[int] = None) -> int:
    target_port = port if port is not None else get_port()
    state, detail = probe_port(target_port)

    if state == "foreign":
        show_error(
            APP_NAME,
            f"Another program is already using port {target_port} on this computer ({detail}).\n\n"
            f"{APP_NAME} will not close that program. Close it first, then open {APP_NAME} again.",
        )
        return 2

    if state == "free":
        if not SERVER_SCRIPT.is_file():
            show_error(APP_NAME, f"Could not find the Studio server file:\n{SERVER_SCRIPT}")
            return 1
        try:
            proc = start_server_hidden(target_port)
        except OSError as err:
            show_error(APP_NAME, f"Could not start the {APP_NAME} server:\n{err}")
            return 1

        deadline = time.monotonic() + 10.0
        ready = False
        while time.monotonic() < deadline:
            rc = proc.poll()
            if rc is not None:
                if rc == 98:
                    show_error(
                        APP_NAME,
                        f"Another program took port {target_port} while {APP_NAME} was starting.\n\n"
                        f"Close that program first, then open {APP_NAME} again.",
                    )
                    return 2
                show_error(
                    APP_NAME,
                    f"The {APP_NAME} server stopped unexpectedly (code {rc}).\n"
                    f"Check the log file at:\n{get_log_path()}",
                )
                return 1
            st, _ = probe_port(target_port, timeout=1.0, check_bind=False)
            if st == "healthy":
                ready = True
                break
            time.sleep(0.15)

        if not ready:
            show_error(
                APP_NAME,
                f"{APP_NAME} took too long to start on port {target_port}.\n"
                f"Check the log file at:\n{get_log_path()}",
            )
            return 1

    open_studio_window(target_port)
    return 0


if __name__ == "__main__":
    raise SystemExit(launch())
