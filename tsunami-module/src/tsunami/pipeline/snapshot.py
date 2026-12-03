"""Shareable snapshot (SPEC 7).

Writes one self-contained HTML file (no scripts, no external requests, images
embedded), the two map PNGs, and the site CSV. The module only writes the
files. A person reviews them and decides whether to send them.
"""
from __future__ import annotations

import base64
import csv
import html
import io
from pathlib import Path

from .. import paths
from ..api import precedence
from . import static_map

LEVEL_TEXT = static_map.LEVEL_TEXT
LEVEL_COLOR = static_map.LEVEL_COLOR
# Model bands are said by class, never by an official level's name (owner ruling, 2026-12-02); the
# same mapping as web/lib/levels.js (MODEL_LABEL_LEAD + MODEL_CLASS_WORDS by LEVEL_CLASS).
BAND_TEXT = {"information": "Model: lower", "advisory": "Model: middle", "warning": "Model: higher"}
NR = static_map.NR
# The relation of the model band to the official level, in the words of the page's comparison table
# (RELATION_WORDS in web/lib/sectionviews.js): "above" and "below", since "higher" and "lower" are the
# model's class words. _relation below says "same" more closely where both levels are known.
RELATION_TEXT = {"model_higher": "Model above official", "model_lower": "Model below official; official stands",
                 "same": "Same alert rank as official", "no_model": "No model estimate",
                 "no_official": "No official level reported"}

SOURCES_FOOTER = [
    ("Official tsunami status", "NOAA / NWS National Tsunami Warning Center (tsunami.gov; NWS product pages)"),
    ("Earthquake", "U.S. Geological Survey earthquake catalog (earthquake.usgs.gov)"),
    ("Water levels", "NOAA CO-OPS tide gauges (tidesandcurrents.noaa.gov); NOAA NDBC DART buoys (ndbc.noaa.gov)"),
    ("Bathymetry", "NOAA NCEI ETOPO 2022 15 arc-second global relief model, DOI 10.25921/fd45-gt74"),
    ("Coastline", "Natural Earth land polygons (public domain)"),
    ("Tribal locations", "United States: U.S. Census Bureau TIGER/Line 2024 AIANNH; names and area types are the "
                         "Census Bureau's. British Columbia: First Nation locations from Indigenous Services Canada and "
                         "reserve lands from Natural Resources Canada, through the ATNI Cascadia Nation registry. Contains "
                         "information licensed under the Open Government Licence - Canada. A boundary here is a "
                         "representation, not a statement of jurisdiction."),
    ("Official hazard zones", "Oregon DOGAMI Open-File Report O-13-19 (distant tsunami evacuation zone); Washington "
                              "Geological Survey Digital Data Series 22 (Alaska M9.2 scenario hazard areas). Scenario "
                              "context only, not the expected inundation for this event."),
]

CSV_COLUMNS = ["site_id", "name", "name_full", "area_type", "state", "admin_area", "official_level", "official_basis",
               "eta_utc", "eta_earliest_utc", "eta_latest_utc", "eta_local", "eta_minutes",
               "eta_uncertainty_minutes", "model_band", "amplitude_low_m", "amplitude_central_m",
               "amplitude_high_m", "amplitude_methods", "relation", "water_class", "eta_note", "model_notes",
               "shore_lat", "shore_lon", "wet_cell_distance_m", "wet_cell_far", "method", "label",
               "event_id", "origin_time_utc", "data_as_of_utc", "source", "tier"]


def _e(v) -> str:
    return html.escape(NR if v is None or v == "" else str(v))


def _level_badge(level) -> str:
    level = level or "not_reported"
    return (f'<span class="lv" style="border-color:{LEVEL_COLOR.get(level, "#555")};color:{LEVEL_COLOR.get(level, "#555")}">'
            f'{html.escape(LEVEL_TEXT.get(level, level))}</span>')


def _relation(row: dict) -> str:
    """The relation cell of one region: the same words as relationWords in web/lib/sectionviews.js.
    "same" is decided on alert rank (precedence.ALERT_RANK), where no_threat and information both mean
    that no alert level is reached: beside "Model: lower", either one says that instead of "Same as
    official"."""
    rel = row.get("relation")
    if rel is None or rel == "":
        return "Relation not reported"
    if rel == "same":
        ro, rm = precedence.rank(row.get("official_level")), precedence.rank(row.get("model_band"))
        if ro is not None and rm is not None:
            if max(ro, rm) <= precedence.RANK["information"]:
                return "Same rank: no alert level reached"
            if ro == rm:
                return "Same as official"
    return RELATION_TEXT.get(rel, f"Relation as sent: {rel}")


def _amp(p) -> str:
    lo, hi = p.get("amplitude_low_m"), p.get("amplitude_high_m")
    if lo is None or hi is None:
        return "not estimated"
    return f"{lo:.2f} to {hi:.2f} m"


def _img(path: Path, alt: str) -> str:
    data = base64.b64encode(path.read_bytes()).decode("ascii")
    return f'<img alt="{html.escape(alt)}" src="data:image/png;base64,{data}">'


def _no_map_text(state: dict) -> str | None:
    """Why the snapshot has no model maps, from model_status. None (nothing said, as before
    model_status existed) for an older state or a status that is not a no-model one."""
    status = state.get("model_status")
    if status == "out_of_domain":
        return ("No model maps: no model for this earthquake, it is outside the modelled area. "
                "This says nothing about the hazard. The official status above is what counts (tsunami.gov).")
    if status == "failed":
        from .publish import error_type     # the exception type only: its message can name a file path
        why = error_type(state.get("model_error"))
        return "No model maps: the model run failed" + (f" ({why})." if why else ".")
    return None


def sites_csv_text(sites_fc: dict) -> str:
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=CSV_COLUMNS, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    for f in sites_fc["features"]:
        p = dict(f["properties"])
        p["model_notes"] = "; ".join(p.get("model_notes") or [])
        w.writerow(p)
    return buf.getvalue()


def render_html(state: dict, sites_fc: dict, observations: dict, images: list[tuple[Path, str]]) -> str:
    official = state.get("official") or {}
    event = state.get("event") or {}
    level = official.get("max_level") or "not_reported"
    lab = state["labels"]
    out = []
    add = out.append
    add("<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>Tsunami snapshot {_e(event.get('event_id'))} - data as of {_e(state.get('data_as_of'))}</title>"
        "<style>"
        "body{font:15px/1.45 system-ui,Segoe UI,Arial,sans-serif;color:#1c2530;margin:0;background:#fff}"
        "main{max-width:1100px;margin:0 auto;padding:16px}"
        ".official{border:3px solid;padding:12px 16px;border-radius:4px;margin-bottom:12px}"
        ".official h1{font-size:22px;margin:0 0 6px}"
        ".unofficial{background:#fbeeee;border-left:6px solid #7a1f1f;padding:8px 12px;font-weight:700;color:#7a1f1f;margin:12px 0}"
        ".local{background:#b3261e;color:#fff;font-size:18px;font-weight:700;padding:12px 16px;margin-bottom:12px}"
        ".replay{background:#333;color:#fff;padding:6px 12px;font-weight:700;margin-bottom:12px}"
        "table{border-collapse:collapse;width:100%;font-size:13px;margin:8px 0 18px}"
        "th,td{border-bottom:1px solid #d5d9de;padding:4px 6px;text-align:left;vertical-align:top}"
        "th{background:#f1f3f5}"
        ".lv{border:2px solid;border-radius:3px;padding:0 5px;font-weight:700;white-space:nowrap}"
        "img{max-width:100%;height:auto;border:1px solid #d5d9de;margin:6px 0 14px}"
        "h2{font-size:17px;margin:22px 0 4px;border-bottom:2px solid #1c2530;padding-bottom:2px}"
        "small,.note{color:#4a5560;font-size:12.5px}"
        "@media print{.official{break-inside:avoid}tr{break-inside:avoid}}"
        "</style></head><body><main>")
    if state.get("mode") == "replay":
        add("<div class='replay'>REPLAY - built from recorded data, not live. Check tsunami.gov for the current status.</div>")
    if (state.get("local_source") or {}).get("active"):
        add(f"<div class='local'>{_e(state['local_source']['message'])}</div>")
    _lv, head, _rest = static_map.official_lines(state.get("official"))
    add(f"<section class='official' style='border-color:{LEVEL_COLOR.get(level, '#555')}'>"
        f"<h1 style='color:{LEVEL_COLOR.get(level, '#555')}'>{html.escape(head)}</h1>")
    for a in official.get("areas") or []:
        if a.get("cancelled_level"):
            add(f"<div><b>{html.escape(LEVEL_TEXT.get(a['cancelled_level'], a['cancelled_level']))} CANCELLED</b> for "
                f"{_e(a.get('text'))}. Current level there: {_level_badge(a.get('level'))}</div>")
        else:
            add(f"<div>{_level_badge(a.get('level'))} {_e(a.get('text'))}</div>")
    if (official.get("elsewhere") or {}).get("text"):
        add(f"<div style='margin-top:6px'>{_e(' '.join(official['elsewhere']['text'].split()))}</div>")
    if not official:
        add("<div>No official bulletin could be read. Go to tsunami.gov.</div>")
    add(f"<div class='note' style='margin-top:8px'>Source: {_e(official.get('center'))} message "
        f"{_e(official.get('message_number'))}, issued {_e(official.get('issued'))}. "
        f"Retrieved {_e(official.get('retrieved_at'))} from {_e(official.get('source_url'))}.<br>"
        f"<b>Data as of {_e(state.get('data_as_of'))}</b> (newest record used). {html.escape(lab['official_first'])} "
        "Verify at tsunami.gov before acting on anything below.</div></section>")
    ctx_note = (state.get("official_context") or {}).get("note")
    if ctx_note:
        add(f"<div class='unofficial' style='background:#fff6e0;border-color:#8a6d00;color:#5c4800'>{html.escape(ctx_note)}</div>")
    add(f"<div class='unofficial'>{html.escape(lab['unofficial'])}<br><span style='font-weight:400'>"
        "Everything below this line that is not marked official comes from this module's model. "
        f"{html.escape(lab['eta_definition'])}</span></div>")

    add("<h2>Earthquake (USGS)</h2>")
    if event:
        add(f"<div>M{_e(event.get('magnitude'))} {_e(event.get('magnitude_type'))}, {_e(event.get('place'))}. "
            f"Origin {_e(event.get('origin_time'))}. Depth {_e(event.get('depth_km'))} km. "
            f"USGS event {_e(event.get('event_id'))}, record updated {_e(event.get('updated'))}.</div>")
    else:
        add("<div>No earthquake record.</div>")
    summ = state.get("impact_summary") or {}
    note = (summ.get("source") or {}).get("mechanism_efficiency_note")
    if note:
        add(f"<div class='note'>Model note on the mechanism: {_e(note)}</div>")

    cmp_ = state.get("comparison") or {}
    add("<h2>Official status and model estimate, side by side</h2>"
        "<table><tr><th>Region</th><th>Official level (highest that could apply in the region)</th>"
        "<th>Model band (unofficial)</th><th>Model high-end amplitude</th><th>Relation</th><th>Sites</th></tr>")
    for r in cmp_.get("rows") or []:
        hi = r.get("model_amplitude_high_m")
        add(f"<tr><td>{_e(r['region'])}</td><td>{_level_badge(r['official_level'])}</td>"
            f"<td>{html.escape(BAND_TEXT.get(r.get('model_band'), 'not estimated'))}</td>"
            f"<td>{'up to %.2f m' % hi if hi is not None else 'not estimated'}</td>"
            f"<td>{html.escape(_relation(r))}</td><td>{r.get('sites')}</td></tr>")
    add("</table><div class='note'>The official level always stands. A model band is shown beside it, "
        "never in place of it, and a model band above the official level is not an alert. Model amplitudes are "
        "ranges with at least a factor of 3 either side; the physical method has not been validated against past "
        "events and its high end is deliberately wide.</div>")

    add("<h2>Maps</h2>")
    for path, alt in images:
        add(_img(path, alt))
    no_map = None if images else _no_map_text(state)
    if no_map:
        add(f"<div class='note'>{html.escape(no_map)}</div>")

    add("<h2>Tribal locations, earliest modelled arrival first</h2>"
        "<table><tr><th>Location (source name)</th><th>State / province</th><th>Official level</th><th>Arrival (UTC)</th>"
        "<th>Arrival (local)</th><th>Range</th><th>Model band (unofficial)</th><th>Model amplitude range</th><th>Notes</th></tr>")
    for f in sites_fc["features"]:
        p = f["properties"]
        rng = static_map.range_text(p)
        notes = [n for n in [p.get("eta_note")] + list(p.get("model_notes") or []) if n]
        if p.get("eta_scope") and p.get("country") == "CA":
            notes.insert(0, "time is for the " + p["eta_scope"])
        if p.get("low_lying") is True:
            notes.append(p.get("low_lying_note") or "intersects an official hazard zone")
        if p.get("official_basis") == "state_text":
            notes.append("official level read at state level; it may cover only part of the state")
        add(f"<tr><td>{_e(p.get('name_full'))}</td><td>{_e(p.get('state'))}</td><td>{_level_badge(p.get('official_level'))}</td>"
            f"<td>{_e(p.get('eta_utc'))}</td><td>{_e(p.get('eta_local'))}</td>"
            f"<td>{html.escape(rng) if rng is not None else NR}</td>"
            f"<td>{html.escape(BAND_TEXT.get(p.get('model_band'), 'not estimated'))}</td><td>{_amp(p)}</td>"
            f"<td><small>{html.escape('; '.join(notes))}</small></td></tr>")
    add("</table>")

    add("<h2>Water-level observations</h2><table><tr><th>Station</th><th>Status</th><th>Newest sample</th>"
        "<th>Level</th><th>Residual after removing the tide</th><th>Largest residual since the earthquake</th></tr>")
    stations = (observations or {}).get("stations") or []
    for s in stations:
        def m(v):
            return NR if v is None else f"{v:.2f} m"
        add(f"<tr><td>{_e(s.get('name'))} ({_e(s.get('station_id'))}, {_e(s.get('kind'))})</td><td>{_e(s.get('status'))}"
            f"{' - ' + html.escape(str(s['error'])) if s.get('error') else ''}</td><td>{_e(s.get('record_time'))}</td>"
            f"<td>{m(s.get('latest_level_m'))} {_e(s.get('datum')) if s.get('latest_level_m') is not None else ''}</td>"
            f"<td>{m(s.get('latest_residual_m'))}</td><td>{m(s.get('max_abs_residual_m'))}</td></tr>")
    if not stations:
        add("<tr><td colspan='6'>No observations available.</td></tr>")
    add("</table>")

    add("<h2>Data sources and freshness</h2><table><tr><th>Source</th><th>Status</th><th>Newest record</th><th>Retrieved</th><th>Link</th></tr>")
    for s in state.get("sources") or []:
        add(f"<tr><td>{_e(s['label'])}</td><td>{_e(s['status'])}</td><td>{_e(s.get('record_time'))}</td>"
            f"<td>{_e(s.get('retrieved_at'))}</td><td><small>{_e(s.get('source_url'))}</small></td></tr>")
    add("</table>")

    val = state.get("validation")
    add("<h2>How the model numbers were made</h2><div class='note'>")
    add("Arrival times: long-wave travel time (speed = sqrt(g x depth)) solved by shortest path over ETOPO 2022 "
        "bathymetry, 2 arc-minute basin grid with a 15 arc-second Pacific Northwest nest. The central time comes "
        "from a rupture patch centred on the epicentre and sized by Wells and Coppersmith (1994). The earliest time "
        "also allows a larger rupture running a full length from the epicentre in any direction, sized by "
        "Thingbaijam et al. (2017). The latest time is the central time plus 20 minutes or 10 percent, "
        "whichever is larger. ")
    if val and val.get("combined"):
        for name, st in val["combined"].items():
            add(f"Check against the official NTWC arrival table, {html.escape(name.replace('_', ' '))}: median error "
                f"{st['median_abs_error_min']} min, largest {st['max_abs_error_min']} min ({st['n']} places). ")
        add(f"{int(round(100 * (val.get('share_inside_stated_eta_range') or 0)))} percent of official times fall inside the stated ranges. ")
    methods = summ.get("methods") or {}
    for key in sorted(methods):
        mm = methods[key] or {}
        add(f"<br>Amplitude method {html.escape(key)}: {_e(mm.get('label'))}. "
            f"{html.escape(' '.join(mm.get('assumptions') or []))} {html.escape(str(mm.get('citation') or ''))}")
    thr = summ.get("thresholds") or {}
    if thr:
        add(f"<br>Model bands: middle from {_e(thr.get('advisory_m'))} m, higher from {_e(thr.get('warning_m'))} m "
            f"({_e(thr.get('source'))}). A site's band is set by the high end of its range.")
    add(" This module computes no inundation extents.</div>")

    add("<h2>Sources</h2><table>")
    for k, v in SOURCES_FOOTER:
        add(f"<tr><th style='width:170px'>{html.escape(k)}</th><td>{html.escape(v)}</td></tr>")
    add("</table><div class='note'>ATNI-SHIELD tsunami module. This is not an official warning product. "
        "For tsunami alerts go to tsunami.gov and follow your local emergency management agency. If you feel strong "
        "shaking near the coast, or see the water pull back suddenly, move to high ground at once.</div>")
    add("</main></body></html>")
    return "".join(out)


def write_snapshot(*, mode: str = "replay", fixture: str = "2026-11-30_rat_islands",
                   event_id: str | None = None, out_dir: Path = paths.OUT, hub=None) -> list[Path]:
    """Write the one-file snapshot. A caller that already holds a loaded hub passes it, so the
    sources are not polled and the model is not run a second time."""
    from ..api import server
    if hub is not None:
        pass
    elif mode == "replay":
        hub = server.Hub(mode=mode, fixture=fixture, event_id=event_id)
        hub.load_replay()
    else:
        hub = server.Hub(mode=mode, fixture=fixture, event_id=event_id)
        hub._seed_official_history()
        hub.poll_official()
        hub._load_site_zones()
        hub.poll_event()
        hub.poll_observations()
    state = hub.state_payload()
    sites_fc = hub.sites_payload()
    observations = hub.observations_payload()
    eid = (state.get("event") or {}).get("event_id") or "no-event"
    asof = (state.get("data_as_of") or "").replace("-", "").replace(":", "") or "dataasof-not-reported"
    stem = f"snapshot_{eid}_{asof}"
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    images: list[tuple[Path, str]] = []
    if hub.eta is not None:
        maps = static_map.write_maps(state, sites_fc, out_dir, stem=f"{stem}_map")
        images = [(maps[1], "Pacific Northwest: modelled first-arrival lines and numbered Tribal locations"),
                  (maps[0], "North Pacific basin: modelled first-arrival lines")]
        written += maps
    csv_path = out_dir / f"{stem}_sites.csv"
    csv_path.write_text(sites_csv_text(sites_fc), encoding="utf-8")
    html_path = out_dir / f"{stem}.html"
    html_path.write_text(render_html(state, sites_fc, observations, images), encoding="utf-8")
    assert precedence.UNOFFICIAL_LABEL in html_path.read_text(encoding="utf-8")
    return [html_path, csv_path] + written
