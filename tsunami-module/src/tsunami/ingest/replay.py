"""Offline replay: build event, official status and observations from files on disk.

A bundle is a folder fixtures/replay/<name>/ of recorded responses in the Cache
layout (each file has a .meta.json sidecar with source_url and retrieved_at)
plus bundle.json. Nothing here touches the network.

Recording is the only part that does: record_bundle() runs the live adapters
against a Cache rooted in the bundle folder, so every response they fetch is
kept. Run it with:

    python -m tsunami.ingest.replay record 2026-11-30_rat_islands us6000uee5
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from .. import paths
from . import ntwc, nws, observations, usgs
from .cache import Cache
from .common import age_seconds, iso_z

REPLAY_ROOT = paths.FIXTURES / "replay"
DEFAULT_BUNDLE = "2026-11-30_rat_islands"


def bundle_dir(name: str) -> Path:
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", name or ""):
        raise ValueError("bad bundle name: %r" % (name,))
    return REPLAY_ROOT / name


def _manifest(folder: Path) -> dict:
    try:
        data = json.loads((folder / "bundle.json").read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _event_fixture_path(name: str, manifest: dict):
    listed = manifest.get("event_fixture")
    candidates = [listed] if listed else []
    candidates.append("event_%s.json" % name)
    for item in candidates:
        path = paths.FIXTURES / item
        if path.is_file():
            return path
    return None


def recorded_messages(name: str = DEFAULT_BUNDLE) -> list:
    """Message numbers of the per-message bulletin files held in a bundle."""
    folder = bundle_dir(name)
    numbers = []
    for path in folder.glob("ntwc_msg_*_*.txt"):
        m = re.match(r"^ntwc_msg_[A-Za-z0-9]+_(\d+)\.txt$", path.name)
        if m:
            numbers.append(int(m.group(1)))
    return sorted(set(numbers))


def _status_for_message(cache: Cache, folder: Path, number: int) -> dict:
    """official_status as it stood at one recorded message number."""
    for path in sorted(folder.glob("ntwc_msg_*_%d.txt" % number)):
        entry = cache.load(path.name)
        if entry is None:
            continue
        out = ntwc.parse_bulletin(entry.text)
        m = re.match(r"^ntwc_msg_([A-Za-z0-9]+)_\d+\.txt$", path.name)
        out["event_code"] = m.group(1) if m else None
        out["source_url"] = entry.source_url
        out["retrieved_at"] = entry.retrieved_at
        out["routes"] = [{"route": "tsunami_gov_message_file", "source_url": entry.source_url,
                          "retrieved_at": entry.retrieved_at, "message_number": out["message_number"],
                          "ok": out["status"] == "ok", "error": out.get("error")}]
        out["record_time"] = out.get("issued")
        # A later recording of an earlier message: the age at recording time
        # says nothing about the moment being replayed, so it is not reported.
        out["age_seconds"] = None
        out["zones"] = None
        # Zones only when an alerts response recorded during that message is held.
        alerts = cache.load("nws_alerts_active_tsunami_msg%d.json" % number)
        if alerts is not None:
            try:
                out["zones"] = nws.parse_alerts(alerts.text)["zones"]
                ntwc._raise_from_zones(out)
                out["routes"].append({"route": "nws_alerts_api", "source_url": alerts.source_url,
                                      "retrieved_at": alerts.retrieved_at, "message_number": None,
                                      "ok": True, "error": None})
            except (ValueError, TypeError, AttributeError):
                out["zones"] = None
        return out
    out = ntwc.parse_bulletin("")
    out["error"] = "replay: message %d is not recorded in this bundle" % number
    return out


def load_fixture_bundle(name: str = DEFAULT_BUNDLE, *, message_number=None) -> dict:
    """{"event", "official_status", "observations"} from files on disk. No network.

    message_number: replay the official status as of that recorded message
    (for example 1 for the first warning). Default: the newest recorded state.
    """
    folder = bundle_dir(name)
    manifest = _manifest(folder)
    cache = Cache(folder, replay=True, replay_dirs=[])

    event = None
    event_id = manifest.get("event_id")
    if event_id:
        event = usgs.fetch_event(event_id, cache=cache)
        if event.get("status") == "unavailable":
            event = None
    if event is None:
        fixture = _event_fixture_path(name, manifest)
        if fixture is not None:
            from ..pipeline.events import event_from_fixture

            event = event_from_fixture(fixture)
            event.setdefault("finite_fault", None)
            event.setdefault("status", "ok")
            event.setdefault("record_time", event.get("updated") or event.get("origin_time"))
            event.setdefault("age_seconds", age_seconds(event.get("retrieved_at"), event.get("record_time")))
            event.setdefault("error", None)
    if event is not None:
        event["replay"] = True
        event["fixture"] = event.get("fixture") or name

    if message_number is None:
        official = ntwc.fetch_official_status(cache=cache)
    else:
        official = _status_for_message(cache, folder, int(message_number))

    origin = event.get("origin_time") if event else None
    obs = observations.fetch_observations(origin, cache=cache)
    return {"event": event, "official_status": official, "observations": obs}


def record_bundle(name: str, event_id: str, *, event_fixture=None) -> dict:
    """Run the live adapters once and keep every response in the bundle folder.

    Uses the network (HTTP GET to the public sources only). Safe to run again:
    newer responses replace older ones and bulletin history is kept.
    """
    folder = bundle_dir(name)
    if _manifest(folder).get("frozen"):
        raise RuntimeError("bundle %s is frozen; recording again would replace the event-time "
                           "gauge windows. Record under a new name." % name)
    cache = Cache(folder, replay=False)
    event = usgs.fetch_event(event_id, cache=cache)
    usgs.poll_feeds(cache=cache, detail=False)
    official = ntwc.fetch_official_status(cache=cache)
    # Keep every earlier message of the same event as well.
    atom = cache.load(ntwc.KEY_PAAQ_ATOM)
    info = ntwc.parse_atom(atom.text) if atom is not None else {}
    kept = []
    if info.get("bulletin_url") and info.get("event_code"):
        top = max(official.get("message_number") or 0, info.get("message_number") or 0)
        for number in range(1, top + 1):
            url = ntwc._message_url(info["bulletin_url"], number)
            if not url:
                continue
            entry = cache.fetch(ntwc.message_key(info["event_code"], number), url,
                                max_age_s=float("inf"), validate=ntwc._looks_like_bulletin)
            if entry.has_data:
                kept.append(number)
    obs = observations.fetch_observations(event.get("origin_time"), cache=cache)
    alerts = nws.fetch_active_tsunami_alerts(cache=cache)
    manifest = _manifest(folder)
    manifest.update({
        "name": name, "event_id": event_id,
        "event_fixture": event_fixture or manifest.get("event_fixture"),
        "tier": "T0",
        "description": "Recorded public responses for offline replay. Each file has a .meta.json "
                       "sidecar with source_url and retrieved_at.",
        "last_recorded_at": iso_z(cache.now()),
        "messages_recorded": kept,
    })
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "bundle.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    return {"event": event, "official_status": official, "observations": obs, "alerts": alerts,
            "messages_recorded": kept}


def _main(argv) -> int:
    if len(argv) >= 3 and argv[0] == "record":
        result = record_bundle(argv[1], argv[2], event_fixture=argv[3] if len(argv) > 3 else None)
        official = result["official_status"]
        print("event %s: %s" % (argv[2], result["event"].get("status")))
        print("official: message %s issued %s max_level %s status %s" % (
            official.get("message_number"), official.get("issued"), official.get("max_level"),
            official.get("status")))
        print("messages recorded: %s" % result["messages_recorded"])
        for kind, s in result["observations"]["summary"].items():
            print("%s: %s" % (kind, s))
        return 0
    if len(argv) >= 2 and argv[0] == "show":
        bundle = load_fixture_bundle(argv[1])
        official = bundle["official_status"]
        print("event: %s" % (bundle["event"] or {}).get("event_id"))
        print("official: message %s issued %s max_level %s" % (
            official.get("message_number"), official.get("issued"), official.get("max_level")))
        print("stations: %d" % len(bundle["observations"]["stations"]))
        return 0
    print("usage: python -m tsunami.ingest.replay record NAME EVENT_ID [EVENT_FIXTURE]")
    print("       python -m tsunami.ingest.replay show NAME")
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
