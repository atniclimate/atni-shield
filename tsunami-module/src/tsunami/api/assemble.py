"""Build the API payloads (docs/CONTRACT.md section 7) from ingest and physics outputs."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import shapely
from shapely.geometry import box, shape

from .. import paths
from . import precedence

REGIONS = ("AK", "BC", "WA", "OR", "CA")
LOCAL_MESSAGE = ("Local earthquake: if you felt strong or long shaking near the coast, "
                 "go to high ground now. Do not wait for this tool.")
ETA_DEFINITION = ("Earliest modelled first arrival along the site's shoreline, if a tsunami was "
                  "generated. It is a travel-time calculation, not a forecast that a wave will arrive.")
OFFICIAL_FIRST = "Official status wins. This tool never issues, cancels, or downgrades an alert."
STALE_AFTER = {"usgs_event": 600, "ntwc_bulletin": 600, "tide_gauges": 1200, "dart": 1200}


def _parse(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        return None


def _iso(dt):
    return None if dt is None else dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _age(record_time, now):
    t = _parse(record_time)
    return None if t is None or now is None else max(0, int((now - t).total_seconds()))


def official_context(event: dict | None, official: dict | None, by_code: dict | None = None) -> dict:
    """Does the newest official message concern the earthquake being modelled?

    The warning centre issues separate message series for separate earthquakes (an aftershock
    gets its own). The newest message is always the one shown as the current official status.
    When it is about a different earthquake than the modelled one, say so, and carry the last
    message of the modelled event's own series when it has been seen.
    """
    out = {"event_match": None, "note": None, "modelled_event_official": None}
    eq = (official or {}).get("earthquake") or {}
    if eq.get("latitude") is None:        # a later message of a series may omit the parameters
        series = (by_code or {}).get((official or {}).get("event_code")) or {}
        eq = series.get("earthquake") or eq
    if not event or not official or eq.get("latitude") is None or eq.get("longitude") is None:
        return out
    from ..foundation.geo import haversine_m
    dist_km = float(haversine_m(event["latitude"], event["longitude"], eq["latitude"], eq["longitude"])) / 1000.0
    t_ev, t_eq = _parse(event.get("origin_time")), _parse(eq.get("origin_time"))
    dt_min = abs((t_ev - t_eq).total_seconds()) / 60.0 if t_ev and t_eq else None
    match = dist_km <= 300.0 and (dt_min is None or dt_min <= 15.0)
    out["event_match"] = bool(match)
    if match:
        return out
    earlier = None
    for code, st in (by_code or {}).items():
        if code == official.get("event_code"):
            continue
        q = (st or {}).get("earthquake") or {}
        if q.get("latitude") is None:
            continue
        d = float(haversine_m(event["latitude"], event["longitude"], q["latitude"], q["longitude"])) / 1000.0
        tq = _parse(q.get("origin_time"))
        if d <= 300.0 and (not t_ev or not tq or abs((t_ev - tq).total_seconds()) <= 900.0):
            earlier = st
    out["modelled_event_official"] = None if earlier is None else {
        k: earlier.get(k) for k in ("center", "event_code", "message_number", "issued", "headline", "max_level",
                                    "areas", "elsewhere", "cancelled", "final", "source_url", "retrieved_at")}
    note = (f"The newest official message ({official.get('center') or 'warning centre'} message "
            f"{official.get('message_number')}, issued {official.get('issued') or 'time not reported'}) is about a "
            f"different earthquake (M{eq.get('magnitude')}, origin {eq.get('origin_time') or 'time not reported'}) "
            f"than the one modelled here (M{event.get('magnitude')}, origin {event.get('origin_time') or 'time not reported'}).")
    if earlier is not None:
        note += (f" The last official message for the modelled earthquake was message {earlier.get('message_number')}, "
                 f"issued {earlier.get('issued') or 'time not reported'}: {(earlier.get('headline') or '').strip('. ')}.")
    else:
        note += " The last official message for the modelled earthquake is not in this session's records; see tsunami.gov."
    out["note"] = note
    return out


def build_sites(eta_fc: dict, official: dict | None, impact: dict | None,
                site_zones: dict | None = None, ledger_levels: dict | None = None) -> dict:
    """Site view: ETA rows plus official level, model band and their relation.

    ledger_levels: the official ledger's READING per region (api/series.py), or None. With it,
    no site reads lower than its region's ledger level (see precedence.apply).
    """
    from ..foundation import hazard
    by_site = {s["site_id"]: s for s in (impact or {}).get("sites") or []}
    hazard_flags = hazard.load_site_flags()
    feats = []
    for f in eta_fc["features"]:
        p = dict(f["properties"])
        if p["site_id"] in hazard_flags:      # set only where an official zone layer is loaded
            p.update(hazard_flags[p["site_id"]])
        imp = by_site.get(p["site_id"])
        amp = (imp or {}).get("amplitude_m") or {}
        methods = [k for k, v in ((imp or {}).get("by_method") or {}).items() if v]
        zone = (site_zones or {}).get(p["site_id"])
        p.update(precedence.apply(p, official, imp, zone, ledger_levels))
        alerted_zones = (official or {}).get("zones")
        p["nws_zone"] = zone
        # True / False only when the NWS alert list was read and this site's zone is known.
        # False does not lower the official level; it tells the reader that an alert shown at
        # state level does not name this location's zone.
        p["nws_zone_alerted"] = (zone in alerted_zones) if (zone and alerted_zones is not None) else None
        p.update({
            "amplitude_low_m": amp.get("low"), "amplitude_central_m": amp.get("central"),
            "amplitude_high_m": amp.get("high"),
            "amplitude_methods": "+".join(sorted(methods)) or None,
            "model_notes": list((imp or {}).get("notes") or []),
            "local_source": bool((imp or {}).get("local_source")),
            "sheltered_water": bool((imp or {}).get("sheltered_water")) or p.get("water_class") == "sheltered",
        })
        feats.append({"type": "Feature", "id": p["site_id"], "properties": p, "geometry": f["geometry"]})
    return {"type": "FeatureCollection", "metadata": eta_fc.get("metadata", {}), "features": feats}


def build_comparison(sites_fc: dict, official: dict | None, ledger_levels: dict | None = None) -> dict:
    rows = []
    for region in REGIONS:
        props = [f["properties"] for f in sites_fc["features"] if f["properties"].get("state") == region]
        if official and official.get("status") != "unavailable":
            off = (official.get("region_levels") or {}).get(region) \
                or (official.get("elsewhere") or {}).get("level") or "not_reported"
        else:
            off = "not_reported"
        if props:   # the highest official level any site in the region carries
            off = precedence.highest([p["official_level"] for p in props] + [off]) or off
        if ledger_levels is not None:   # never lower than the region's official ledger level
            off = precedence.ledger_floor(off, None, (ledger_levels or {}).get(region))[0]
        band = precedence.highest(p["model_band"] for p in props)
        highs = [p["amplitude_high_m"] for p in props if p.get("amplitude_high_m") is not None]
        rows.append({"region": region, "official_level": off, "model_band": band,
                     "model_amplitude_high_m": max(highs) if highs else None,
                     "relation": precedence.relation(off, band), "sites": len(props)})
    differs = any(r["relation"] in ("model_higher", "model_lower") for r in rows)
    return {"differs": differs, "label": precedence.UNOFFICIAL_LABEL, "rows": rows}


def _source_row(sid, label, payload, record_time=None, now=None):
    payload = payload or {}
    rt = record_time or payload.get("record_time")
    return {"id": sid, "label": label, "status": payload.get("status", "unavailable") if payload else "unavailable",
            "record_time": rt, "retrieved_at": payload.get("retrieved_at"),
            "age_seconds": _age(rt, now), "stale_after_seconds": STALE_AFTER[sid],
            "source_url": payload.get("source_url"), "error": payload.get("error"),
            # when a route last confirmed the record; a cached message file keeps its first fetch
            # time in retrieved_at, so this is the right basis for "is the route still working"
            "checked_at": payload.get("checked_at") or payload.get("retrieved_at")}


def build_state(*, mode: str, event: dict | None, official: dict | None, observations: dict | None,
                impact: dict | None, sites_fc: dict, validation: dict | None, now: datetime,
                official_by_code: dict | None = None, ledger_levels: dict | None = None) -> dict:
    stations = (observations or {}).get("stations") or []

    def group(kind):
        sel = [s for s in stations if s.get("kind") == kind]
        if not sel:
            return {"status": "unavailable"}
        times = [s.get("record_time") for s in sel if s.get("record_time")]
        statuses = {s.get("status") for s in sel}
        status = "ok" if "ok" in statuses else "stale" if "stale" in statuses else "unavailable"
        return {"status": status, "record_time": max(times) if times else None,
                "retrieved_at": max((s.get("retrieved_at") for s in sel if s.get("retrieved_at")), default=None),
                "source_url": None}

    ev_payload = None if event is None else {"status": event.get("status", "ok"), **event}
    sources = [
        _source_row("usgs_event", "USGS earthquake record", ev_payload, (event or {}).get("updated"), now),
        _source_row("ntwc_bulletin", "NTWC / PTWC bulletin", official, (official or {}).get("issued"), now),
        _source_row("tide_gauges", "NOAA CO-OPS tide gauges", group("tide_gauge"), None, now),
        _source_row("dart", "NDBC DART buoys", group("dart"), None, now),
    ]
    if mode == "live":
        # Second guard, independent of the adapters: a source that reported "ok" is shown
        # stale when its last successful fetch (bulletin, earthquake record) or its newest
        # sample (gauges, buoys) is older than the limit. Stale is shown, never hidden.
        for s in sources:
            if s["status"] != "ok":
                continue
            basis = s["checked_at"] if s["id"] in ("usgs_event", "ntwc_bulletin") else s["record_time"]
            age = _age(basis, now)
            if age is not None and age > s["stale_after_seconds"]:
                s["status"] = "stale"
                s["stale_reason"] = ("no successful fetch" if s["id"] in ("usgs_event", "ntwc_bulletin")
                                     else "newest sample") + f" for {age} s"
    record_times = [_parse(s["record_time"]) for s in sources if s["record_time"] and s["status"] != "unavailable"]
    record_times = [t for t in record_times if t is not None]
    local = (impact or {}).get("local_source") or {}
    val = None
    if validation:
        val = {"combined": validation.get("combined"),
               "share_inside_stated_eta_range": validation.get("share_inside_stated_eta_range"),
               "official_source_url": validation.get("official_source_url")}
    return {
        "mode": mode,
        "server_time": _iso(now),
        "data_as_of": _iso(max(record_times)) if record_times else None,
        "event": event,
        "official": official,
        "sources": sources,
        "official_context": official_context(event, official, official_by_code),
        "comparison": build_comparison(sites_fc, official, ledger_levels),
        "local_source": {"active": bool(local.get("active")), "message": LOCAL_MESSAGE,
                         "nearest_site_km": local.get("nearest_site_km")},
        "impact_summary": None if not impact else {
            "methods": impact.get("methods"), "thresholds": impact.get("thresholds"),
            "source": impact.get("source")},
        "labels": {"unofficial": precedence.UNOFFICIAL_LABEL, "eta_definition": ETA_DEFINITION,
                   "official_first": OFFICIAL_FIRST},
        "validation": val,
    }


def land_geojson(resolution: str = "50m", digits: int = 3, clip: bool = True) -> dict:
    """Natural Earth land for the offline basemap.

    clip=True (the default, every caller but the export) cuts it to the North Pacific, 140E to 100W and
    15N to 75N. clip=False is the global form the published page carries: every polygon whole, rounded to
    `digits` decimal places and nothing else done to it."""
    src = paths.BASEMAP / f"ne_{resolution}_land.geojson"
    fc = json.loads(src.read_text(encoding="utf-8"))
    windows = [box(140.0, 15.0, 180.0, 75.0), box(-180.0, 15.0, -100.0, 75.0)] if clip else [None]
    feats = []
    for f in fc["features"]:
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        for w in windows:
            part = g if w is None else g.intersection(w)
            if part.is_empty:
                continue
            part = shapely.set_precision(part, 10 ** -digits)
            if part.is_empty:
                continue
            feats.append({"type": "Feature", "properties": {},
                          "geometry": json.loads(shapely.to_geojson(part))})
    return {"type": "FeatureCollection",
            "metadata": {"source": "Natural Earth land polygons, public domain", "resolution": resolution},
            "features": feats}


HOME_WINDOWS = ((140.0, 15.0, 180.0, 75.0), (-180.0, 15.0, -100.0, 75.0))     # the clip of land_geojson


def land_world_geojson(digits: int = 3) -> dict:
    """Land for the whole world in one collection, for the local server: Natural Earth 10m inside the two home
    windows (as land_geojson("10m") gives it) and 50m outside them (the complement of the windows), so the local
    page has land under the whole of its widened view. The published pages carry the global 50m form instead."""
    inside = land_geojson("10m", digits)
    src = paths.BASEMAP / "ne_50m_land.geojson"
    fc = json.loads(src.read_text(encoding="utf-8"))
    cover = shapely.union_all([box(*w) for w in HOME_WINDOWS])
    feats = list(inside["features"])
    for f in fc["features"]:
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        part = g.difference(cover)
        if part.is_empty:
            continue
        part = shapely.set_precision(part, 10 ** -digits)
        if part.is_empty:
            continue
        feats.append({"type": "Feature", "properties": {}, "geometry": json.loads(shapely.to_geojson(part))})
    return {"type": "FeatureCollection",
            "metadata": {"source": "Natural Earth land polygons, public domain", "resolution": "10m inside "
                         "140E-100W 15N-75N, 50m outside"},
            "features": feats}


def read_json(path: Path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default
