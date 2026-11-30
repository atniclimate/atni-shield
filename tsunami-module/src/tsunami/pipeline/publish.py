"""Build the public static site for the tsunami map in one pass.

    python -m tsunami.pipeline.publish --out _site [--event-id ID] [--project-page index.html]

What it does: polls every live source once (official bulletin, NWS and
Environment Canada alerts, the earthquake record, gauges), runs the model for
the open earthquake, writes the payloads the map reads, the one-page summary
and the web files, and leaves a folder that a static host can serve as is:

    <out>/index.html            the project page (when --project-page is given)
    <out>/tsunami/              the map (index.html is web/static.html)
    <out>/tsunami/data/*.json   the payloads, as exported
    <out>/tsunami/snapshot.html the one-page summary

With no --event-id the newest open earthquake from the USGS feeds is used; when
none is open the map says so and still shows the official status.

The build stops, and nothing should be published, when a check fails: every
site must be stamped T0, the state must carry the unofficial-model label, and
no payload may be missing. This module only writes files. Publishing them is
the caller's step (a workflow run by the repository owner's automation).
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

from .. import paths
from ..api import precedence

SKIP_DIRS = {"fixtures", "tools", "node_modules", "data"}
SKIP_FILES = {"package.json", "package-lock.json", ".gitignore"}
PAYLOADS = ("state", "sites", "isochrones", "source", "observations", "site_areas", "land",
            "hazard_zones", "basemap", "coastal_zones")
PROJECT_NOTE = ("This public copy is rebuilt about every %d minutes from official sources; "
                "the page shows its own data-as-of time.")
_OLD_NOTE = re.compile(r"This public copy (?:does not update by itself: data as of [^.<]*\.|"
                       r"is rebuilt about every \d+ minutes from official sources; "
                       r"the page shows its own data-as-of time\.)")


class PublishError(RuntimeError):
    """A check failed. Nothing from this build should be published."""


def required_inputs() -> list[Path]:
    """Built public inputs the model and the map need. They are not in the repository."""
    return [paths.GRID_A, paths.GRID_B, paths.SITES_GEOJSON, paths.SITES_CANDIDATES,
            paths.SITES / "tribal_site_areas.geojson", paths.SITES / "site_zones.json",
            paths.BASEMAP / "basemap.json", paths.BASEMAP / "ne_50m_land.geojson",
            paths.CACHE / "hazard" / "hazard_zones.geojson"]


def check_inputs() -> None:
    missing = [str(p) for p in required_inputs() if not p.exists()]
    if missing:
        raise PublishError("model inputs missing: " + "; ".join(missing))


def load_hub(event_id: str | None, log=print):
    from ..api import server
    hub = server.Hub(mode="live", event_id=event_id or None, log=log)
    hub._seed_official_history()
    hub.poll_official()          # official status first, with the coastal alerts
    hub._load_site_zones()
    hub.poll_event()
    hub.poll_observations()
    return hub


def copy_web(dest: Path, web: Path | None = None) -> int:
    web = web or paths.WEB
    copied = 0
    for src in sorted(web.rglob("*")):
        rel = src.relative_to(web)
        if src.is_dir() or rel.parts[0] in SKIP_DIRS or src.name in SKIP_FILES:
            continue
        out = dest / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, out)
        copied += 1
    static = web / "static.html"
    if not static.exists():
        raise PublishError("web/static.html is missing: the entry page is required")
    shutil.copyfile(static, dest / "index.html")
    return copied


def check_payloads(data_dir: Path) -> dict:
    """The rules a published copy may not break. Returns the state payload."""
    for name in PAYLOADS:
        if not (data_dir / f"{name}.json").exists():
            raise PublishError(f"payload missing: {name}.json")
    state = json.loads((data_dir / "state.json").read_text(encoding="utf-8"))
    sites = json.loads((data_dir / "sites.json").read_text(encoding="utf-8"))
    tiers = {(f.get("properties") or {}).get("tier") for f in sites.get("features") or []}
    if tiers - {"T0"}:
        raise PublishError(f"site layer carries a tier other than T0: {sorted(str(t) for t in tiers)}")
    if not sites.get("features"):
        raise PublishError("site layer is empty")
    if ((state.get("labels") or {}).get("unofficial")) != precedence.UNOFFICIAL_LABEL:
        raise PublishError("state does not carry the unofficial-model label")
    if "official" not in state or "sources" not in state:
        raise PublishError("state is incomplete (official / sources)")
    zones = json.loads((data_dir / "coastal_zones.json").read_text(encoding="utf-8"))
    if zones.get("tier") != "T0":
        raise PublishError("coastal zone outlines are not stamped T0")
    return state


def write_project_page(src: Path, dest: Path, cadence_minutes: int) -> bool:
    """Copy the project page, with the Tsunami card saying how the copy is kept current."""
    text = src.read_text(encoding="utf-8")
    new, n = _OLD_NOTE.subn(PROJECT_NOTE % cadence_minutes, text, count=1)
    dest.write_text(new, encoding="utf-8")
    return n == 1


def build_site(out: Path, *, event_id: str | None = None, project_page: Path | None = None,
               cadence_minutes: int = 10, log=print) -> dict:
    from ..api import server
    from . import snapshot

    check_inputs()
    out = Path(out)
    dest = out / "tsunami"
    data = dest / "data"
    if dest.exists():
        shutil.rmtree(dest)
    data.mkdir(parents=True, exist_ok=True)
    paths.ensure_dirs()

    hub = load_hub(event_id, log=log)
    if hub.event is not None and hub.eta is None:
        # An open earthquake with no model result would publish a map without
        # arrival times and look like "no estimate". Fail and keep the last copy.
        raise PublishError("the model did not run for the open earthquake: %s" % (hub.model_error or "no result"))
    server.export_static(hub, data)

    state = check_payloads(data)
    # How this copy is kept current. server_time (already in the state) is the build time.
    state["publication"] = {"auto": True, "cadence_minutes": int(cadence_minutes)}
    (data / "state.json").write_text(json.dumps(state), encoding="utf-8")

    snap = snapshot.write_snapshot(mode="live", event_id=event_id, out_dir=paths.OUT, hub=hub)
    shutil.copyfile(snap[0], dest / "snapshot.html")

    copied = copy_web(dest)
    (out / ".nojekyll").write_text("", encoding="utf-8")
    page_ok = None
    if project_page is not None:
        page_ok = write_project_page(Path(project_page), out / "index.html", int(cadence_minutes))

    coastal = state.get("coastal_alerts") or {}
    official = state.get("official") or {}
    return {
        "built_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "data_as_of": state.get("data_as_of"),
        "event_id": (state.get("event") or {}).get("event_id"),
        "official_level": official.get("max_level"),
        "official_message": official.get("message_number"),
        "official_status": official.get("status"),
        "coastal_alerts": len(coastal.get("alerts") or []),
        "coastal_sources": {s.get("id"): s.get("status") for s in coastal.get("sources") or []},
        "sources": {s.get("id"): s.get("status") for s in state.get("sources") or []},
        "model_error": state.get("model_error"),
        "web_files": copied,
        "project_page_note_updated": page_ok,
    }


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Build the public static site for the tsunami map.")
    p.add_argument("--out", required=True, help="folder to write the site into")
    p.add_argument("--event-id", default=None, help="USGS event id to model; empty means detect the newest open event")
    p.add_argument("--project-page", default=None, help="the project page (index.html) to place at the site root")
    p.add_argument("--cadence-minutes", type=int, default=10, help="how often the caller rebuilds, said on the page")
    args = p.parse_args(argv)
    try:
        summary = build_site(Path(args.out), event_id=(args.event_id or "").strip() or None,
                             project_page=Path(args.project_page) if args.project_page else None,
                             cadence_minutes=args.cadence_minutes)
    except PublishError as exc:
        print(f"PUBLISH CHECK FAILED: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(summary, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
