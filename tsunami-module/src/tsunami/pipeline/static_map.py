"""Static PNG maps of the travel-time result, for the shareable snapshot (SPEC 7).

Two images: the basin (wavefront every 30 minutes) and the Pacific Northwest
(wavefront every 15 minutes, numbered Tribal locations with an ETA table).
Every image leads with the official status and carries the unofficial label and
"data as of" taken from the records, never from the clock.
"""
from __future__ import annotations

import json
import math
import textwrap
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from matplotlib.collections import LineCollection, PatchCollection  # noqa: E402
from matplotlib.patches import Polygon as MplPolygon  # noqa: E402

from .. import paths  # noqa: E402
from ..api import precedence  # noqa: E402

LEVEL_TEXT = {"warning": "TSUNAMI WARNING", "advisory": "TSUNAMI ADVISORY", "watch": "TSUNAMI WATCH",
              "information": "Information statement", "no_threat": "No tsunami threat",
              "under_evaluation": "Level being evaluated", "not_reported": "Official status not reported"}
LEVEL_COLOR = {"warning": "#b3261e", "advisory": "#b25e00", "watch": "#8a6d00", "information": "#1d5fa8",
               "no_threat": "#2e6b3a", "under_evaluation": "#5b5b5b", "not_reported": "#5b5b5b"}
NL = chr(10)

# Reader wording for an arrival range (lane V revision; PROPOSED, to be shown to the owner before
# it is pushed). The only place this wording lives: snapshot.py and the map table both call
# range_text(). Times are the site's local time when the record has it, else UTC.
RANGE_TEXT = "about {centre} (earliest {early}, latest {late}) {zone}"
RANGE_TEXT_COMPACT = "{early}-{late} {zone}"


def range_text(p: dict, compact: bool = False) -> str | None:
    """'about 21:31 (earliest 21:12, latest 21:58) AKST' for one site record, or None when not reported.

    compact=True gives '21:12-21:58 AKST' for the narrow map table. Every form carries its zone.
    When the three times do not all fall on one date, each time carries its date
    ('about 2026-11-30 00:05 (earliest 2026-11-29 23:50, latest 2026-11-30 00:30) PST').
    Local strings are 'YYYY-MM-DD HH:MM ZONE' (eta_run.local_text); UTC strings are ISO 8601.
    Nothing is filled in that the record lacks.
    """
    lc, le, ll = p.get("eta_local"), p.get("eta_earliest_local"), p.get("eta_latest_local")
    uc, ue, ul = p.get("eta_utc"), p.get("eta_earliest_utc"), p.get("eta_latest_utc")
    if isinstance(lc, str) and isinstance(le, str) and isinstance(ll, str) and min(len(lc), len(le), len(ll)) > 17:
        texts, zone = (lc, le, ll), lc[17:]
    elif isinstance(uc, str) and isinstance(ue, str) and isinstance(ul, str) and min(len(uc), len(ue), len(ul)) >= 16:
        texts, zone = (uc, ue, ul), "UTC"
    else:
        return None
    one_date = len({s[:10] for s in texts}) == 1
    centre, early, late = (s[11:16] if one_date else s[:10] + " " + s[11:16] for s in texts)
    if compact:
        return RANGE_TEXT_COMPACT.format(early=early, late=late, zone=zone)
    return RANGE_TEXT.format(centre=centre, early=early, late=late, zone=zone)
OCEAN, LAND, INK = "#dfe9f1", "#f4f1ea", "#1c2530"


def _land_patches(ax, fc, lon360: bool, bbox):
    patches = []
    x0, y0, x1, y1 = bbox
    for f in fc["features"]:
        g = f["geometry"]
        polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        for poly in polys:
            ring = np.asarray(poly[0], dtype=float)
            if lon360:
                ring = ring.copy()
                ring[:, 0] = np.mod(ring[:, 0], 360.0)
                if ring[:, 0].max() - ring[:, 0].min() > 180:   # ring straddles 0/360; outside this map
                    continue
            if ring[:, 0].max() < x0 or ring[:, 0].min() > x1 or ring[:, 1].max() < y0 or ring[:, 1].min() > y1:
                continue
            patches.append(MplPolygon(ring, closed=True))
    ax.add_collection(PatchCollection(patches, facecolor=LAND, edgecolor="#8a8f96", linewidth=0.3, zorder=2))


def _iso_lines(ax, iso_fc, grids, step, lon360: bool, bbox=None):
    segs, minutes = [], []
    for f in iso_fc["features"]:
        p = f["properties"]
        if p["grid"] not in grids or p["minutes"] % step:
            continue
        for line in f["geometry"]["coordinates"]:
            a = np.asarray(line, dtype=float)
            if lon360:
                a = a.copy()
                a[:, 0] = np.mod(a[:, 0], 360.0)
            segs.append(a)
            minutes.append(p["minutes"])
    if not segs:
        return
    lc = LineCollection(segs, array=np.asarray(minutes, dtype=float), cmap="viridis_r",
                        linewidths=0.7, zorder=3)
    if bbox is not None:      # colour scale from the lines that cross this map only
        x0, y0, x1, y1 = bbox
        vis = [m for a, m in zip(segs, minutes)
               if ((a[:, 0] >= x0) & (a[:, 0] <= x1) & (a[:, 1] >= y0) & (a[:, 1] <= y1)).any()]
        if vis:
            lc.set_clim(min(vis), max(vis))
    ax.add_collection(lc)
    return lc


def official_lines(official: dict | None) -> tuple[str, str, str]:
    """(level key, headline line, areas and elsewhere line) for display. Text comes from the bulletin."""
    official = official or {}
    level = official.get("max_level") or "not_reported"
    headline = (official.get("headline") or "").strip(". ").strip()
    line1 = "OFFICIAL: " + (headline if headline else LEVEL_TEXT.get(level, level))
    parts = []
    for a in official.get("areas") or []:
        if a.get("cancelled_level"):
            parts.append(f"{LEVEL_TEXT.get(a['cancelled_level'], a['cancelled_level'])} CANCELLED for {a.get('text', '')}")
        else:
            parts.append(f"{LEVEL_TEXT.get(a.get('level'), a.get('level'))}: {a.get('text', '')}")
    elsewhere = " ".join(((official.get("elsewhere") or {}).get("text") or "").split())
    if elsewhere:
        parts.append(elsewhere)
    if not official:
        line1 = "OFFICIAL: status not reported"
        parts = ["No official bulletin could be read. Go to tsunami.gov."]
    return level, line1, " | ".join(parts)


def _header(fig, state: dict, subtitle: str) -> float:
    """Draw the header lines from the top of the figure; return the figure height left below them."""
    official = state.get("official") or {}
    level, line1, line2 = official_lines(state.get("official"))
    num = official.get("message_number")
    issued = official.get("issued") or "time not reported"
    line3 = (f"{official.get('center') or 'NTWC'} message {num if num is not None else 'not reported'}, "
             f"issued {issued}. Data as of {state.get('data_as_of') or 'not reported'}. Check tsunami.gov for the current status.")
    if state.get("mode") == "replay":
        line3 = "REPLAY of recorded data, not live. " + line3
    ctx_note = (state.get("official_context") or {}).get("note")
    if ctx_note:
        line3 = line3 + " NOTE: " + ctx_note
    blocks = [(line1, 11.5, "bold", LEVEL_COLOR.get(level, INK), 118),
              (line2, 10, "normal", INK, 150),
              (line3, 8.5, "normal", INK, 175),
              (f"{precedence.UNOFFICIAL_LABEL}. {subtitle}", 8.5, "bold", "#7a1f1f", 165)]
    y = 0.985
    for text, size, weight, color, width in blocks:
        if not text:
            continue
        for part in textwrap.wrap(text, width):
            fig.text(0.012, y, part, fontsize=size, fontweight=weight, color=color, va="top")
            y -= size * 0.00235
        y -= 0.004
    return y


TABLE_HEAD = ("No.", "Location", "", "UTC", "Local time", "Range", "Official level")
TABLE_SIZE = 7.6      # points; _draw_table goes below it only when the table would not fit
NR = "not reported"


def table_cells(k: int, p: dict) -> tuple[str, ...]:
    """The cells of one table row, whole: nothing is cut, and a missing value reads not reported."""
    utc = (p.get("eta_utc") or "")[11:16]
    return (f"{k}.", p["name"], "*" if p.get("water_class") == "sheltered" else "", utc + "Z" if utc else NR,
            (p.get("eta_local") or "")[11:] or NR, range_text(p, compact=True) or NR,
            LEVEL_TEXT.get(p.get("official_level"), p.get("official_level") or NR))


def _draw_table(ax, cells: list[tuple[str, ...]], y0: float, step: float) -> None:
    """Draw the heading and one line per row, each column as wide as its widest cell.

    The font is made smaller until every column ends inside `ax`, so the last column (the official
    level) is never cut at the image edge, whatever the other columns hold.
    """
    box = ax.get_window_extent()
    per_point = ax.figure.dpi / 72.0
    size = min(TABLE_SIZE, step * box.height / per_point / 1.15)     # lines do not touch
    ys = [0.972] + [y0 - step * k for k in range(len(cells))]
    grid = [[ax.text(0.0, y, c, fontsize=size, family="monospace", va="top", color=INK, transform=ax.transAxes)
             for c in row] for y, row in zip(ys, [TABLE_HEAD] + cells)]
    while True:
        widths = [max(t.get_window_extent().width for t in col) for col in zip(*grid)]
        gap = size * per_point
        total = sum(widths) + gap * (len(widths) - 1)
        if total <= box.width:
            break
        size *= 0.99 * box.width / total
        for row in grid:
            for t in row:
                t.set_fontsize(size)
    for row in grid:
        x = 0.0
        for t, w in zip(row, widths):
            t.set_x(x / box.width)
            x += w + gap


def _event_text(event: dict | None) -> str:
    if not event:
        return "event not reported"
    return (f"M{event.get('magnitude')} {event.get('place') or ''}, origin "
            f"{event.get('origin_time') or 'time not reported'} (USGS {event.get('event_id')})")


def basin_map(state: dict, sites_fc: dict, iso_fc: dict, source_fc: dict, land_fc: dict, out: Path) -> Path:
    bbox = (160.0, 30.0, 245.0, 66.0)
    fig = plt.figure(figsize=(13, 7.6), dpi=130)
    ax = fig.add_axes((0.045, 0.06, 0.90, 0.76))
    ax.set_facecolor(OCEAN)
    _land_patches(ax, land_fc, True, bbox)
    lc = _iso_lines(ax, iso_fc, ("A", "B"), 30, True)
    for f in source_fc["features"]:
        if f["properties"]["kind"] == "epicenter":
            x, y = f["geometry"]["coordinates"]
            ax.plot([x % 360], [y], marker="*", ms=16, color="#b3261e", mec="white", zorder=6)
    xs = [f["geometry"]["coordinates"][0] % 360 for f in sites_fc["features"]]
    ys = [f["geometry"]["coordinates"][1] for f in sites_fc["features"]]
    cols = [LEVEL_COLOR.get(f["properties"].get("display_level"), "#5b5b5b") for f in sites_fc["features"]]
    ax.scatter(xs, ys, s=14, c=cols, edgecolors="white", linewidths=0.4, zorder=5)
    ax.set_xlim(bbox[0], bbox[2]); ax.set_ylim(bbox[1], bbox[3])
    ax.set_aspect(1.0 / math.cos(math.radians(50.0)))
    ticks = np.arange(160, 246, 10)
    ax.set_xticks(ticks)
    ax.set_xticklabels([f"{t}E" if t < 180 else "180" if t == 180 else f"{360 - t}W" for t in ticks], fontsize=8)
    ax.tick_params(axis="y", labelsize=8)
    if lc is not None:
        cb = fig.colorbar(lc, ax=ax, orientation="horizontal", fraction=0.035, pad=0.06, aspect=60)
        cb.set_label("Modelled first-arrival time, hours after the earthquake (lines every 30 minutes)", fontsize=8.5)
        hrs = np.arange(0, 16)
        cb.set_ticks(list(hrs * 60)); cb.set_ticklabels([str(h) for h in hrs]); cb.ax.tick_params(labelsize=8)
    _header(fig, state, "Lines show when a wave COULD arrive IF one was generated. Dots: Tribal locations "
                        "(US Census AIANNH areas), coloured by official level. " + _event_text(state.get("event")))
    fig.savefig(out, facecolor="white")
    plt.close(fig)
    return out


def pnw_map(state: dict, sites_fc: dict, iso_fc: dict, land_fc: dict, out: Path) -> Path:
    bbox = (-128.6, 41.6, -121.6, 49.6)
    rows = []
    for f in sites_fc["features"]:
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"]
        if not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]) or p.get("eta_minutes") is None:
            continue
        if p.get("census_mtfcc") == "G2102":      # off-reservation trust land: listed in the CSV, not on this map
            continue
        rows.append((p["eta_minutes"], lon, lat, p))
    rows.sort(key=lambda r: r[0])
    fig = plt.figure(figsize=(13, 9.6), dpi=130)
    left = _header(fig, state, "Travel-time model only: it says WHEN, not WHETHER or HOW BIG. " + _event_text(state.get("event")))
    height = min(0.84, left - 0.006) - 0.05      # a long official header moves the map and table down, never under it
    ax = fig.add_axes((0.04, 0.05, 0.36, height))
    ax.set_facecolor(OCEAN)
    _land_patches(ax, land_fc, False, bbox)
    lc = _iso_lines(ax, iso_fc, ("A", "B"), 15, False, bbox)
    for k, (_, lon, lat, p) in enumerate(rows, 1):
        col = LEVEL_COLOR.get(p.get("display_level"), "#5b5b5b")
        ax.plot([lon], [lat], marker="o", ms=11, color=col, mec="white", mew=0.8, zorder=6)
        ax.text(lon, lat, str(k), fontsize=6.2, color="white", ha="center", va="center", zorder=7, fontweight="bold")
    ax.set_xlim(bbox[0], bbox[2]); ax.set_ylim(bbox[1], bbox[3])
    ax.set_aspect(1.0 / math.cos(math.radians(45.5)))
    ax.tick_params(labelsize=8)
    if lc is not None:
        cb = fig.colorbar(lc, ax=ax, orientation="horizontal", fraction=0.03, pad=0.045, aspect=50)
        cb.set_label("Modelled first-arrival time, hours after the earthquake (lines every 15 minutes)", fontsize=8.5)
        lo, hi = lc.get_clim()
        hrs = np.arange(math.ceil(lo / 60), math.floor(hi / 60) + 1)
        cb.set_ticks(list(hrs * 60)); cb.set_ticklabels([str(h) for h in hrs]); cb.ax.tick_params(labelsize=8)
    tx = fig.add_axes((0.42, 0.05, 0.57, height)); tx.axis("off")
    tx.text(0.0, 1.0, "Modelled earliest arrival, IF a tsunami was generated", fontsize=10, fontweight="bold", va="top")
    step = min(0.0235, 0.93 / max(1, len(rows)))
    _draw_table(tx, [table_cells(k, p) for k, (_, _lon, _lat, p) in enumerate(rows, 1)], 0.948, step)
    y = 0.948 - step * len(rows)
    tx.text(0.0, max(y - 0.01, 0.0),
            "* sheltered inland water: arrival time is less certain there. Sorted by arrival time (UTC)." + NL
            + "US names and areas: US Census Bureau AIANNH; arrival = earliest point on the area's shoreline;" + NL
            + "off-reservation trust lands are in the site CSV. BC: First Nation community locations (Indigenous" + NL
            + "Services Canada, via the ATNI Cascadia Nation registry). BC local time is shown as a UTC offset.",
            fontsize=7, va="top", color="#444")
    fig.savefig(out, facecolor="white")
    plt.close(fig)
    return out


def write_maps(state: dict, sites_fc: dict, out_dir: Path = paths.OUT, stem: str = "eta_map") -> list[Path]:
    from ..api import assemble
    iso_fc = json.loads((paths.OUT / "isochrones.geojson").read_text(encoding="utf-8"))
    source_fc = json.loads((paths.OUT / "source.geojson").read_text(encoding="utf-8"))
    land50 = assemble.land_geojson("50m")
    land10 = assemble.land_geojson("10m", digits=4)
    return [basin_map(state, sites_fc, iso_fc, source_fc, land50, out_dir / f"{stem}_basin.png"),
            pnw_map(state, sites_fc, iso_fc, land10, out_dir / f"{stem}_pnw.png")]
