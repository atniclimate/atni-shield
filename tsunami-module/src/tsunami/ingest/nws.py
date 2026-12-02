"""NWS API adapter: active tsunami alerts by forecast zone, and site -> zone lookup.

Endpoints (confirmed with one request each on 2026-11-30):
  https://api.weather.gov/alerts/active?event=Tsunami%20Warning,Tsunami%20Advisory,Tsunami%20Watch
  https://api.weather.gov/points/LAT,LON      (properties.forecastZone)
  https://api.weather.gov/zones/forecast/UGC   (zone outline, for the map; added 2026-11-30)

Only alerts with status "Actual" count. Test messages are ignored. Network
failure never raises.
"""
from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Any, cast

from .. import paths
from .common import BULLETIN_STALE_S, age_seconds, higher, iso_z, parse_iso

ALERTS_URL = ("https://api.weather.gov/alerts/active"
              "?event=Tsunami%20Warning,Tsunami%20Advisory,Tsunami%20Watch")
POINTS_URL = "https://api.weather.gov/points/%.4f,%.4f"
KEY_ALERTS = "nws_alerts_active_tsunami.json"
SITE_ZONES_FILE = paths.SITES / "site_zones.json"
SITE_AREAS_FILE = paths.SITES / "tribal_site_areas.geojson"

# First two letters of NWS marine zone codes (coastal waters, offshore, lakes).
MARINE_PREFIXES = frozenset(("AM", "AN", "GM", "LC", "LE", "LH", "LM", "LO", "LS",
                             "PH", "PK", "PM", "PS", "PZ", "SL"))

EVENT_LEVELS = {"tsunami warning": "warning", "tsunami advisory": "advisory",
                "tsunami watch": "watch"}
POLITE_DELAY_S = 0.35
# Fractions of the way from the shoreline point to the land point that are tried in turn.
INLAND_STEPS = (0.03, 0.1, 0.25, 0.5, 1.0)
_UGC_RE = re.compile(r"^[A-Z]{2}Z\d{3}$")


def _is_json_object(text):
    try:
        data = json.loads(text)
    except ValueError as exc:
        return "not JSON: %s" % exc
    return None if isinstance(data, dict) else "not a JSON object"


def _blank_alerts(error, source_url=ALERTS_URL):
    return {"zones": {}, "alerts": [], "status": "unavailable", "record_time": None,
            "retrieved_at": None, "age_seconds": None, "source_url": source_url, "error": error}


def parse_alerts(text: str) -> dict:
    """{"zones": {UGC: level}, "alerts": [...], "updated": time or None} from the API GeoJSON."""
    data = json.loads(text)
    alerts, zones = [], {}
    for feature in data.get("features") or []:
        props = (feature or {}).get("properties") or {}
        level = EVENT_LEVELS.get(str(props.get("event") or "").strip().lower())
        if level is None:
            continue
        if props.get("status") != "Actual":
            continue  # Test, Exercise, Draft
        if props.get("messageType") == "Cancel":
            continue
        ugc = [z for z in ((props.get("geocode") or {}).get("UGC") or []) if isinstance(z, str)]
        for url in props.get("affectedZones") or []:
            code = str(url).rstrip("/").rsplit("/", 1)[-1]
            if _UGC_RE.match(code) and code not in ugc:
                ugc.append(code)
        alerts.append({
            "event": props.get("event"), "level": level,
            "headline": props.get("headline") or None,
            "sent": iso_z(parse_iso(props.get("sent"))),
            "expires": iso_z(parse_iso(props.get("expires"))),
            "zones": ugc,
            "source_url": props.get("@id") or feature.get("id") or None,
            "area_text": props.get("areaDesc") or None,
        })
        for code in ugc:
            zones[code] = higher(zones.get(code), level)
    return {"zones": zones, "alerts": alerts, "updated": iso_z(parse_iso(data.get("updated")))}


def fetch_active_tsunami_alerts(*, cache) -> dict:
    """Active NWS tsunami warnings, advisories and watches by zone. Never raises on network failure."""
    entry = cache.fetch(KEY_ALERTS, ALERTS_URL, history=True, validate=_is_json_object)
    if not entry.has_data:
        return _blank_alerts(entry.error or "no data")
    try:
        parsed = parse_alerts(entry.text)
    except (ValueError, TypeError, AttributeError) as exc:
        return _blank_alerts("could not parse NWS alerts: %s" % exc, entry.source_url)
    sent = [a["sent"] for a in parsed["alerts"] if a["sent"]]
    record_time = max(sent) if sent else parsed["updated"]
    ref = cache.reference_time(entry.retrieved_at)
    if entry.fresh:
        status = "ok"
    else:
        since = age_seconds(ref, entry.retrieved_at)
        status = "ok" if (since is not None and since <= BULLETIN_STALE_S) else "stale"
    return {"zones": parsed["zones"], "alerts": parsed["alerts"], "status": status,
            "record_time": record_time, "retrieved_at": entry.retrieved_at,
            "age_seconds": age_seconds(ref, record_time),
            "source_url": entry.source_url, "error": entry.error}


# ---------------------------------------------------------------------------
# Other official coastal hazards (coastal flood, high surf, storm surge).
# These are separate NWS products. They are listed beside the tsunami status
# and never change, raise or lower a tsunami level.

COASTAL_EVENTS = ("Coastal Flood Warning", "Coastal Flood Watch", "Coastal Flood Advisory",
                  "Coastal Flood Statement", "High Surf Warning", "High Surf Advisory",
                  "Storm Surge Warning", "Storm Surge Watch")
COASTAL_AREAS = ("AK", "WA", "OR", "CA")
COASTAL_URL = ("https://api.weather.gov/alerts/active?event="
               + ",".join(e.replace(" ", "%20") for e in COASTAL_EVENTS)
               + "&area=" + ",".join(COASTAL_AREAS))
KEY_COASTAL = "nws_alerts_active_coastal.json"
_COASTAL_SET = {e.lower() for e in COASTAL_EVENTS}
# Severity order for display only (most serious first); not a tsunami level.
_COASTAL_ORDER = {"warning": 0, "watch": 1, "advisory": 2, "statement": 3}


def parse_coastal_alerts(text: str) -> dict:
    """{"alerts": [...], "updated": time or None}. Actual, non-cancel messages of COASTAL_EVENTS only."""
    data = json.loads(text)
    alerts = []
    for feature in data.get("features") or []:
        props = (feature or {}).get("properties") or {}
        event = str(props.get("event") or "").strip()
        if event.lower() not in _COASTAL_SET:
            continue
        if props.get("status") != "Actual" or props.get("messageType") == "Cancel":
            continue
        ugc = [z for z in ((props.get("geocode") or {}).get("UGC") or []) if isinstance(z, str)]
        kind = event.rsplit(" ", 1)[-1].lower()
        regions = sorted({z[:2] for z in ugc if len(z) >= 2})
        alerts.append({
            "event": event, "kind": kind, "issuer": "NWS", "country": "US",
            "region": ", ".join(regions) or None,
            "headline": props.get("headline") or None,
            "area_text": props.get("areaDesc") or None,
            "sent": iso_z(parse_iso(props.get("sent"))),
            "effective": iso_z(parse_iso(props.get("effective"))),
            "onset": iso_z(parse_iso(props.get("onset"))),
            "expires": iso_z(parse_iso(props.get("expires"))),
            "ends": iso_z(parse_iso(props.get("ends"))),
            "sender": props.get("senderName") or None,
            "description": props.get("description") or None,
            "instruction": props.get("instruction") or None,
            "zones": ugc, "site_ids": [],
            "source_url": props.get("@id") or feature.get("id") or None,
        })
    alerts.sort(key=lambda a: (_COASTAL_ORDER.get(a["kind"], 9), a["event"], a["area_text"] or ""))
    return {"alerts": alerts, "updated": iso_z(parse_iso(data.get("updated")))}


def fetch_nws_coastal_alerts(*, cache) -> dict:
    """Active NWS coastal flood, high surf and storm surge alerts for AK, WA, OR, CA. Never raises on network failure."""
    entry = cache.fetch(KEY_COASTAL, COASTAL_URL, history=True, validate=_is_json_object)
    blank = {"alerts": [], "status": "unavailable", "record_time": None, "retrieved_at": None,
             "source_url": COASTAL_URL, "error": None, "label": COASTAL_LABEL}
    if not entry.has_data:
        return {**blank, "error": entry.error or "no data"}
    try:
        parsed = parse_coastal_alerts(entry.text)
    except (ValueError, TypeError, AttributeError) as exc:
        return {**blank, "error": "could not parse NWS alerts: %s" % exc}
    sent = [a["sent"] for a in parsed["alerts"] if a["sent"]]
    ref = cache.reference_time(entry.retrieved_at)
    if entry.fresh:
        status = "ok"
    else:
        since = age_seconds(ref, entry.retrieved_at)
        status = "ok" if (since is not None and since <= BULLETIN_STALE_S) else "stale"
    return {"alerts": parsed["alerts"], "status": status,
            "record_time": max(sent) if sent else parsed["updated"],
            "retrieved_at": entry.retrieved_at, "source_url": entry.source_url,
            "error": entry.error, "label": COASTAL_LABEL}


COASTAL_LABEL = ("Official coastal alerts from the US National Weather Service and Environment Canada "
                 "(coastal flood, high surf, storm surge). Separate from the tsunami status; they do not change it.")


def fetch_active_coastal_alerts(*, cache) -> dict:
    """Official coastal alerts from every issuer: NWS (AK, WA, OR, CA) and Environment Canada (BC).

    One list, most serious first, each alert naming its issuer. "sources" says
    how each issuer's fetch went, so a missing one is stated and never hidden.
    The overall status is "ok" when at least one issuer answered, "stale" when
    only cached answers were available, "unavailable" when none answered.
    """
    from . import eccc

    parts: list[tuple[str, str, dict[str, Any]]] = [("nws", "US National Weather Service", fetch_nws_coastal_alerts(cache=cache))]
    try:
        parts.append(("eccc", "Environment Canada", eccc.fetch_coastal_alerts(cache=cache)))
    except Exception as exc:  # one issuer must not take the other down
        parts.append(("eccc", "Environment Canada", {
            "alerts": [], "status": "unavailable", "record_time": None, "retrieved_at": None,
            "source_url": eccc.ALERTS_URL, "error": "adapter error: %s: %s" % (type(exc).__name__, str(exc)[:200])}))
    alerts = []
    for _id, _label, got in parts:
        alerts.extend(got.get("alerts") or [])
    alerts.sort(key=lambda a: (_COASTAL_ORDER.get(a.get("kind"), 9), a.get("issuer") or "", a.get("event") or "",
                               a.get("area_text") or ""))
    statuses = [got.get("status") for _id, _label, got in parts]
    status = "ok" if "ok" in statuses else "stale" if "stale" in statuses else "unavailable"
    times = [t for _id, _label, got in parts if (t := got.get("record_time"))]
    fetched = [t for _id, _label, got in parts if (t := got.get("retrieved_at"))]
    return {"alerts": alerts, "status": status,
            "record_time": max(times) if times else None,
            "retrieved_at": max(fetched) if fetched else None,
            "source_url": COASTAL_URL, "error": None, "label": COASTAL_LABEL,
            "sources": [{"id": _id, "label": _label, "status": got.get("status"), "error": got.get("error"),
                         "retrieved_at": got.get("retrieved_at"), "source_url": got.get("source_url")}
                        for _id, _label, got in parts],
            "attributions": [eccc.ATTRIBUTION]}


# ---------------------------------------------------------------------------
# NWS zone outlines of the coastal alerts in force (geometry only).
# The alerts name public forecast zones (UGC) and carry no geometry of their
# own, so the map draws each zone's official outline from
# api.weather.gov/zones/forecast/<UGC>. Outlines change rarely: a stored copy
# is reused for a week. They are simplified for the map (about 500 m) and
# never used for anything but drawing. US public data, T0.

ZONE_URL = "https://api.weather.gov/zones/forecast/%s"
ZONE_MAX_AGE_S = 7 * 24 * 3600
ZONE_SIMPLIFY_DEG = 0.005
ZONE_DIGITS = 4
ZONE_LIMIT = 80
ZONE_ATTRIBUTION = "Zone outlines: US National Weather Service (api.weather.gov), simplified for the map."


def zone_key(code: str) -> str:
    return "nws_zone_%s.json" % re.sub(r"[^A-Za-z0-9_-]", "_", str(code))


def _round_coords(c, digits):
    if isinstance(c, (list, tuple)) and c and isinstance(c[0], (int, float)):
        return [round(float(c[0]), digits), round(float(c[1]), digits)]
    return [_round_coords(x, digits) for x in c]


def zone_outline(text: str, *, tolerance: float = ZONE_SIMPLIFY_DEG, digits: int = ZONE_DIGITS):
    """(geometry dict, name) of a /zones/forecast/<UGC> answer, simplified, or (None, None)."""
    try:
        from shapely.geometry import mapping, shape

        data = json.loads(text)
        geom = shape(data["geometry"])
        name = (data.get("properties") or {}).get("name") or None
    except Exception:
        return None, None
    if geom.is_empty or geom.geom_type not in ("Polygon", "MultiPolygon"):
        return None, None
    small = geom.simplify(tolerance, preserve_topology=True)
    if small.is_empty:
        return None, None
    m = mapping(small)
    return {"type": m["type"], "coordinates": _round_coords(m["coordinates"], digits)}, name


def coastal_zone_shapes(coastal: dict | None, *, cache, delay_s: float = POLITE_DELAY_S,
                        limit: int = ZONE_LIMIT) -> dict:
    """GeoJSON outlines of the NWS public zones named by the coastal alerts in force.

    Only geometry and the zone name travel; which alert covers a zone stays in
    the state payload. A zone whose outline could not be fetched is listed in
    "missing" (the map then keeps its rings on those places). Never raises.
    """
    codes = []
    for a in (coastal or {}).get("alerts") or []:
        if (a or {}).get("issuer") != "NWS":
            continue
        for z in a.get("zones") or []:
            if isinstance(z, str) and _UGC_RE.match(z) and not is_marine_zone(z) and z not in codes:
                codes.append(z)
    features, missing, fetched = [], [], []
    requests = 0
    for code in codes[:limit]:
        url = ZONE_URL % code
        stored = cache.load(zone_key(code))
        if not (stored is not None and stored.source_url == url) and requests and delay_s and not cache.replay:
            time.sleep(delay_s)
        if not (stored is not None and stored.source_url == url):
            requests += 1
        entry = cache.fetch(zone_key(code), url, max_age_s=ZONE_MAX_AGE_S, validate=_is_json_object)
        geom, name = zone_outline(entry.text) if entry.has_data else (None, None)
        if geom is None:
            missing.append(code)
            continue
        fetched.append(entry.retrieved_at)
        features.append({"type": "Feature",
                         "properties": {"zone": code, "name": name, "source_url": entry.source_url,
                                        "retrieved_at": entry.retrieved_at},
                         "geometry": geom})
    missing.extend(codes[limit:])
    return {"type": "FeatureCollection", "tier": "T0", "attribution": ZONE_ATTRIBUTION,
            "simplified_deg": ZONE_SIMPLIFY_DEG, "missing": missing,
            "retrieved_at": max(fetched) if fetched else None, "features": features}


# ---------------------------------------------------------------------------
# site -> zone


def point_key(site_id: str) -> str:
    return "nws_point_%s.json" % re.sub(r"[^A-Za-z0-9_-]", "_", str(site_id))


def zone_from_point(text: str):
    """UGC public forecast zone from a /points response, or None."""
    try:
        props = json.loads(text).get("properties") or {}
    except (ValueError, AttributeError):
        return None
    code = str(props.get("forecastZone") or "").rstrip("/").rsplit("/", 1)[-1]
    return code if _UGC_RE.match(code) else None


def _load_store(path: Path) -> dict:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    sites = data.get("sites") if isinstance(data, dict) else None
    return sites if isinstance(sites, dict) else {}


def _save_store(path: Path, sites: dict) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"description": "NWS public forecast zone (UGC) per site, from api.weather.gov/points. T0 public data.",
               "tier": "T0", "sites": sites}
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(payload, indent=1, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def is_marine_zone(code) -> bool:
    return bool(code) and code[:2] in MARINE_PREFIXES


def area_points(path=None) -> dict:
    """{site_id: (lat, lon)} of a point inside each site's land area polygon.

    A shoreline point often falls in an NWS marine zone (PKZ, PZZ). Tsunami
    alerts are issued for public land zones, so the lookup falls back to a
    point inside the site's own area. Returns {} when the layer is absent.
    """
    path = Path(path) if path is not None else SITE_AREAS_FILE
    try:
        from shapely.geometry import shape

        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, ImportError):
        return {}
    out = {}
    for feature in data.get("features") or []:
        try:
            site_id = (feature.get("properties") or {}).get("site_id")
            geom = shape(feature["geometry"])
            if geom.geom_type == "MultiPolygon":
                geom = max(geom.geoms, key=lambda g: g.area)
            point = geom.representative_point()
        except Exception:
            continue
        if site_id:
            out[site_id] = (round(point.y, 5), round(point.x, 5))
    return out


def site_zones(sites: list, *, cache, store_path=None, delay_s: float = POLITE_DELAY_S,
               land_points=None, retry_failed: bool = False) -> dict:
    """NWS public forecast zone (UGC) per site_id, or None when there is none or the lookup failed.

    The shoreline point is asked first. When it lies in a marine zone, points
    toward the inside of the site's land area are asked in turn
    (site["land_lat"], site["land_lon"] when given, otherwise from the site
    area layer) and the first public zone met is kept. A marine zone is never
    returned as the public zone. A site whose "country" is given and is not
    "US" has no NWS zone and is not asked.

    Answers are kept in data/cache/sites/site_zones.json, including "no public
    zone" answers, and a site that has an answer is never asked again (unless
    retry_failed is set). A lookup that failed on the network is not stored and
    is tried again next time. In replay mode only stored answers are read.
    """
    store_path = Path(store_path) if store_path is not None else SITE_ZONES_FILE
    store = _load_store(store_path)
    out = {}
    state = {"requests": 0, "unsaved": 0}

    def ask(key, lat, lon):
        """(entry or None, conclusive). Conclusive: the API answered for this point."""
        url = POINTS_URL % (float(lat), float(lon))
        stored = cache.load(key)
        if stored is not None and (stored.source_url == url or cache.replay):
            return stored, True
        if cache.replay:
            return None, False
        if state["requests"] and delay_s:
            time.sleep(delay_s)
        state["requests"] += 1
        entry = cache.fetch(key, url, validate=_is_json_object)
        if entry.fresh and entry.has_data:
            return entry, True
        # 404: the point is outside NWS coverage. That is an answer, not a failure.
        return None, entry.http_status == 404 and not entry.has_data

    def keep(site_id, record):
        if cache.replay:
            return
        store[site_id] = record
        state["unsaved"] += 1
        if state["unsaved"] >= 10:
            _save_store(store_path, store)
            state["unsaved"] = 0

    for site in sites or []:
        site_id = site.get("site_id")
        if site_id is None:
            continue
        lat, lon = site.get("shore_lat"), site.get("shore_lon")
        country = site.get("country")
        if country is not None and country != "US":
            out[site_id] = None
            continue
        known = store.get(site_id)
        if (isinstance(known, dict) and known.get("shore_lat") == lat and known.get("shore_lon") == lon
                and (known.get("zone") or not retry_failed)):
            out[site_id] = known.get("zone")
            continue
        if lat is None or lon is None:
            out[site_id] = None
            continue
        # cast: the type checker would otherwise treat record["zone"] as always None (record.update() fills it).
        record = cast("dict[str, Any]", {"zone": None, "marine_zone": None, "basis": None,
                  "shore_lat": lat, "shore_lon": lon, "source_url": None, "retrieved_at": None})
        entry, conclusive = ask(point_key(site_id), lat, lon)
        zone = zone_from_point(entry.text) if entry is not None else None
        if zone and not is_marine_zone(zone):
            record.update(zone=zone, basis="shore_point", source_url=entry.source_url,
                          retrieved_at=entry.retrieved_at)
        else:
            if zone:
                record["marine_zone"] = zone
                record.update(source_url=entry.source_url, retrieved_at=entry.retrieved_at)
            land = None
            if site.get("land_lat") is not None and site.get("land_lon") is not None:
                land = (site["land_lat"], site["land_lon"])
            elif zone:
                if land_points is None:
                    land_points = area_points()
                land = land_points.get(site_id)
            if land is not None:
                # Step from the shore toward the land point and keep the first
                # public zone met, so a large area that reaches far inland is
                # still given its coastal zone.
                for index, fraction in enumerate(INLAND_STEPS):
                    plat = float(lat) + (float(land[0]) - float(lat)) * fraction
                    plon = float(lon) + (float(land[1]) - float(lon)) * fraction
                    suffix = "_land" if fraction >= 1.0 else "_step%d" % index
                    entry2, answered = ask(point_key(site_id + suffix), plat, plon)
                    conclusive = conclusive and answered
                    zone2 = zone_from_point(entry2.text) if entry2 is not None else None
                    if zone2 and not is_marine_zone(zone2):
                        record.update(zone=zone2, basis="toward_area_point", fraction=fraction,
                                      land_lat=round(plat, 4), land_lon=round(plon, 4),
                                      source_url=entry2.source_url, retrieved_at=entry2.retrieved_at)
                        break
        out[site_id] = record["zone"]
        if record["zone"]:
            keep(site_id, record)
        elif conclusive:
            record["basis"] = "no_public_zone"
            record["checked_at"] = iso_z(cache.now())
            keep(site_id, record)
    if state["unsaved"]:
        _save_store(store_path, store)
    return out


__all__ = ["fetch_active_tsunami_alerts", "fetch_active_coastal_alerts", "fetch_nws_coastal_alerts",
           "parse_coastal_alerts", "coastal_zone_shapes", "zone_outline", "zone_key",
           "site_zones", "parse_alerts", "zone_from_point", "point_key"]
