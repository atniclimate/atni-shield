"""Official coastal flood thresholds from the NOAA CO-OPS MetaData API (MDAPI).

Separate from the tsunami status: nothing here reads, sets or changes a tsunami
alert level. Not wired into any payload yet.

Two documents per station, always requested with units=metric (the default is feet):
  .../stations/<id>/floodlevels.json   six thresholds and an action level
  .../stations/<id>/datums.json        datum values, including MLLW

The floodlevels values sit on the station-datum (STND) scale. Height above MLLW
is the value minus the station's MLLW datum value, both in metres. If the MLLW
value is absent the above-MLLW numbers are None and the record says why.

Issuers stay separate: nos_* are NOAA NOS (CO-OPS) thresholds, nws_* are NWS
thresholds. They are never merged and are not claimed equal to NWPS stages,
whose datum differs by gauge. The action level is not a flood category.
These are tide-plus-surge impact thresholds, not tsunami criteria.

Record status: "ok" (both documents usable), "partial" (thresholds read, MLLW
datum unusable so above-MLLW is None), "unavailable" (thresholds not available:
404, network error, bad or non-metric response). Values are never invented.
"""
from __future__ import annotations

import json
from typing import Any

from .common import to_float

MDAPI_BASE = "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/%s/%s.json?units=metric"

THRESHOLDS = (
    ("nos_minor", "NOS", "minor"), ("nos_moderate", "NOS", "moderate"), ("nos_major", "NOS", "major"),
    ("nws_minor", "NWS", "minor"), ("nws_moderate", "NWS", "moderate"), ("nws_major", "NWS", "major"),
)
ACTION_KEY = "action"
LEVEL_KEYS = tuple(k for k, _, _ in THRESHOLDS) + (ACTION_KEY,)
_ISSUER = {k: i for k, i, _ in THRESHOLDS}

CAUTION = ("Official tide-plus-surge flood thresholds, not tsunami criteria. NOS and NWS values are "
           "separate. The action level is not a flood category.")
METRIC_NAMES = ("meters", "metres", "metric", "m")


def floodlevels_url(station_id):
    return MDAPI_BASE % (station_id, "floodlevels")


def datums_url(station_id):
    return MDAPI_BASE % (station_id, "datums")


def floodlevels_key(station_id):
    return "coops_floodlevels_%s.json" % station_id


def datums_key(station_id):
    return "coops_datums_%s.json" % station_id


def _r3(value):
    return None if value is None else round(float(value), 3)


def _load_json(text):
    """(dict, None) or (None, reason)."""
    if text is None:
        return None, "no document"
    try:
        data = json.loads(text)
    except (ValueError, TypeError) as exc:
        return None, "not JSON: %s" % exc
    if not isinstance(data, dict):
        return None, "unexpected response"
    return data, None


def _has_metric_marker(url):
    return bool(url) and "units=metric" in url


def _mllw_from_datums(datums):
    """(value_m or None, reason or None) from a parsed datums document."""
    units = str(datums.get("units") or "").strip().lower()
    if units not in METRIC_NAMES:
        return None, "datums units are %r, not metric" % (datums.get("units"),)
    for item in datums.get("datums") or []:
        if isinstance(item, dict) and item.get("name") == "MLLW":
            value = to_float(item.get("value"))
            if value is None:
                return None, "MLLW datum value not reported"
            return value, None
    return None, "MLLW datum not in the datums document"


def _blank_levels():
    return {k: {"issuer": _ISSUER.get(k), "is_flood_category": k != ACTION_KEY,
               "station_datum_m": None, "above_mllw_m": None} for k in LEVEL_KEYS}


def parse_station(station_id, floodlevels_text, datums_text, *, floodlevels_source_url,
                  floodlevels_retrieved_at, datums_source_url, datums_retrieved_at,
                  floodlevels_error=None, datums_error=None) -> dict:
    """One record per station from the two JSON bodies. Pure: never reads the clock.

    A text of None means that document was not obtained (floodlevels_error and
    datums_error then say why).
    """
    out = {
        "station_id": station_id, "status": "unavailable", "error": None,
        "datum": "MLLW", "datum_value_m": None, "units": "m",
        "levels": _blank_levels(), "above_mllw_note": None,
        "floodlevels_source": {"source_url": floodlevels_source_url,
                               "retrieved_at": floodlevels_retrieved_at, "error": floodlevels_error},
        "datums_source": {"source_url": datums_source_url,
                          "retrieved_at": datums_retrieved_at, "error": datums_error},
        "caution": CAUTION,
    }
    # Thresholds document.
    flood, why = _load_json(floodlevels_text)
    if flood is None:
        out["error"] = "thresholds not available: %s" % (floodlevels_error or why)
        out["above_mllw_note"] = "no thresholds to convert"
        _read_datum(out, datums_text, datums_source_url, datums_error)
        return out
    if not _has_metric_marker(floodlevels_source_url):
        out["error"] = ("thresholds refused: source_url lacks units=metric, so the values may be feet "
                        "(the floodlevels body carries no units field)")
        out["above_mllw_note"] = "units not confirmed metric"
        return out
    for key in LEVEL_KEYS:
        out["levels"][key]["station_datum_m"] = _r3(to_float(flood.get(key)))
    # Datum document.
    _read_datum(out, datums_text, datums_source_url, datums_error)
    mllw = out["datum_value_m"]
    if mllw is None:
        out["status"] = "partial"
        out["above_mllw_note"] = out["above_mllw_note"] or "MLLW datum unavailable"
        return out
    for key in LEVEL_KEYS:
        raw = out["levels"][key]["station_datum_m"]
        out["levels"][key]["above_mllw_m"] = None if raw is None else _r3(raw - mllw)
    out["status"] = "ok"
    return out


def _read_datum(out, datums_text, url, error):
    """Fill datum_value_m, or above_mllw_note with the reason. Never guesses."""
    datums, why = _load_json(datums_text)
    if datums is None:
        out["above_mllw_note"] = "MLLW datum unavailable: %s" % (error or why)
        return
    if not _has_metric_marker(url):
        out["above_mllw_note"] = "MLLW datum refused: source_url lacks units=metric"
        return
    value, why = _mllw_from_datums(datums)
    if value is None:
        out["above_mllw_note"] = "MLLW datum unavailable: %s" % why
        return
    out["datum_value_m"] = _r3(value)
    out["above_mllw_note"] = None


def categories(record) -> dict:
    """Which categories a record has: {"nos": [...], "nws": [...], "action": bool}."""
    levels = record.get("levels") or {}
    found: dict[str, Any] = {"nos": [], "nws": []}
    for key, issuer, name in THRESHOLDS:
        if (levels.get(key) or {}).get("station_datum_m") is not None:
            found[issuer.lower()].append(name)
    found["action"] = (levels.get(ACTION_KEY) or {}).get("station_datum_m") is not None
    return found


def _validator(text):
    data, why = _load_json(text)
    return why if data is None else None


def fetch_station(station_id, *, cache) -> dict:
    """Fetch both documents (units=metric) and return the record. Never raises."""
    f_url, d_url = floodlevels_url(station_id), datums_url(station_id)
    f = cache.fetch(floodlevels_key(station_id), f_url, validate=_validator)
    d = cache.fetch(datums_key(station_id), d_url, validate=_validator)
    f_time = f.retrieved_at
    d_time = d.retrieved_at
    if f_time is None and not cache.replay:
        f_time = _now_iso(cache)  # time of the failed attempt
    if d_time is None and not cache.replay:
        d_time = _now_iso(cache)
    return parse_station(
        station_id, f.text, d.text,
        floodlevels_source_url=f.source_url or f_url, floodlevels_retrieved_at=f_time,
        datums_source_url=d.source_url or d_url, datums_retrieved_at=d_time,
        floodlevels_error=f.error, datums_error=d.error)


def _now_iso(cache):
    from .common import iso_z
    return iso_z(cache.now())


def fetch_stations(station_ids, *, cache) -> dict:
    """{"stations": [record, ...]} for the ids; one bad station never stops the others."""
    records = []
    for sid in station_ids:
        try:
            records.append(fetch_station(sid, cache=cache))
        except Exception as exc:
            rec = parse_station(sid, None, None, floodlevels_source_url=floodlevels_url(sid),
                                floodlevels_retrieved_at=None, datums_source_url=datums_url(sid),
                                datums_retrieved_at=None,
                                floodlevels_error="adapter error: %s: %s" % (type(exc).__name__, str(exc)[:200]))
            records.append(rec)
    return {"stations": records}


__all__ = ["parse_station", "categories", "fetch_station", "fetch_stations", "floodlevels_url",
           "datums_url", "THRESHOLDS", "LEVEL_KEYS"]
