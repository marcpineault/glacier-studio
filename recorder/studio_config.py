#!/usr/bin/env python3
"""Settings for Studio, read from one small file: ``studio.config.json``.

The file sits beside this module and every value in it is optional. Without
the file, Studio runs with the neutral defaults below. ``STUDIO_CONFIG`` can
point to a different file.

Secrets never belong in this file. The sharing secret is read from the
environment or from the separate file named by ``secretFile``.

Standard library only. Python 3.9+ compatible.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Dict, Optional

STUDIO_DIR = Path(__file__).resolve().parent
CONFIG_NAME = "studio.config.json"

DEFAULTS: Dict[str, Any] = {
    # What people see
    "appName": "Studio",
    "appId": "studio",
    "mark": None,                 # an .svg or .png inside this folder; None uses the built-in mark
    "icon": "studio.ico",         # Windows shortcut icon, inside this folder
    "colors": {
        "base": "#1B1F2A",        # the dark page colour
        "ink": "#F1F3F8",         # text on the page colour
        "accent": "#8CB4FF",      # the one main action
    },
    # Where files go
    "homeFolder": "Studio",       # folder name inside Videos (Windows) or Movies (Mac)
    "keepFolder": None,           # where Keep saves a take; None = "Kept takes" in the home folder
    "takeFileName": "{title} {time}.mp4",   # {script}, {title}, {time}
    # Teleprompter
    "scriptsFolder": None,        # optional folder of script .json files, shown read-only
    "scriptsLabel": "Shared scripts",
    "scriptOrder": [],            # [{"id": "...", "note": "..."}], shown first and in this order
    "editNote": None,             # one line shown after Keep; {script} is filled in
    # Sharing
    "shareServer": None,          # https address of the sharing server; None = sharing is off
    "secretFile": "~/.config/studio.env",
    "bookingLabel": None,         # text of the optional button under a shared video; None hides the choice
    "shareHelp": "The README explains how to connect a sharing server.",
    # Running
    "staticRoot": None,           # serve one more folder at "/", next to the Studio pages
    "envPrefix": None,            # an extra prefix for the environment variables, besides STUDIO_
}

_COLOR = re.compile(r"^#[0-9A-Fa-f]{6}$")
_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _./-]*$")
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,60}$")
_TEXT = ("appName", "homeFolder", "keepFolder", "takeFileName", "scriptsFolder", "scriptsLabel", "editNote",
         "shareServer", "secretFile", "bookingLabel", "shareHelp", "staticRoot", "envPrefix")


def _clean(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Defaults plus every usable value from the file. A bad value is skipped, never fatal."""
    out = json.loads(json.dumps(DEFAULTS))
    for key in _TEXT:
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val.strip()[:300]
    if isinstance(raw.get("appId"), str) and _ID.match(raw["appId"]):
        out["appId"] = raw["appId"]
    for key in ("mark", "icon"):
        val = raw.get(key)
        if isinstance(val, str) and _FILE.match(val) and ".." not in val:
            out[key] = val
    colors = raw.get("colors")
    if isinstance(colors, dict):
        for key in out["colors"]:
            val = colors.get(key)
            if isinstance(val, str) and _COLOR.match(val):
                out["colors"][key] = val
    order = raw.get("scriptOrder")
    if isinstance(order, list):
        out["scriptOrder"] = [
            {"id": str(x["id"]), "note": str(x.get("note") or "")[:80]}
            for x in order if isinstance(x, dict) and x.get("id")
        ]
    out["homeFolder"] = re.sub(r'[<>:"/\\|?*]+', " ", out["homeFolder"]).strip(" .") or DEFAULTS["homeFolder"]
    if out["shareServer"]:
        out["shareServer"] = out["shareServer"].rstrip("/")
    return out


def load(path: Optional[Path] = None) -> Dict[str, Any]:
    if path is None:
        override = os.environ.get("STUDIO_CONFIG", "").strip()
        path = Path(override).expanduser() if override else STUDIO_DIR / CONFIG_NAME
    raw: Any = {}
    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as err:
            sys.stderr.write(f"Ignoring {path.name}: {err}\n")
    return _clean(raw if isinstance(raw, dict) else {})


CONFIG = load()


def env(name: str, default: str = "") -> str:
    """STUDIO_<name>, or <envPrefix><name> when the config file sets a prefix."""
    val = os.environ.get("STUDIO_" + name)
    if val is None and CONFIG["envPrefix"]:
        val = os.environ.get(CONFIG["envPrefix"] + name)
    return (val if val is not None else default).strip()


def home_dir() -> Path:
    override = env("HOME")
    if override:
        return Path(override).expanduser()
    videos = Path.home() / ("Videos" if sys.platform == "win32" else "Movies" if sys.platform == "darwin" else "Videos")
    return videos / CONFIG["homeFolder"]


def keep_dir(home: Path) -> Path:
    override = env("DOWNLOADS")
    if override:
        return Path(override).expanduser()
    if CONFIG["keepFolder"]:
        return Path(CONFIG["keepFolder"]).expanduser()
    return home / "Kept takes"


def folder(key: str) -> Optional[Path]:
    """A folder setting; relative paths start at the Studio folder."""
    val = CONFIG[key]
    if not val:
        return None
    p = Path(val).expanduser()
    return p if p.is_absolute() else (STUDIO_DIR / p).resolve()


def public() -> Dict[str, Any]:
    """The values the pages may see. No secret, no server address, no file paths."""
    return {
        "appName": CONFIG["appName"],
        "mark": CONFIG["mark"],
        "scriptsLabel": CONFIG["scriptsLabel"],
        "bookingLabel": CONFIG["bookingLabel"],
        "shareHelp": CONFIG["shareHelp"],
        "editNote": CONFIG["editNote"],
    }


def theme_css() -> str:
    c = CONFIG["colors"]
    return ":root{--base:%s;--ink:%s;--accent:%s}\n" % (c["base"], c["ink"], c["accent"])
