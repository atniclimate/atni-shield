"""USGS earthquake adapter: FDSN GeoJSON detail and summary feeds -> contract `event`.

Sources (docs/SOURCES.md):
  detail: https://earthquake.usgs.gov/fdsnws/event/1/query?eventid=ID&format=geojson
  feeds:  https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/NAME.geojson

Nothing is filled in that the record lacks. Network failure never raises.
"""
from __future__ import annotations

import json

from .common import BULLETIN_STALE_S, age_seconds, iso_from_epoch_ms, to_float

DETAIL_URL = "https://earthquake.usgs.gov/fdsnws/event/1/query?eventid=%s&format=geojson"
FEED_URL = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/%s.geojson"
EVENT_PAGE = "https://earthquake.usgs.gov/earthquakes/eventpage/%s"

# significant_day lagged about an hour behind during the 2026-11-30 event, so
# the M4.5+ feeds are polled as well.
FEEDS = ("significant_day", "4.5_hour", "4.5_day")

OPEN_MAGNITUDE = 6.5
EVENT_STALE_S = BULLETIN_STALE_S

# Generous outline of the Pacific basin, longitude on a 0..360 axis. Used only
# to decide whether a large earthquake opens an event; erring wide is safe.
PACIFIC_RING = [
    (117, 22), (120, 30), (127, 40), (135, 50), (140, 60), (160, 66), (192, 66),
    (210, 62), (222, 61.5), (235, 60), (240, 50), (245, 40), (250, 32), (255, 25),
    (262, 18), (268, 15.5), (272, 13.5), (276, 10), (280, 8.6), (283, 7.5),
    (284, 2), (285, -5), (290, -18), (291, -35), (292, -55), (292, -62),
    (150, -62), (146, -44), (142, -30), (135, -12), (125, -9), (118, 0), (117, 8),
]


def detail_key(event_id: str) -> str:
    return "usgs_detail_%s.json" % event_id


def feed_key(name: str) -> str:
    return "usgs_feed_%s.json" % name


def in_pacific_basin(latitude, longitude) -> bool:
    """True when the point is inside the generous Pacific outline. None is False."""
    if latitude is None or longitude is None:
        return False
    x = float(longitude) % 360.0
    y = float(latitude)
    inside = False
    n = len(PACIFIC_RING)
    for i in range(n):
        x1, y1 = PACIFIC_RING[i]
        x2, y2 = PACIFIC_RING[(i + 1) % n]
        if (y1 > y) != (y2 > y):
            if x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
                inside = not inside
    return inside


def _blank_event(event_id, source_url):
    return {
        "event_id": event_id, "source": "usgs", "source_url": source_url,
        "retrieved_at": None, "origin_time": None, "updated": None,
        "latitude": None, "longitude": None, "depth_km": None,
        "magnitude": None, "magnitude_type": None, "place": None,
        "tsunami_flag": None, "review_status": None,
        "moment_tensor": None, "finite_fault": None,
        "replay": False, "fixture": None,
        "status": "unavailable", "record_time": None, "age_seconds": None, "error": None,
    }


def _preferred(products):
    """The product with the highest preferredWeight (USGS lists it first)."""
    best = None
    for p in products or []:
        if not isinstance(p, dict):
            continue
        if best is None or (p.get("preferredWeight") or 0) > (best.get("preferredWeight") or 0):
            best = p
    return best


def _moment_tensor(products):
    mt = _preferred((products or {}).get("moment-tensor"))
    if mt is None:
        return None
    props = mt.get("properties") or {}
    planes = []
    for n in ("1", "2"):
        plane = {k: to_float(props.get("nodal-plane-%s-%s" % (n, k))) for k in ("strike", "dip", "rake")}
        if all(v is not None for v in plane.values()):
            planes.append(plane)
    return {
        "scalar_moment_nm": to_float(props.get("scalar-moment")),
        "percent_double_couple": to_float(props.get("percent-double-couple")),
        "nodal_planes": planes,
        "evaluation": props.get("evaluation-status") or None,
    }


def _finite_fault(products, event_id):
    ff = _preferred((products or {}).get("finite-fault"))
    if ff is None:
        return None
    updated = iso_from_epoch_ms(ff.get("updateTime"), millis=False)
    props = ff.get("properties") or {}
    note = "USGS finite-fault product %s" % (ff.get("code") or "(no code)")
    if updated:
        note += ", updated %s" % updated
    plane = {k: to_float(props.get("model-" + k)) for k in ("strike", "dip", "rake")}
    if all(v is not None for v in plane.values()):
        note += "; model plane strike %g dip %g rake %g" % (plane["strike"], plane["dip"], plane["rake"])
    files = {}
    contents = ff.get("contents") or {}
    for name in ("FFM.geojson", "basic_inversion.param", "surface_deformation.disp", "complete_inversion.fsp"):
        url = (contents.get(name) or {}).get("url") if isinstance(contents.get(name), dict) else None
        if isinstance(url, str) and url.startswith("https://earthquake.usgs.gov/"):
            files[name] = url
    # source_url and note are the contract fields. The rest are the published
    # model parameters, copied as given (None when the product lacks them).
    return {
        "source_url": (EVENT_PAGE % event_id) + "/finite-fault", "note": note,
        "product_code": ff.get("code") or None, "updated": updated,
        "strike": plane["strike"], "dip": plane["dip"], "rake": plane["rake"],
        "length_km": to_float(props.get("model-length")),
        "width_km": to_float(props.get("model-width")),
        "top_depth_km": to_float(props.get("model-top")),
        "max_slip_m": to_float(props.get("maximum-slip")),
        "scalar_moment_nm": to_float(props.get("scalar-moment")),
        "derived_magnitude": to_float(props.get("derived-magnitude")),
        "segments": to_float(props.get("segments")),
        "review_status": props.get("review-status") or None,
        "files": files,
    }


def event_from_feature(feature: dict, *, source_url, retrieved_at) -> dict:
    """Contract `event` from one USGS GeoJSON feature (detail or summary)."""
    props = feature.get("properties") or {}
    event_id = feature.get("id") or ((props.get("net") or "") + (props.get("code") or "")) or None
    out = _blank_event(event_id, source_url)
    coords = ((feature.get("geometry") or {}).get("coordinates") or [None, None, None])
    coords = list(coords) + [None] * (3 - len(coords))
    tsunami = props.get("tsunami")
    products = props.get("products")
    out.update({
        "retrieved_at": retrieved_at,
        "origin_time": iso_from_epoch_ms(props.get("time")),
        "updated": iso_from_epoch_ms(props.get("updated")),
        "longitude": to_float(coords[0]),
        "latitude": to_float(coords[1]),
        "depth_km": to_float(coords[2]),
        "magnitude": to_float(props.get("mag")),
        "magnitude_type": props.get("magType") or None,
        "place": props.get("place") or None,
        "tsunami_flag": tsunami if tsunami in (0, 1) else None,
        "review_status": props.get("status") or None,
        "moment_tensor": _moment_tensor(products) if products else None,
        "finite_fault": _finite_fault(products, event_id) if products else None,
    })
    out["record_time"] = out["updated"] or out["origin_time"]
    return out


def _is_feature(text):
    try:
        data = json.loads(text)
    except ValueError as exc:
        return "not JSON: %s" % exc
    if not isinstance(data, dict) or data.get("type") not in ("Feature", "FeatureCollection"):
        return "not a GeoJSON feature"
    return None


def _finish(out, entry, cache, stale_after):
    """Fill the adapter status fields from a cache entry."""
    ref = cache.reference_time(entry.retrieved_at)
    out["age_seconds"] = age_seconds(ref, out.get("record_time"))
    out["error"] = entry.error
    out["replay"] = bool(cache.replay)
    if cache.replay:
        out["fixture"] = entry.key
    if entry.fresh:
        out["status"] = "ok"
    else:
        since = age_seconds(ref, entry.retrieved_at)
        out["status"] = "ok" if (since is not None and since <= stale_after) else "stale"
    return out


def fetch_event(event_id: str, *, cache) -> dict:
    """USGS detail for one event as a contract `event`. Never raises on network failure."""
    url = DETAIL_URL % event_id
    entry = cache.fetch(detail_key(event_id), url, history=True, validate=_is_feature)
    if not entry.has_data:
        out = _blank_event(event_id, url)
        out["error"] = entry.error or "no data"
        out["replay"] = bool(cache.replay)
        return out
    try:
        feature = json.loads(entry.text)
        out = event_from_feature(feature, source_url=entry.source_url, retrieved_at=entry.retrieved_at)
    except (ValueError, TypeError, AttributeError) as exc:
        out = _blank_event(event_id, url)
        out["error"] = "could not parse USGS detail: %s" % exc
        return out
    if not out.get("event_id"):
        out["event_id"] = event_id
    return _finish(out, entry, cache, EVENT_STALE_S)


def open_reason(event: dict):
    """Why an earthquake opens a tsunami event, or None when it does not."""
    if event.get("tsunami_flag") == 1:
        return "tsunami_flag"
    mag = event.get("magnitude")
    if mag is not None and mag >= OPEN_MAGNITUDE and in_pacific_basin(
            event.get("latitude"), event.get("longitude")):
        return "magnitude_pacific"
    return None


def poll_feeds(*, cache, detail: bool = True) -> dict:
    """Poll the summary feeds. Returns {"events": [event], "feeds": [route status]}.

    An event opens when its tsunami flag is 1, or its magnitude is at least 6.5
    inside the Pacific basin. Events are newest first.
    """
    opened = {}
    feeds = []
    for name in FEEDS:
        url = FEED_URL % name
        entry = cache.fetch(feed_key(name), url, validate=_is_feature)
        route = {"route": "usgs_feed_" + name, "source_url": entry.source_url or url,
                 "retrieved_at": entry.retrieved_at, "ok": bool(entry.fresh and entry.has_data),
                 "error": entry.error, "count": None}
        feeds.append(route)
        if not entry.has_data:
            continue
        try:
            data = json.loads(entry.text)
            features = data.get("features") or []
        except (ValueError, AttributeError) as exc:
            route["ok"] = False
            route["error"] = "could not parse feed: %s" % exc
            continue
        route["count"] = len(features)
        for feature in features:
            if not isinstance(feature, dict):
                continue
            if ((feature.get("properties") or {}).get("type") or "earthquake") != "earthquake":
                continue
            ev = event_from_feature(feature, source_url=entry.source_url,
                                    retrieved_at=entry.retrieved_at)
            reason = open_reason(ev)
            if reason is None or not ev.get("event_id"):
                continue
            ev = _finish(ev, entry, cache, EVENT_STALE_S)
            ev["opened_because"] = reason
            known = opened.get(ev["event_id"])
            if known is None or (ev.get("updated") or "") > (known.get("updated") or ""):
                opened[ev["event_id"]] = ev
    events = []
    for event_id, ev in opened.items():
        if detail:
            full = fetch_event(event_id, cache=cache)
            if full.get("status") != "unavailable":
                # The detail record can be newer; keep the opening reason either way.
                full["opened_because"] = open_reason(full) or ev["opened_because"]
                ev = full
        events.append(ev)
    events.sort(key=lambda e: e.get("origin_time") or "", reverse=True)
    return {"events": events, "feeds": feeds}


def detect_events(*, cache) -> list:
    """Open events from the USGS summary feeds, as contract `event` records."""
    return poll_feeds(cache=cache)["events"]


__all__ = ["fetch_event", "detect_events", "poll_feeds", "event_from_feature",
           "in_pacific_basin", "open_reason", "detail_key", "feed_key"]