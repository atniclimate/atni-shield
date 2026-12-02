"""Build the public static site for the tsunami map in one pass.

    python -m tsunami.pipeline.publish --out _site [--event-id ID] [--project-page index.html]
                                       [--previous-data https://.../tsunami/data/]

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
no payload may be missing. An open earthquake with no model result is refused unless
the state says why (model_status "out_of_domain" or "failed"); such a copy publishes the
official status, coastal alerts and gauges and must carry no model value of any kind
(no arrival time, wave line, source patch, band or amplitude). The building database (a context
layer) stops the build only when it breaks a rule (tier, including every loaded zones.by_state entry,
site_ids, licence); a missing or mismatched building file publishes the layer as "unavailable" with a
warning (check_buildings). Hazard zones and their tile archives are checked the same way
(check_hazard_tiles): a feature, a metadata tier or an archive entry other than T0, or a file under
hazard/ that is not an allowed archive, stops the build; a missing or mismatched archive is left out,
and those zones draw from the GeoJSON.
This module only writes files. Publishing them is
the caller's step (a workflow run by the repository owner's automation).

Official ledger (S1): the build starts with an empty cache, so --previous-data names the folder
of the copy now published; its ledger.json (or, when that cannot be read, its state.json) is the
message history this build continues. The new ledger is written as data/ledger.json. Missing or
unreadable history never stops a build: the copy publishes with its history state said. A level
check that fails (a site, region or legacy level lower than the ledger's) is a defect in
computing levels and stops the build.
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
from ..api import precedence, series

SKIP_DIRS = {"fixtures", "tools", "node_modules", "data"}
SKIP_FILES = {"package.json", "package-lock.json", ".gitignore"}
LEDGER = "ledger"
# ledger.json is required whenever the state carries official_ledger (every copy built since S1).
PAYLOADS = ("state", "sites", "isochrones", "source", "observations", "site_areas", "land",
            "hazard_zones", "basemap", "coastal_zones", "buildings", LEDGER)
BUILDINGS = "buildings"
OSM_CREDIT = "(c) OpenStreetMap contributors"
PROJECT_NOTE = ("This public copy is rebuilt about every %d minutes from official sources; "
                "the page shows its own data-as-of time.")
_OLD_NOTE = re.compile(r"This public copy (?:does not update by itself: data as of [^.<]*\.|"
                       r"is rebuilt about every \d+ minutes from official sources; "
                       r"the page shows its own data-as-of time\.)")


class PublishError(RuntimeError):
    """A check failed. Nothing from this build should be published."""


# Model status carried by the state (docs/CONTRACT.md section 7c). An older Hub or copy
# carries none; every check below then behaves as before model_status existed.
MODEL_OK = "ok"
NO_MODEL = ("out_of_domain", "failed")
MODEL_STATUSES = (MODEL_OK,) + NO_MODEL
# Site fields that only a model run can fill. A no-model copy must carry every one empty.
ETA_FIELDS = ("eta_minutes", "eta_uncertainty_minutes", "eta_utc", "eta_earliest_utc",
              "eta_latest_utc", "eta_local",
              # lane V range keys (pipeline/eta_run.RANGE_KEYS); a no-model copy must hold them empty too
              "eta_earliest_minutes", "eta_latest_minutes", "eta_minutes_before", "eta_minutes_after",
              "eta_earliest_local", "eta_latest_local", "eta_earliest_basis")
MODEL_SITE_FIELDS = ETA_FIELDS + ("amplitude_low_m", "amplitude_central_m", "amplitude_high_m",
                                  "amplitude_methods", "model_band")
REASON_MAX = 300
_TRACEBACK = "Traceback (most recent call last)"


def model_status_of(obj) -> str | None:
    """model_status of a Hub or a state dict; None when it is absent (an older copy)."""
    return obj.get("model_status") if isinstance(obj, dict) else getattr(obj, "model_status", None)


def plain_reason(text) -> str | None:
    """A short one-line reason from an error text: never a traceback.

    From a traceback it keeps the last line ("Type: message"). Missing stays missing.
    """
    if text is None:
        return None
    lines = [ln.strip() for ln in str(text).splitlines() if ln.strip()]
    tb = next((k for k, ln in enumerate(lines) if ln.startswith(_TRACEBACK)), None)
    if tb is not None:   # "prefix:\nTraceback ...\n  File ...\nType: message" -> "prefix: Type: message"
        head = " ".join(lines[:tb]).rstrip(":")
        tail = lines[-1] if len(lines) > tb + 1 else ""
        lines = [x for x in (head, tail) if x]
        line = ": ".join(lines)
    else:
        line = " ".join(lines)
    line = " ".join(line.split())
    if not line:
        return None
    return line if len(line) <= REASON_MAX else line[:REASON_MAX - 3].rstrip() + "..."


_FAILED_PREFIX = "model run failed:"
# A (dotted) type name, then ": " or the end: "I:/x" (a drive letter) or "https://" is not a type.
_TYPE_HEAD = re.compile(r"([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)(?::\s|:?$)")


def error_type(text) -> str | None:
    """The public reason of a failed run: the exception type only, never its message.

    The message can name a file path, so it stays in the log and the build summary.
    "ValueError" -> "ValueError"; "model run failed: ValueError: ..." or a traceback ->
    "ValueError". Text with no type in front gives None (a failed run with no reason).
    """
    line = plain_reason(text)
    if line is None:
        return None
    if line.startswith(_FAILED_PREFIX):
        line = line[len(_FAILED_PREFIX):].strip()
    m = _TYPE_HEAD.match(line)
    return m.group(1) if m else None


def check_model_gate(hub) -> str | None:
    """Before export: may this hub be published? Returns its model_status.

    No model_status (an older Hub) or "ok": exactly the rule from before, an open
    earthquake with no model result is refused. "out_of_domain" and "failed" publish
    the official status, coastal alerts and gauges with no model, but only when the hub
    holds no model result at all, so an earlier run's numbers can never ship.
    """
    status = model_status_of(hub)
    if status is not None and status not in MODEL_STATUSES:
        raise PublishError(f"unknown model status: {status!r}")
    if status in NO_MODEL:
        if hub.event is None:
            raise PublishError(f"model status is {status} but no earthquake is open")
        if getattr(hub, "eta", None) is not None or getattr(hub, "impact", None) is not None:
            raise PublishError(f"model status is {status} but the hub still holds a model result")
        for name in ("isochrones", "source"):
            if ((getattr(hub, name, None) or {}).get("features")):
                raise PublishError(f"model status is {status} but the hub still holds {name}")
        return status
    if hub.event is not None and hub.eta is None:
        # An open earthquake with no model result and no stated reason would publish a map
        # without arrival times and look like "no estimate". Fail and keep the last copy.
        raise PublishError("the model did not run for the open earthquake: %s" % (hub.model_error or "no result"))
    return status


def check_no_model_payloads(data_dir: Path, state: dict, sites: dict) -> None:
    """A copy whose model_status is not "ok" carries no model value of any kind."""
    status = model_status_of(state)
    event = state.get("event") or {}
    if not event:
        raise PublishError(f"model status is {status} but the state has no open earthquake")
    eid = event.get("event_id")
    meta_eid = (sites.get("metadata") or {}).get("event_id")
    if meta_eid is not None and meta_eid != eid:
        raise PublishError(f"no-model copy carries a site layer for another earthquake ({meta_eid})")
    for f in sites.get("features") or []:
        p = f.get("properties") or {}
        held = [k for k in MODEL_SITE_FIELDS if p.get(k) is not None]
        if p.get("model_notes"):
            held.append("model_notes")
        if p.get("local_source"):
            held.append("local_source")
        if held:
            raise PublishError("no-model copy (%s) still carries model values at %s: %s"
                               % (status, p.get("site_id"), ", ".join(held)))
    for name in ("isochrones", "source"):
        fc = json.loads((data_dir / f"{name}.json").read_text(encoding="utf-8"))
        if fc.get("features"):
            raise PublishError(f"no-model copy ({status}) still carries {name}")
    if state.get("impact_summary") is not None:
        raise PublishError(f"no-model copy ({status}) still carries an impact summary")
    if state.get("validation") is not None:
        raise PublishError(f"no-model copy ({status}) still carries a model validation")
    if (state.get("local_source") or {}).get("active"):
        raise PublishError(f"no-model copy ({status}) still marks a local source")
    for r in (state.get("comparison") or {}).get("rows") or []:
        if r.get("model_band") is not None or r.get("model_amplitude_high_m") is not None:
            raise PublishError(f"no-model copy ({status}) still carries a model band for {r.get('region')}")


DEPTH_SETS = ("depth", "depth-coast")


def required_inputs() -> list[Path]:
    """Built public inputs the model and the map need. They are not in the repository.

    The land files: the page reads ne_50m_land.geojson, and the snapshot step reads ne_10m_land.geojson
    (pipeline/static_map.py), so a bundle without either fails here and not half way through the build.
    The depth tiles: basemap.json and the folder of each tile set (check_depth_inputs counts the files)."""
    return [paths.GRID_A, paths.GRID_B, paths.SITES_GEOJSON, paths.SITES_CANDIDATES,
            paths.SITES / "tribal_site_areas.geojson", paths.SITES / "site_zones.json",
            paths.BASEMAP / "basemap.json", paths.BASEMAP / "ne_50m_land.geojson",
            paths.BASEMAP / "ne_10m_land.geojson",
            *(paths.BASEMAP / "tiles" / s for s in DEPTH_SETS),
            paths.CACHE / "hazard" / "hazard_zones.geojson"]


def check_depth_sets(basemap_json: Path, tiles_root: Path, where: str) -> None:
    """Every depth tile set that basemap.json names is whole: the files under tiles_root/<id> are .webp,
    their number equals "count" and their bytes equal "bytes". A short set stops the build."""
    try:
        meta = json.loads(Path(basemap_json).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PublishError(f"basemap.json cannot be read in {where}: {exc}") from None
    for entry in meta.get("depth") or []:
        sid = entry.get("id")
        if not isinstance(sid, str) or entry.get("tiles") != f"basemap/tiles/{sid}/{{z}}/{{x}}/{{y}}.webp" \
                or not re.match(r"^[a-z][a-z0-9-]*$", sid):
            raise PublishError(f"basemap.json in {where} names a depth tile set with an unexpected url: {entry.get('tiles')!r}")
        folder = Path(tiles_root) / sid
        files = [p for p in folder.rglob("*") if p.is_file()] if folder.is_dir() else []
        if any(p.suffix != ".webp" for p in files):
            raise PublishError(f"depth tile set {sid} in {where} holds files that are not .webp tiles")
        if len(files) != entry.get("count"):
            raise PublishError(f"depth tile set {sid} in {where} holds {len(files)} tiles, basemap.json says "
                               f"{entry.get('count')}: the set is short, nothing is published")
        if sum(p.stat().st_size for p in files) != entry.get("bytes"):
            raise PublishError(f"depth tile set {sid} in {where} has a different byte total than basemap.json")


def check_depth_inputs() -> None:
    """The built inputs carry whole tile sets: basemap.json names both, each with every tile present."""
    path = paths.BASEMAP / "basemap.json"
    check_depth_sets(path, paths.BASEMAP / "tiles", "the model inputs")
    named = [e.get("id") for e in (json.loads(path.read_text(encoding="utf-8")).get("depth") or [])]
    if sorted(named) != sorted(DEPTH_SETS):
        raise PublishError(f"basemap.json names depth tile sets {named}, the page needs {list(DEPTH_SETS)}")


def check_inputs() -> None:
    missing = [str(p) for p in required_inputs() if not p.exists()]
    if missing:
        raise PublishError("model inputs missing: " + "; ".join(missing))
    check_depth_inputs()


def load_hub(event_id: str | None, log=print, previous_data_url: str | None = None):
    from ..api import server
    hub = server.Hub(mode="live", event_id=event_id or None, log=log, previous_data_url=previous_data_url)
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


def _level(reading) -> str | None:
    return reading.get("level") if isinstance(reading, dict) else None


def check_ledger(data_dir: Path, state: dict, sites: dict) -> dict:
    """The official ledger checks (S1). Returns the ledger.

    Shape: every stored series is keyed by a CAP incidents id (a series under any other key is a
    guessed identity and is refused), and every message and every cached NWS product carries its
    source_url and retrieved_at. Levels are recomputed here from ledger.json alone: the ledger's
    own levels are at least what its series, this build's list readings and the zone alerts give
    (series.region_levels); state.official_ledger, state.official (max_level and region_levels)
    and every site's official_level are at least the ledger's. A failure is a defect in building
    the ledger. The history state is never checked: a failed source, missing history or a
    carried level publishes, with the state saying so.
    """
    path = data_dir / f"{LEDGER}.json"
    if not path.exists():
        raise PublishError(f"payload missing: {LEDGER}.json")
    try:
        ledger = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise PublishError(f"{LEDGER}.json is not JSON: {exc}") from None
    if not isinstance(ledger, dict) or ledger.get("schema") != series.SCHEMA:
        raise PublishError(f"{LEDGER}.json is not an official ledger (schema {series.SCHEMA})")
    if ledger.get("tier") != "T0":
        raise PublishError(f"{LEDGER}.json is not stamped T0")
    held, levels, zones = ledger.get("series"), ledger.get("levels"), ledger.get("zones")
    lists, products = ledger.get("list_readings"), ledger.get("products")
    if not isinstance(held, dict) or not isinstance(levels, dict) or not isinstance(zones, dict) \
            or not isinstance(lists, list) or not isinstance(products, dict):
        raise PublishError(f"{LEDGER}.json is incomplete (series / list_readings / levels / zones / products)")
    for key in held:
        if not series.is_id_key(key):
            raise PublishError(f"series {key} in {LEDGER}.json is not keyed by a CAP incidents id")
    for name, s in list(held.items()) + [("a list reading", r) for r in lists]:
        messages = s.get("messages") if isinstance(s, dict) else None
        for m in messages.values() if isinstance(messages, dict) else ():
            if not isinstance(m, dict) or "source_url" not in m or "retrieved_at" not in m:
                raise PublishError(f"a message of {name} in {LEDGER}.json carries no source_url / retrieved_at")
    for pid, row in products.items():
        if not isinstance(row, dict) or not row.get("source_url") or not row.get("retrieved_at"):
            raise PublishError(f"cached product {pid} in {LEDGER}.json carries no source_url / retrieved_at")

    def lower(a, b) -> bool:
        return series.order(a) < series.order(b)

    computed = series.region_levels(held, zones.get("levels") if zones.get("read") is True else None, lists)
    floor = {}
    for r in series.REGIONS:
        own = _level(levels.get(r))
        if lower(own, _level(computed[r])):
            raise PublishError(f"ledger level for {r} ({own}) is lower than its series give "
                               f"({_level(computed[r])}): a defect in computing levels")
        floor[r] = own if own in series.ORDER else "not_reported"
    summary = state.get("official_ledger")
    shown = summary.get("region_levels") if isinstance(summary, dict) else None
    if not isinstance(shown, dict):
        raise PublishError("state.official_ledger carries no region_levels")
    official = state.get("official")
    for r in series.REGIONS:
        if lower(_level(shown.get(r)), floor[r]):
            raise PublishError(f"state.official_ledger level for {r} ({_level(shown.get(r))}) is lower than "
                               f"the ledger's ({floor[r]}): a defect in computing levels")
        if official is None:
            if floor[r] in series.GUARDED:
                raise PublishError(f"state.official is empty while the ledger holds {floor[r]} for {r}")
        elif lower((official.get("region_levels") or {}).get(r), floor[r]):
            raise PublishError(f"state.official level for {r} ({(official.get('region_levels') or {}).get(r)}) "
                               f"is lower than the ledger's ({floor[r]}): a defect in computing levels")
    top = series.highest(floor.values())
    if official is not None and lower(official.get("max_level"), top):
        raise PublishError(f"state.official max_level ({official.get('max_level')}) is lower than the "
                           f"ledger's ({top}): a defect in computing levels")
    for f in sites.get("features") or []:
        p = f.get("properties") or {}
        r = p.get("state")
        if r in floor and lower(p.get("official_level"), floor[r]):
            raise PublishError(f"site {p.get('site_id')} official level ({p.get('official_level')}) is lower "
                               f"than its region's ledger level ({floor[r]}): a defect in computing levels")
    return ledger


def _file_sha256(path: Path) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def check_buildings(data_dir: Path, log=None) -> dict:
    """The building database beside the copy (docs/CONTRACT.md section 7f). Returns the payload as published.

    "unavailable" passes, with a warning in the run log when a built layer was left out because a file
    is missing from the cache (owner Q9 (b)). For "ok", a broken rule stops the build: a tier other than T0, a site_ids
    column in the Parquet copy, a licence text other than the ODbL 1.0 text, or a first credit other
    than OpenStreetMap's. The layer is context and the official status must keep publishing, so any
    other problem (a missing file, or one whose sha256 differs from the index) does not stop the build:
    the copy publishes buildings "unavailable", with no buildings/ folder, and a warning in the run log.
    The column check reads the index (pyarrow is not installed here); the sha256 binds the index to
    the file.
    """
    from ..foundation import buildings as bld

    path = data_dir / f"{BUILDINGS}.json"
    try:
        idx = json.loads(path.read_text(encoding="utf-8"))
    except OSError:
        raise PublishError(f"payload missing: {BUILDINGS}.json") from None
    except ValueError as exc:
        raise PublishError(f"{BUILDINGS}.json is not JSON: {exc}") from None
    if not isinstance(idx, dict) or idx.get("tier") != "T0":
        raise PublishError(f"{BUILDINGS}.json is not stamped T0")
    status = idx.get("status")
    if status == "unavailable":
        # Owner Q9 (b): a built layer left out because one of its files is missing from the cache
        # (load_index answered MISSING_FILE) is said in the run log. A layer never built stays silent.
        if idx.get("error") == bld.MISSING_FILE:
            why = bld.missing_files() or ["one of the files the building index names is missing"]
            (log or (lambda m: print(m, file=sys.stderr)))(
                "WARNING: building outlines published as unavailable: " + "; ".join(why))
        return idx
    if status != "ok":
        raise PublishError(f"{BUILDINGS}.json has an unknown status: {status!r}")
    # Rule 4: every official zone layer the buildings were marked against is stamped T0.
    by_state = (idx.get("zones") or {}).get("by_state") if isinstance(idx.get("zones"), dict) else None
    for st, row in (by_state or {}).items() if isinstance(by_state, dict) else ():
        if isinstance(row, dict) and row.get("loaded") and row.get("tier") != "T0":
            raise PublishError(f"{BUILDINGS}.json zones.by_state {st!r} is loaded but not stamped T0")
    credits = (idx.get("source") or {}).get("credits")
    first = credits[0] if isinstance(credits, list) and credits and isinstance(credits[0], dict) else {}
    if first.get("dataset") != "OpenStreetMap" or first.get("text") != OSM_CREDIT:
        raise PublishError(f"{BUILDINGS}.json does not credit OpenStreetMap first ({OSM_CREDIT!r})")
    pkg = idx.get("package") if isinstance(idx.get("package"), dict) else {}
    columns = (pkg.get("copy") or {}).get("columns")
    if not isinstance(columns, list):
        raise PublishError(f"{BUILDINGS}.json does not list the Parquet copy's columns")
    if "site_ids" in columns:
        raise PublishError("the building database carries a site_ids column; it must not be published")
    if (pkg.get("license") or {}).get("sha256") != bld.ODBL_SHA256:
        raise PublishError("the building database names a licence text other than the ODbL 1.0 text")

    folder = data_dir / BUILDINGS
    names = bld.file_names(idx)
    problems = []
    if names is None:
        problems.append("the index does not name all four files")
    else:
        archive, readme, licence, copy = names
        want = {archive: (idx.get("tiles") or {}).get("sha256"), readme: (pkg.get("readme") or {}).get("sha256"),
                licence: bld.ODBL_SHA256, copy: (pkg.get("copy") or {}).get("sha256")}
        for name, sha in want.items():
            f = folder / name
            if not f.is_file():
                problems.append(f"{name} is missing")
                continue
            got = _file_sha256(f)
            if name == licence and got != bld.ODBL_SHA256:
                raise PublishError(f"{name} is not the ODbL 1.0 text (sha256 {got})")
            if got != sha:
                problems.append(f"{name} differs from the index (sha256 {got}, index {sha})")
            elif name == readme:
                try:
                    f.read_bytes().decode("ascii")
                except UnicodeDecodeError:
                    problems.append(f"{name} is not plain ASCII")
    if not problems:
        return idx
    out = bld.unavailable()
    path.write_text(json.dumps(out), encoding="utf-8")
    shutil.rmtree(folder, ignore_errors=True)
    (log or (lambda m: print(m, file=sys.stderr)))(
        "WARNING: building outlines published as unavailable: " + "; ".join(problems))
    return out


def check_hazard_tiers(fc) -> None:
    """Rule 4 for the hazard_zones payload: every feature, and the metadata tier of every state that has
    features, is stamped T0. A payload with no features (none built) passes. Raises PublishError."""
    if not isinstance(fc, dict):
        raise PublishError("hazard_zones.json is not a feature collection")
    feats = fc.get("features") or []
    meta = fc.get("metadata") if isinstance(fc.get("metadata"), dict) else {}
    states = set()
    for i, f in enumerate(feats):
        props = (f or {}).get("properties") if isinstance(f, dict) else None
        props = props if isinstance(props, dict) else {}
        if props.get("tier") != "T0":
            raise PublishError(f"hazard_zones.json feature {i} ({props.get('state')}) is not stamped T0")
        states.add(props.get("state"))
    if not feats:
        return
    tier = meta.get("tier")
    if not isinstance(tier, dict) or any(v != "T0" for v in tier.values()):
        raise PublishError("hazard_zones.json metadata.tier is not T0 for every state")
    unstamped = sorted(str(s) for s in states if tier.get(s) != "T0")
    if unstamped:
        raise PublishError("hazard_zones.json metadata.tier does not stamp T0 for " + ", ".join(unstamped))


def check_hazard_tiles(data_dir: Path, log=None) -> dict:
    """The hazard-zone tile archives named in hazard_zones.json metadata.tiles. Returns the payload as published.

    A feature or a metadata tier that is not T0 (check_hazard_tiers), an entry whose tier is not T0, or a
    file under hazard/ that is not on server.HAZARD_TILE_ALLOWLIST stops the build (rule 4). An entry whose
    url names an archive not on the allowlist is dropped. An archive that is missing under hazard/, or whose
    sha256 differs from the entry, does not stop it (owner Q9 (b): the official status keeps publishing):
    the entry and its file are dropped, so the page draws those zones from the GeoJSON, with a warning in
    the run log. A payload without metadata.tiles passes unchanged.
    """
    from ..api import server

    path = data_dir / "hazard_zones.json"
    fc = json.loads(path.read_text(encoding="utf-8"))
    meta = fc.get("metadata") if isinstance(fc, dict) else None
    check_hazard_tiers(fc)
    folder = data_dir / "hazard"
    # Rule 4: nothing but the allowed archives may sit under hazard/ in a published copy (the DS-22 zip,
    # wa_wgs/ and the raw files never travel). export_static copies only allowed names.
    if folder.exists():
        stray = sorted(p.name for p in folder.iterdir() if p.name not in server.HAZARD_TILE_ALLOWLIST)
        if stray:
            raise PublishError("hazard/ holds files that are not allowed archives: " + ", ".join(stray))
    tiles = meta.get("tiles") if isinstance(meta, dict) else None
    if tiles is None:
        return fc
    if not isinstance(tiles, dict):
        raise PublishError("hazard_zones.json metadata.tiles is not an object")
    for key, entry in tiles.items():
        if not isinstance(entry, dict) or entry.get("tier") != "T0":
            raise PublishError(f"hazard zone tiles {key!r} are not stamped T0")
    problems, keep = [], {}
    for key, entry in tiles.items():
        names = server.hazard_tile_names({"metadata": {"tiles": {key: entry}}})
        if not names:
            problems.append(f"{key}: url {entry.get('url')!r} is not a file under hazard/ on the allowlist "
                            f"({', '.join(server.HAZARD_TILE_ALLOWLIST)})")
            continue
        f = folder / names[0]
        if not f.is_file():
            problems.append(f"{key}: {names[0]} is missing")
            continue
        got = _file_sha256(f)
        if got != entry.get("sha256"):
            problems.append(f"{key}: {names[0]} differs from the payload (sha256 {got}, payload {entry.get('sha256')})")
            f.unlink()
            continue
        keep[key] = entry
    if not problems:
        return fc
    assert isinstance(meta, dict)  # tiles is not None only when meta is a dict (line 507)
    if keep:
        meta["tiles"] = keep
    else:
        del meta["tiles"]
        shutil.rmtree(folder, ignore_errors=True)
    path.write_text(json.dumps(fc), encoding="utf-8")
    (log or (lambda m: print(m, file=sys.stderr)))(
        "WARNING: hazard zone tiles left out (zones drawn from the GeoJSON): " + "; ".join(problems))
    return fc


def check_payloads(data_dir: Path) -> dict:
    """The rules a published copy may not break. Returns the state payload.

    ledger.json is required, and checked, when the state carries official_ledger. A copy
    built before the ledger existed carries neither and is checked as before.
    """
    for name in PAYLOADS:
        if name != LEDGER and not (data_dir / f"{name}.json").exists():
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
    check_buildings(data_dir)
    check_hazard_tiles(data_dir)
    if (data_dir / "basemap.json").exists():
        check_depth_sets(data_dir / "basemap.json", data_dir / "basemap" / "tiles", "the published copy")
    status = model_status_of(state)
    if status is not None and status not in MODEL_STATUSES:
        raise PublishError(f"unknown model status: {status!r}")
    if status in NO_MODEL:
        check_no_model_payloads(data_dir, state, sites)
    if "official_ledger" in state:
        check_ledger(data_dir, state, sites)
    return state


def write_project_page(src: Path, dest: Path, cadence_minutes: int) -> bool:
    """Copy the project page, with the Tsunami card saying how the copy is kept current."""
    text = src.read_text(encoding="utf-8")
    new, n = _OLD_NOTE.subn(PROJECT_NOTE % cadence_minutes, text, count=1)
    dest.write_text(new, encoding="utf-8")
    return n == 1


def ledger_summary(state: dict) -> dict:
    """Build-summary lines from state.official_ledger (all None or empty for an older copy)."""
    led = led_raw if isinstance(led_raw := state.get("official_ledger"), dict) else {}
    regions = reg_raw if isinstance(reg_raw := led.get("region_levels"), dict) else {}
    return {
        "history_state": (led.get("history") or {}).get("state") if led else None,
        "carried_regions": sorted(r for r, x in regions.items() if isinstance(x, dict) and x.get("carried") is True),
        "series_in_force": [s.get("key") for s in led.get("series") or []
                            if isinstance(s, dict) and s.get("state") == "in_force" and s.get("key")],
    }


def build_site(out: Path, *, event_id: str | None = None, project_page: Path | None = None,
               cadence_minutes: int = 10, previous_data: str | None = None, log=print) -> dict:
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

    # The previous public copy is where the message history continues from (empty cache here).
    hub = load_hub(event_id, log=log, **({"previous_data_url": previous_data} if previous_data else {}))
    status = check_model_gate(hub)
    try:
        server.export_static(hub, data)
    except server.BasemapError as exc:
        raise PublishError(str(exc)) from None

    state = check_payloads(data)
    if getattr(hub, "ledger", None) is not None and "official_ledger" not in state:
        raise PublishError("the hub holds an official ledger but the state carries none")
    if model_status_of(state) != status:
        raise PublishError("the state's model status (%s) differs from the hub's (%s)"
                           % (model_status_of(state), status))
    if status == "failed":
        # The public reason is the exception type only: its message can name a file path.
        state["model_error"] = error_type(state.get("model_error"))
    elif status in NO_MODEL:
        state["model_error"] = plain_reason(state.get("model_error"))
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
        **ledger_summary(state),
        "model_status": model_status_of(state),
        "model_error": state.get("model_error"),
        # A failed run's full message, for the build log only; never written into the site.
        "model_error_detail": getattr(hub, "model_error_detail", None),
        "buildings": json.loads((data / f"{BUILDINGS}.json").read_text(encoding="utf-8")).get("status"),
        "hazard_tiles": sorted(((json.loads((data / "hazard_zones.json").read_text(encoding="utf-8"))
                                 .get("metadata") or {}).get("tiles") or {})),
        "web_files": copied,
        "project_page_note_updated": page_ok,
    }


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Build the public static site for the tsunami map.")
    p.add_argument("--out", required=True, help="folder to write the site into")
    p.add_argument("--event-id", default=None, help="USGS event id to model; empty means detect the newest open event")
    p.add_argument("--project-page", default=None, help="the project page (index.html) to place at the site root")
    p.add_argument("--cadence-minutes", type=int, default=10, help="how often the caller rebuilds, said on the page")
    p.add_argument("--previous-data", default=None,
                   help="URL of the published copy's data folder; its ledger.json carries the message history. "
                        "Empty: no previous copy is read")
    args = p.parse_args(argv)
    try:
        summary = build_site(Path(args.out), event_id=(args.event_id or "").strip() or None,
                             project_page=Path(args.project_page) if args.project_page else None,
                             cadence_minutes=args.cadence_minutes,
                             previous_data=(args.previous_data or "").strip() or None)
    except PublishError as exc:
        print(f"PUBLISH CHECK FAILED: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(summary, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
