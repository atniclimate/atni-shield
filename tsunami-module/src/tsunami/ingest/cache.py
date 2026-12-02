"""Disk cache of raw responses, with a replay mode that never touches the network.

Each response is stored under a stable key (a file name such as
"usgs_detail_us6000uee5.json") with a sidecar "<key>.meta.json" holding
source_url and retrieved_at. Only the last good copy per key is kept, so an
adapter can serve it when a later fetch fails. With history=True a dated copy
is also kept under history/ whenever the content changes (used for bulletins).

Replay mode: fetch() reads the stored copy from the cache root, then from the
replay directories (fixtures/replay and its subfolders), and never opens a
connection.

Only HTTP GET is used. Nothing is ever sent anywhere else.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from dataclasses import dataclass
from pathlib import Path

from .. import paths
from .common import iso_z, parse_iso, utc_now

DEFAULT_USER_AGENT = "ATNI-SHIELD-tsunami-module/0.1"
DEFAULT_TIMEOUT_S = 20.0

_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def user_agent() -> str:
    """Descriptive User-Agent. Contact info comes only from TSUNAMI_CONTACT."""
    contact = (os.environ.get("TSUNAMI_CONTACT") or "").strip()
    if contact:
        return "%s (%s)" % (DEFAULT_USER_AGENT, contact)
    return DEFAULT_USER_AGENT


@dataclass
class Entry:
    """Result of Cache.fetch or Cache.load.

    text, source_url, retrieved_at describe the stored last good copy (None
    when there is none). fresh is True when this call obtained the copy (a
    successful live fetch, or a replay read). error describes why this call's
    fetch failed, or None.
    """
    key: str
    text: str | None = None
    source_url: str | None = None
    retrieved_at: str | None = None
    fresh: bool = False
    error: str | None = None
    http_status: int | None = None
    requested_url: str | None = None

    @property
    def has_data(self) -> bool:
        return self.text is not None


HARD_DEADLINE_EXTRA_S = 10.0


def _default_transport(url: str, headers: dict, timeout: float):
    """HTTP GET with a hard overall deadline.

    httpx timeouts cover connect and each read, but not name resolution or a
    server that trickles data; a request was seen to hang for minutes on
    2026-11-30. The request runs in a worker thread and is abandoned when the
    deadline passes, so a poll can never block on one source.
    """
    import httpx  # imported here so replay and tests never need a client

    result = {}

    def work():
        try:
            with httpx.Client(timeout=timeout, follow_redirects=True, headers=headers) as client:
                r = client.get(url)
                result["value"] = (r.status_code, r.text)
        except Exception as exc:
            result["error"] = exc

    worker = threading.Thread(target=work, daemon=True, name="tsunami-ingest-get")
    worker.start()
    worker.join(timeout + HARD_DEADLINE_EXTRA_S)
    if worker.is_alive():
        raise TimeoutError("no complete response within %d s" % (timeout + HARD_DEADLINE_EXTRA_S))
    if "error" in result:
        raise result["error"]
    return result["value"]


class Cache:
    def __init__(self, root, *, replay: bool = False, replay_dirs=None,
                 transport=None, clock=None, timeout: float = DEFAULT_TIMEOUT_S):
        self.root = Path(root)
        self.replay = bool(replay)
        self.timeout = timeout
        self._transport = transport or _default_transport
        self._clock = clock or utc_now
        self._lock = threading.Lock()
        if replay_dirs is None:
            base = paths.FIXTURES / "replay"
            replay_dirs = [base]
            if base.is_dir():
                replay_dirs += sorted(p for p in base.iterdir() if p.is_dir())
        self.replay_dirs = [Path(p) for p in replay_dirs]

    # -- clock ---------------------------------------------------------------

    def now(self):
        """Clock time. Used only for retrieved_at and for ages."""
        return self._clock()

    def reference_time(self, retrieved_at=None):
        """Time against which ages are measured.

        Live: the clock. Replay: the time the recording was made, so a replay
        shows the ages that were true when the data was captured.
        """
        if self.replay:
            return parse_iso(retrieved_at)
        return self.now()

    # -- storage -------------------------------------------------------------

    @staticmethod
    def _check_key(key: str) -> str:
        if not _KEY_RE.match(key) or key.endswith(".meta.json"):
            raise ValueError("bad cache key: %r" % (key,))
        return key

    def _read_from(self, folder: Path, key: str):
        body = folder / key
        meta = folder / (key + ".meta.json")
        if not body.is_file() or not meta.is_file():
            return None
        try:
            info = json.loads(meta.read_text(encoding="utf-8"))
            text = body.read_text(encoding="utf-8")
        except (OSError, ValueError):
            return None
        return Entry(key=key, text=text, source_url=info.get("source_url"),
                     retrieved_at=info.get("retrieved_at"),
                     http_status=info.get("http_status"))

    def load(self, key: str):
        """The stored last good copy for a key, or None."""
        self._check_key(key)
        folders = [self.root]
        if self.replay:
            folders += [d for d in self.replay_dirs if d != self.root]
        for folder in folders:
            entry = self._read_from(folder, key)
            if entry is not None:
                return entry
        return None

    def store(self, key: str, text: str, *, source_url: str, retrieved_at: str,
              http_status=None, history: bool = False) -> Entry:
        """Write a good copy. Replaces the previous copy for the key."""
        self._check_key(key)
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        meta = {"key": key, "source_url": source_url, "retrieved_at": retrieved_at,
                "http_status": http_status, "sha256": digest, "tier": "T0"}
        with self._lock:
            self.root.mkdir(parents=True, exist_ok=True)
            previous = None
            old_meta = self.root / (key + ".meta.json")
            if old_meta.is_file():
                try:
                    previous = json.loads(old_meta.read_text(encoding="utf-8")).get("sha256")
                except (OSError, ValueError):
                    previous = None
            self._write(self.root / key, text)
            self._write(old_meta, json.dumps(meta, indent=1))
            if history and previous != digest:
                stamp = re.sub(r"[^0-9TZ]", "", retrieved_at)
                hist = self.root / "history"
                hist.mkdir(parents=True, exist_ok=True)
                self._write(hist / ("%s__%s" % (stamp, key)), text)
                self._write(hist / ("%s__%s.meta.json" % (stamp, key)), json.dumps(meta, indent=1))
        return Entry(key=key, text=text, source_url=source_url, retrieved_at=retrieved_at,
                     fresh=True, http_status=http_status, requested_url=source_url)

    @staticmethod
    def _write(path: Path, text: str) -> None:
        tmp = path.with_name(path.name + ".tmp%d" % threading.get_ident())
        with open(tmp, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        os.replace(tmp, path)

    # -- fetch ---------------------------------------------------------------

    def fetch(self, key: str, url: str, *, history: bool = False, max_age_s=None,
              validate=None) -> Entry:
        """GET url and store it under key. Never raises on network failure.

        max_age_s: when a stored copy is younger than this many seconds, return
        it without a request (None: always request; float("inf"): never refetch
        a stored copy).
        validate: optional callable(text) -> error string or None; a response
        that fails it is treated as a failed fetch and is not stored.
        On failure the last good copy is returned with error set and
        fresh False. With no stored copy, text is None.
        """
        self._check_key(key)
        stored = self.load(key)
        if self.replay:
            if stored is None:
                return Entry(key=key, error="replay: no recorded copy for %s" % key,
                             requested_url=url)
            stored.fresh = True
            stored.requested_url = url
            return stored
        if stored is not None and max_age_s is not None:
            got = parse_iso(stored.retrieved_at)
            if got is not None and (self.now() - got).total_seconds() <= max_age_s:
                stored.fresh = True
                stored.requested_url = url
                return stored
        error = None
        status = None
        text = None
        try:
            status, text = self._transport(url, {"User-Agent": user_agent(),
                                                 "Accept": "*/*"}, self.timeout)
        except Exception as exc:  # network failure of any kind: report, never raise
            error = "%s: %s" % (type(exc).__name__, str(exc)[:200])
        else:
            if status != 200:
                error = "HTTP %s" % status
            elif text is None or not str(text).strip():
                error = "empty response"
            elif validate is not None:
                try:
                    error = validate(text)
                except Exception as exc:
                    error = "invalid response: %s" % (str(exc)[:200],)
        if error is None:
            # error is None only when the transport answered 200 and text passed the empty check above.
            assert text is not None
            return self.store(key, text, source_url=url, retrieved_at=iso_z(self.now()),
                              http_status=status, history=history)
        if stored is not None:
            stored.fresh = False
            stored.error = error
            stored.requested_url = url
            return stored
        return Entry(key=key, error=error, http_status=status, requested_url=url)
