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


def build_sites(eta_fc: dict, official: dict | None, impact: dict | None,
                site_zones: dict | None = None) -> dict:
    """Site view: ETA rows plus official level, model band and their relation."""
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
        p.update(precedence.apply(p, official, imp, (site_zones or {}).get(p["site_id"])))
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


def build_comparison(sites_fc: dict, official: dict | None) -> dict:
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
            "source_url": payload.get("source_url"), "error": payload.get("error")}


def build_state(*, mode: str, event: dict | None, official: dict | None, observations: dict | None,
                impact: dict | None, sites_fc: dict, validation: dict | None, now: datetime) -> dict:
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
            basis = s["retrieved_at"] if s["id"] in ("usgs_event", "ntwc_bulletin") else s["record_time"]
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
        "comparison": build_comparison(sites_fc, official),
        "local_source": {"active": bool(local.get("active")), "message": LOCAL_MESSAGE,
                         "nearest_site_km": local.get("nearest_site_km")},
        "impact_summary": None if not impact else {
            "methods": impact.get("methods"), "thresholds": impact.get("thresholds"),
            "source": impact.get("source")},
        "labels": {"unofficial": precedence.UNOFFICIAL_LABEL, "eta_definition": ETA_DEFINITION,
                   "official_first": OFFICIAL_FIRST},
        "validation": val,
    }


def land_geojson(resolution: str = "50m", digits: int = 3) -> dict:
    """Natural Earth land clipped to the North Pacific, for the offline basemap."""
    src = paths.BASEMAP / f"ne_{resolution}_land.geojson"
    fc = json.loads(src.read_text(encoding="utf-8"))
    windows = [box(140.0, 15.0, 180.0, 75.0), box(-180.0, 15.0, -100.0, 75.0)]
    feats = []
    for f in fc["features"]:
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        for w in windows:
            part = g.intersection(w)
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


def read_json(path: Path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default
