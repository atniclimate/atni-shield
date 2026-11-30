"""Water-level observations: NOAA CO-OPS one-minute tide gauges and NDBC DART buoys.

Contract: docs/CONTRACT.md section 6. Every station returns status
ok / stale / unavailable. Stale means the newest sample is older than 1200 s
at retrieval time. Missing values stay None. Network failure never raises.

Detiding
  "predictions": observed level minus the station's CO-OPS tide prediction at
      the same minute, then minus a slow trend (at most quadratic) fitted to
      that difference over the window. The trend is weather and other
      non-tidal water level; its value at the newest sample is reported as
      non_tidal_offset_m. What is left is the short-period residual.
  "high-pass": no predictions available (and all DART buoys): a low-order
      polynomial is fitted to the last 6 hours and subtracted. This is a rough
      detide; it also removes any slow part of a tsunami signal.

Suspect samples: one-minute gauge data is unverified and has single-sample
glitches. An isolated sample more than 0.5 m away from both neighbours, when
those neighbours agree with each other, keeps its level in the series but gets
no residual and is listed in suspect_samples. Nothing is altered or filled in.

The residual is an observation-derived number, not a forecast. DART bottom
pressure sensors also record the earthquake's seismic waves in the first
minutes after the origin time; that part of a residual is not a tsunami.
"""
from __future__ import annotations

import json
import statistics
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

import numpy as np

from .common import OBSERVATION_STALE_S, UTC, age_seconds, iso_z, parse_iso, to_float

COOPS_URL = ("https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
             "?begin_date=%s&end_date=%s&station=%s&product=%s&datum=MLLW"
             "&time_zone=gmt&units=metric&format=json%s&application=ATNI_SHIELD")
DART_URL = "https://www.ndbc.noaa.gov/data/realtime2/%s.dart"

SERIES_HOURS = 6
MIN_PRE_EVENT_SAMPLES = 10

# Station ids, names and positions as returned by the CO-OPS metadata API
# (https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=waterlevels)
# on 2026-11-30. All 22 ids in docs/SOURCES.md were found there.
TIDE_GAUGES = (
    ("9461380", "Adak Island", 51.860638, -176.63759, "AK"),
    ("9461710", "Atka", 52.231945, -174.1725, "AK"),
    ("9462450", "Nikolski", 52.94061, -168.8713, "AK"),
    ("9462620", "Unalaska", 53.879196, -166.5403, "AK"),
    ("9459450", "Sand Point", 55.331722, -160.50433, "AK"),
    ("9457292", "Kodiak Island", 57.7317, -152.512, "AK"),
    ("9451600", "Sitka", 57.051056, -135.34412, "AK"),
    ("9443090", "Neah Bay", 48.370724, -124.601585, "WA"),
    ("9442396", "La Push, Quillayute River", 47.912838, -124.63574, "WA"),
    ("9441102", "Westport", 46.90431, -124.10508, "WA"),
    ("9440910", "Toke Point", 46.7075, -123.96694, "WA"),
    ("9444090", "Port Angeles", 48.125, -123.44, "WA"),
    ("9444900", "Port Townsend", 48.11122, -122.759674, "WA"),
    ("9449880", "Friday Harbor", 48.545277, -123.0125, "WA"),
    ("9449424", "Cherry Point", 48.862717, -122.75858, "WA"),
    ("9447130", "Seattle", 47.60264, -122.3393, "WA"),
    ("9446484", "Tacoma", 47.2667, -122.4133, "WA"),
    ("9439040", "Astoria", 46.207306, -123.7683, "OR"),
    ("9435380", "South Beach", 44.625446, -124.044945, "OR"),
    ("9432780", "Charleston", 43.345, -124.322, "OR"),
    ("9431647", "Port Orford", 42.739, -124.4983, "OR"),
    ("9419750", "Crescent City", 41.74561, -124.18439, "CA"),
)

# Candidate DART buoys from docs/SOURCES.md. Every buoy is optional. Positions
# are not in the data files and no vetted position source is listed yet, so
# latitude and longitude stay None.
DART_BUOYS = ("21414", "21415", "46413", "46408", "46402", "46403", "46409",
              "46410", "46419", "46404", "46407", "46411")

DART_MODES = {1: "15-minute", 2: "1-minute", 3: "15-second"}

GAUGE_CAUTION = ("Unverified one-minute data. The residual includes harbor oscillation and "
                 "weather; it is not a tsunami height on its own.")
DART_CAUTION = ("Bottom pressure record. The first minutes after the earthquake show seismic "
                "shaking of the sensor, not a tsunami. Rough polynomial detide.")


def wl_key(station_id):
    return "coops_wl_%s.json" % station_id


def pred_key(station_id):
    return "coops_pred_%s.json" % station_id


def dart_key(station_id):
    return "ndbc_dart_%s.txt" % station_id


def _coops_url(station_id, product, begin, end):
    extra = "&interval=1" if product == "predictions" else ""
    return COOPS_URL % (begin.strftime("%Y%m%d%%20%H:%M"), end.strftime("%Y%m%d%%20%H:%M"),
                        station_id, product, extra)


# ---------------------------------------------------------------------------
# parsing


def parse_coops_series(text, field):
    """[(datetime, value)] oldest first from a CO-OPS JSON response. Bad rows are skipped."""
    data = json.loads(text)
    rows = []
    for item in data.get(field) or []:
        try:
            t = datetime.strptime(item.get("t", ""), "%Y-%m-%d %H:%M").replace(tzinfo=UTC)
        except (ValueError, TypeError, AttributeError):
            continue
        v = to_float(item.get("v"))
        if v is None:
            continue
        rows.append((t, v))
    rows.sort(key=lambda r: r[0])
    return rows


def _coops_validator(field):
    def check(text):
        try:
            data = json.loads(text)
        except ValueError as exc:
            return "not JSON: %s" % exc
        if not isinstance(data, dict):
            return "unexpected response"
        if field not in data:
            err = data.get("error")
            msg = err.get("message") if isinstance(err, dict) else None
            return "CO-OPS: %s" % (msg or "no %s in response" % field)
        return None
    return check


def parse_dart(text):
    """[(datetime, height_m, mode)] oldest first from an NDBC realtime2 .dart file."""
    rows = []
    for line in (text or "").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 8:
            continue
        try:
            t = datetime(int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3]),
                         int(parts[4]), int(parts[5]), tzinfo=UTC)
            mode = int(parts[6])
        except ValueError:
            continue
        height = to_float(parts[7])
        if height is None or height >= 9990.0 or height <= 0.0:
            continue  # 9999 is the file's missing-value marker
        rows.append((t, height, mode))
    rows.sort(key=lambda r: r[0])
    return rows


def _dart_validator(text):
    if "#YY" in text[:200] or parse_dart(text[:2000]):
        return None
    return "not a DART data file"


# ---------------------------------------------------------------------------
# detiding


SPIKE_M = 0.5
SPIKE_NEIGHBOUR_M = 0.2


def suspect_flags(samples):
    """True for an isolated single-sample glitch: far from both neighbours, which agree."""
    flags = [False] * len(samples)
    for i in range(1, len(samples) - 1):
        prev, cur, nxt = samples[i - 1][1], samples[i][1], samples[i + 1][1]
        if abs(prev - nxt) <= SPIKE_NEIGHBOUR_M and abs(cur - prev) > SPIKE_M and abs(cur - nxt) > SPIKE_M:
            flags[i] = True
    return flags


def _trend(times, values, max_degree):
    """Least-squares polynomial trend at each time, or None when the record is too short.

    times: datetimes; values: floats. Degree grows with the record length and
    never exceeds max_degree. Samples are weighted by their spacing so dense
    event-mode stretches do not dominate.
    """
    n = len(values)
    if n < 8:
        return None
    x = np.array([(t - times[0]).total_seconds() for t in times], dtype=float)
    y = np.array(values, dtype=float)
    span = x[-1] - x[0]
    if span < 3600.0:
        return None
    degree = int(min(max_degree, max(1, span // 3600 - 1), max(1, n // 4)))
    xs = 2.0 * x / span - 1.0
    gaps = np.clip(np.gradient(x), 1.0, 900.0)
    coeffs = np.polynomial.polynomial.polyfit(xs, y, degree, w=np.sqrt(gaps))
    return np.polynomial.polynomial.polyval(xs, coeffs)


def detide_with_predictions(samples, predictions, flags=None):
    """Residuals for [(t, level)] using tide predictions [(t, predicted)].

    Returns (residuals, non_tidal_offset, basis). The difference level minus
    prediction has a slow trend removed (at most quadratic; the median when the
    record is too short for a trend). non_tidal_offset is that trend at the
    newest usable sample. A sample with no prediction at the same minute, or
    one flagged as suspect, has residual None.
    """
    flags = flags or [False] * len(samples)
    lookup = {t: v for t, v in predictions}
    use = [i for i, (t, _) in enumerate(samples) if t in lookup and not flags[i]]
    residuals = [None] * len(samples)
    if not use:
        return residuals, None, None
    times = [samples[i][0] for i in use]
    raw = [samples[i][1] - lookup[samples[i][0]] for i in use]
    trend = _trend(times, raw, 2)
    if trend is None:
        offset = statistics.median(raw)
        for i, r in zip(use, raw):
            residuals[i] = r - offset
        return residuals, offset, "median"
    for i, r, tr in zip(use, raw, trend):
        residuals[i] = float(r - tr)
    return residuals, float(trend[-1]), "slow trend"


def detide_high_pass(samples, flags=None):
    """Residuals for [(t, level)] by subtracting a polynomial trend (degree up to 5).

    Returns a list of residuals, all None when the record is too short to
    separate a trend (fewer than 8 samples or under one hour).
    """
    flags = flags or [False] * len(samples)
    use = [i for i in range(len(samples)) if not flags[i]]
    residuals = [None] * len(samples)
    trend = _trend([samples[i][0] for i in use], [samples[i][1] for i in use], 5)
    if trend is None:
        return residuals
    for i, tr in zip(use, trend):
        residuals[i] = float(samples[i][1] - tr)
    return residuals


def _stats(series_rows, origin):
    """Latest and maximum residual figures from [(t, level, residual)]."""
    latest_residual = series_rows[-1][2] if series_rows else None
    max_abs, max_time = None, None
    pre = []
    for t, _, r in series_rows:
        if r is None:
            continue
        if origin is not None and t >= origin:
            if max_abs is None or abs(r) > max_abs:
                max_abs, max_time = abs(r), t
        elif origin is not None:
            pre.append(r)
    pre_std = float(np.std(pre)) if len(pre) >= MIN_PRE_EVENT_SAMPLES else None
    return latest_residual, max_abs, max_time, pre_std


def _r3(value):
    return None if value is None else round(float(value), 3)


# ---------------------------------------------------------------------------
# stations


def _blank_station(station_id, name, kind, lat, lon, state, source_url):
    return {
        "station_id": station_id, "name": name, "kind": kind,
        "latitude": lat, "longitude": lon, "state": state,
        "source_url": source_url, "retrieved_at": None,
        "status": "unavailable", "error": None,
        "record_time": None, "age_seconds": None,
        "datum": "MLLW" if kind == "tide_gauge" else None, "units": "m",
        "latest_level_m": None, "latest_residual_m": None,
        "max_abs_residual_m": None, "max_abs_residual_time": None,
        "detide_method": None, "detide_note": None,
        "non_tidal_offset_m": None, "pre_event_residual_std_m": None,
        "suspect_samples": [],
        "caution": DART_CAUTION if kind == "dart" else GAUGE_CAUTION,
        "series": [],
    }


def _finish_station(out, samples, residuals, origin, ref, entry):
    """Fill series, statistics and status. samples: [(t, level)] oldest first."""
    out["retrieved_at"] = entry.retrieved_at
    out["source_url"] = entry.source_url or out["source_url"]
    out["error"] = entry.error
    if not samples:
        out["status"] = "unavailable"
        out["error"] = out["error"] or "no samples in response"
        return out
    newest = samples[-1][0]
    out["record_time"] = iso_z(newest)
    out["latest_level_m"] = _r3(samples[-1][1])
    out["age_seconds"] = age_seconds(ref, newest)
    age = out["age_seconds"]
    out["status"] = "ok" if (age is not None and age <= OBSERVATION_STALE_S) else "stale"
    start = (ref - timedelta(hours=SERIES_HOURS)) if ref is not None else None
    rows = [(t, lv, r) for (t, lv), r in zip(samples, residuals) if start is None or t >= start]
    out["series"] = [[iso_z(t), _r3(lv), _r3(r)] for t, lv, r in rows]
    if rows and rows[-1][0] == newest:
        latest, max_abs, max_time, pre_std = _stats(rows, origin)
        out["latest_residual_m"] = _r3(latest)
        out["max_abs_residual_m"] = _r3(max_abs)
        out["max_abs_residual_time"] = iso_z(max_time)
        out["pre_event_residual_std_m"] = _r3(pre_std)
    return out


def _predictions_for(station_id, cache, begin, end):
    """Tide predictions covering [begin, end]. A stored copy that covers the window is reused."""
    key = pred_key(station_id)
    stored = cache.load(key)
    if stored is not None and not cache.replay:
        try:
            rows = parse_coops_series(stored.text, "predictions")
        except (ValueError, AttributeError):
            rows = []
        if rows and rows[0][0] <= begin and rows[-1][0] >= end:
            return rows, None
    url = _coops_url(station_id, "predictions", begin - timedelta(minutes=30), end + timedelta(hours=6))
    entry = cache.fetch(key, url, validate=_coops_validator("predictions"))
    if not entry.has_data:
        return [], entry.error
    try:
        return parse_coops_series(entry.text, "predictions"), entry.error
    except (ValueError, AttributeError) as exc:
        return [], "could not parse predictions: %s" % exc


def fetch_tide_gauge(station, origin, *, cache) -> dict:
    station_id, name, lat, lon, state = station
    now = cache.now()
    begin = (now - timedelta(hours=SERIES_HOURS)).replace(second=0, microsecond=0)
    end = (now + timedelta(minutes=5)).replace(second=0, microsecond=0)
    url = _coops_url(station_id, "one_minute_water_level", begin, end)
    out = _blank_station(station_id, name, "tide_gauge", lat, lon, state, url)
    entry = cache.fetch(wl_key(station_id), url, validate=_coops_validator("data"))
    if not entry.has_data:
        out["error"] = entry.error or "no data"
        return out
    try:
        samples = parse_coops_series(entry.text, "data")
    except (ValueError, AttributeError) as exc:
        out["error"] = "could not parse water level: %s" % exc
        return out
    ref = cache.reference_time(entry.retrieved_at)
    if ref is not None:
        start = ref - timedelta(hours=SERIES_HOURS)
        samples = [s for s in samples if s[0] >= start] or samples[-1:]
    residuals = [None] * len(samples)
    if samples:
        flags = suspect_flags(samples)
        out["suspect_samples"] = [[iso_z(t), _r3(v)] for (t, v), f in zip(samples, flags) if f]
        predictions, pred_error = _predictions_for(station_id, cache, samples[0][0], samples[-1][0])
        if predictions:
            residuals, offset, basis = detide_with_predictions(samples, predictions, flags)
        if predictions and any(r is not None for r in residuals):
            out["detide_method"] = "predictions"
            out["non_tidal_offset_m"] = _r3(offset)
            out["detide_note"] = ("observed minus predicted tide, minus the %s of that difference "
                                  "(%.3f m at the newest sample)" % (basis, offset))
        else:
            residuals = detide_high_pass(samples, flags)
            if any(r is not None for r in residuals):
                out["detide_method"] = "high-pass"
                out["detide_note"] = ("predictions unavailable%s; polynomial trend removed over the window"
                                      % (" (%s)" % pred_error if pred_error else ""))
            else:
                out["detide_note"] = "not detided: no predictions and the record is too short for a trend"
    return _finish_station(out, samples, residuals, origin, ref, entry)


def fetch_dart(station_id, origin, *, cache) -> dict:
    url = DART_URL % station_id
    out = _blank_station(station_id, "DART %s" % station_id, "dart", None, None, None, url)
    out["dart_mode"] = None
    entry = cache.fetch(dart_key(station_id), url, validate=_dart_validator)
    if not entry.has_data:
        out["error"] = entry.error or "no data"
        return out
    rows = parse_dart(entry.text)
    ref = cache.reference_time(entry.retrieved_at)
    if not rows:
        return _finish_station(out, [], [], origin, ref, entry)
    newest = rows[-1]
    out["dart_mode"] = DART_MODES.get(newest[2])
    # Trend window: the last 6 hours before the reference time.
    window_end = ref if ref is not None else newest[0]
    start = window_end - timedelta(hours=SERIES_HOURS)
    window = [(t, h) for t, h, _ in rows if t >= start]
    if not window or window[-1][0] != newest[0]:
        # Newest sample is older than the window: report it, with no series.
        out_rows = [(newest[0], newest[1])]
        return _finish_station(out, out_rows, [None], origin, ref, entry)
    flags = suspect_flags(window)
    out["suspect_samples"] = [[iso_z(t), _r3(v)] for (t, v), f in zip(window, flags) if f]
    residuals = detide_high_pass(window, flags)
    if any(r is not None for r in residuals):
        out["detide_method"] = "high-pass"
        out["detide_note"] = "polynomial trend removed over the last %d hours of water-column height" % SERIES_HOURS
    else:
        out["detide_note"] = "not detided: the record in the window is too short for a trend"
    return _finish_station(out, window, residuals, origin, ref, entry)


def _summary(stations, kind):
    group = [s for s in stations if s["kind"] == kind]
    times = [s["record_time"] for s in group if s["record_time"]]
    fetched = [s["retrieved_at"] for s in group if s["retrieved_at"]]
    return {"stations": len(group),
            "ok": sum(1 for s in group if s["status"] == "ok"),
            "stale": sum(1 for s in group if s["status"] == "stale"),
            "unavailable": sum(1 for s in group if s["status"] == "unavailable"),
            "record_time": max(times) if times else None,
            "retrieved_at": max(fetched) if fetched else None}


def fetch_observations(origin_time, *, cache, tide_gauges=TIDE_GAUGES, dart_buoys=DART_BUOYS,
                       max_workers: int = 6) -> dict:
    """Contract section 6 payload. origin_time: ISO string, datetime or None."""
    origin = parse_iso(origin_time)
    jobs = [("tide", g) for g in tide_gauges] + [("dart", d) for d in dart_buoys]

    def run(job):
        kind, item = job
        try:
            if kind == "tide":
                return fetch_tide_gauge(item, origin, cache=cache)
            return fetch_dart(item, origin, cache=cache)
        except Exception as exc:  # a bad record must not take the others down
            if kind == "tide":
                out = _blank_station(item[0], item[1], "tide_gauge", item[2], item[3], item[4], None)
            else:
                out = _blank_station(item, "DART %s" % item, "dart", None, None, None, DART_URL % item)
            out["error"] = "adapter error: %s: %s" % (type(exc).__name__, str(exc)[:200])
            return out

    if cache.replay or max_workers <= 1:
        stations = [run(j) for j in jobs]
    else:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            stations = list(pool.map(run, jobs))
    return {"stations": stations,
            "origin_time": iso_z(origin, millis=True) if origin else None,
            "summary": {"tide_gauges": _summary(stations, "tide_gauge"),
                        "dart": _summary(stations, "dart")}}


__all__ = ["fetch_observations", "fetch_tide_gauge", "fetch_dart", "parse_coops_series",
           "parse_dart", "detide_with_predictions", "detide_high_pass", "TIDE_GAUGES", "DART_BUOYS"]
