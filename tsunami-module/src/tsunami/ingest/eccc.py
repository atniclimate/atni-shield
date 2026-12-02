"""Environment and Climate Change Canada (ECCC) weather alerts for British Columbia.

Endpoint (read live on 2026-11-30):
  https://api.weather.gc.ca/collections/weather-alerts/items?f=json&province=BC&limit=500

One feature per alerted forecast area, with a polygon. Features that carry the
same alert (code, publication time and text) are grouped into one alert that
lists its areas. Only coastal hazards are kept (coastal flooding, storm surge,
tsunami). These alerts are listed beside the tsunami status and never change,
raise or lower a tsunami level. Network failure never raises.

Data: Environment and Climate Change Canada, Open Government Licence - Canada.
"""
from __future__ import annotations

import json
from typing import Any, cast

from .. import paths
from .common import BULLETIN_STALE_S, age_seconds, iso_z, parse_iso

ALERTS_URL = "https://api.weather.gc.ca/collections/weather-alerts/items?f=json&province=BC&limit=500"
KEY_ALERTS = "eccc_alerts_bc.json"
ISSUER = "Environment Canada"
PUBLIC_URL = "https://weather.gc.ca/warnings/index_e.html?prov=bc"
ATTRIBUTION = ("Contains information licensed under the Open Government Licence - Canada "
               "(Environment and Climate Change Canada weather alerts)")
# Words in the English alert name that make an alert a coastal hazard.
COASTAL_WORDS = ("coastal flood", "storm surge", "tsunami")
KINDS = ("warning", "watch", "advisory", "statement")
ENDED = ("ended", "cancelled", "canceled", "expired")
# A site counts as inside an alerted area when its shoreline point is within
# this many degrees of the polygon (about 3 km): the points sit on the water's
# edge and the forecast polygons follow a generalized coastline.
NEAR_DEG = 0.03


def _is_json_object(text):
    try:
        data = json.loads(text)
    except ValueError as exc:
        return "not JSON: %s" % exc
    return None if isinstance(data, dict) else "not a JSON object"


def _title(text):
    return " ".join(w[:1].upper() + w[1:] for w in str(text).split())


def parse_alerts(text: str) -> list:
    """Grouped coastal alerts, each with its areas and polygons (key "_geometries", for site matching)."""
    data = json.loads(text)
    groups: dict[Any, dict[str, Any]] = {}
    for feature in data.get("features") or []:
        props = (feature or {}).get("properties") or {}
        name = str(props.get("alert_name_en") or "").strip()
        if not any(w in name.lower() for w in COASTAL_WORDS):
            continue
        if str(props.get("province") or "").upper() != "BC":
            continue
        if str(props.get("status_en") or "").strip().lower() in ENDED:
            continue
        kind = str(props.get("alert_type") or "").strip().lower()
        if kind not in KINDS:
            kind = "statement"
        body = props.get("alert_text_en") or None
        key = (props.get("alert_code"), name.lower(), props.get("publication_datetime"), body)
        g = groups.get(key)
        if g is None:
            g = groups[key] = {
                "event": _title(name), "kind": kind, "issuer": ISSUER, "country": "CA", "region": "BC",
                "headline": None, "areas": [],
                "sent": iso_z(parse_iso(props.get("publication_datetime"))),
                "effective": iso_z(parse_iso(props.get("publication_datetime"))),
                "onset": iso_z(parse_iso(props.get("validity_datetime"))),
                "expires": iso_z(parse_iso(props.get("expiration_datetime"))),
                "ends": iso_z(parse_iso(props.get("event_end_datetime"))),
                "sender": "Environment and Climate Change Canada",
                "description": body, "instruction": None,
                "zones": [], "site_ids": [], "source_url": PUBLIC_URL, "_geometries": [],
            }
        area = str(props.get("feature_name_en") or "").strip()
        seen = cast("list[str]", g["areas"])
        if area and area not in seen:
            seen.append(area)
        if feature.get("geometry"):
            cast("list[Any]", g["_geometries"]).append(feature["geometry"])
    out = []
    for g in groups.values():
        g["areas"].sort()
        g["area_text"] = "; ".join(g["areas"]) or None
        del g["areas"]
        out.append(g)
    return out


def match_sites(alerts: list, sites_path=None) -> None:
    """Fill each alert's site_ids with the BC sites whose shoreline point is in or near its polygons."""
    sites_path = sites_path if sites_path is not None else paths.SITES_GEOJSON
    try:
        from shapely.geometry import Point, shape

        with open(sites_path, encoding="utf-8") as fh:
            fc = json.loads(fh.read())
    except (OSError, ValueError, ImportError):
        return
    points = []
    for f in fc.get("features") or []:
        p = f.get("properties") or {}
        coords = (f.get("geometry") or {}).get("coordinates")
        if p.get("country") == "CA" and p.get("site_id") and isinstance(coords, list) and len(coords) >= 2:
            points.append((p["site_id"], Point(float(coords[0]), float(coords[1]))))
    for a in alerts:
        shapes = []
        for g in a.get("_geometries") or []:
            try:
                shapes.append(shape(g))
            except Exception:
                continue
        ids = [sid for sid, pt in points if any(s.distance(pt) <= NEAR_DEG for s in shapes)]
        a["site_ids"] = sorted(set(ids))


def fetch_coastal_alerts(*, cache, sites_path=None) -> dict:
    """Active ECCC coastal alerts for BC: {"alerts", "status", "record_time", "retrieved_at", "source_url", "error"}."""
    blank = {"alerts": [], "status": "unavailable", "record_time": None, "retrieved_at": None,
             "source_url": ALERTS_URL, "error": None}
    entry = cache.fetch(KEY_ALERTS, ALERTS_URL, history=True, validate=_is_json_object)
    if not entry.has_data:
        return {**blank, "error": entry.error or "no data"}
    try:
        alerts = parse_alerts(entry.text)
        match_sites(alerts, sites_path)
    except (ValueError, TypeError, AttributeError) as exc:
        return {**blank, "error": "could not parse ECCC alerts: %s" % exc}
    for a in alerts:
        a.pop("_geometries", None)
    sent = [a["sent"] for a in alerts if a["sent"]]
    ref = cache.reference_time(entry.retrieved_at)
    if entry.fresh:
        status = "ok"
    else:
        since = age_seconds(ref, entry.retrieved_at)
        status = "ok" if (since is not None and since <= BULLETIN_STALE_S) else "stale"
    return {"alerts": alerts, "status": status, "record_time": max(sent) if sent else None,
            "retrieved_at": entry.retrieved_at, "source_url": entry.source_url, "error": entry.error}


__all__ = ["fetch_coastal_alerts", "parse_alerts", "match_sites", "ATTRIBUTION"]
