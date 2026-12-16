"""Where main.py and replay.py find the server and the API key."""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlsplit

# Not localhost: the server listens on IPv4 only by default, and Windows tries localhost as ::1 first, which
# adds about 2 seconds to every request.
DEFAULT_BASE_URL = "http://127.0.0.1:4000"
ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"


def load_root_env(path: Path = ROOT_ENV) -> None:
    """Reads KEY=VALUE lines from the repository's root .env, where the main README has you put
    REINCARN8_API_KEY. Variables already set in the shell win."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.removeprefix("export ").strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        os.environ.setdefault(key, value)


def base_url() -> str:
    return (os.environ.get("REINCARN8_BASE_URL", "").strip() or DEFAULT_BASE_URL).rstrip("/")


def viewer_url() -> str:
    """The web UI's address: the server's, but always localhost rather than 127.0.0.1. A browser keeps
    the viewer's API key for each of those separately, and the READMEs open it at localhost."""
    url = urlsplit(base_url())
    if url.hostname != "127.0.0.1":
        return base_url()
    port = "" if url.port is None else f":{url.port}"
    return url._replace(netloc=f"localhost{port}").geturl()


def api_key() -> str:
    return os.environ.get("REINCARN8_API_KEY", "").strip()
