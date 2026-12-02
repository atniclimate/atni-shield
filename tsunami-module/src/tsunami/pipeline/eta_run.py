"""Run the travel-time model for one event and write the ETA products (SPEC 4.1).

Outputs in out/:
  eta_sites.csv, eta_sites.geojson   ETA per Tribal location
  isochrones.geojson                 wavefront position every 5 minutes (15-minute lines flagged)
  source.geojson                     epicentre and candidate rupture patches
  eta_grid_A.nc, eta_grid_B.nc       ETA rasters, minutes after origin
  eta_validation.json                comparison with the official NTWC arrival-time table
  eta_run.json                       run metadata (contract `eta_grid`)
"""
from __future__ import annotations

import csv
import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import netCDF4
import numpy as np
import shapely
from contourpy import LineType, contour_generator
from shapely.geometry import LineString, MultiLineString, box

from .. import paths
from ..foundation import sites as sites_mod
from ..foundation.grids import Grid, load_grid
from ..physics import rupture, travel_time as tt

UNOFFICIAL_LABEL = "UNOFFICIAL MODEL ESTIMATE - verify with tsunami.gov"
ISO_STEP_MIN = 5
ISO_MAJOR_MIN = 15
ISO_MAX_MIN = 15 * 60
NTWC_FIXTURE = paths.FIXTURES / "ntwc_tpaoox_msg1_travel_times.json"
# Official arrival-time tables on file, by USGS event id. Validation runs only for a matching event.
VALIDATION_FIXTURES = {"us6000uee5": NTWC_FIXTURE}

# Validation targets from SPEC 4.1 (median absolute error, minutes).
TARGETS = {"open": 10.0, "sheltered": 20.0}
SHELTERED_GROUPS = {"juan_de_fuca_san_juans", "north_puget_sound", "central_south_puget_sound"}
OPEN_GROUPS = {"alaska", "wa_outer_coast", "oregon_coast", "california", "british_columbia",
               "dart_buoy_position"}

DISPLAY_ZONE = sites_mod.STATE_ZONE

OUTSIDE_GRID_NOTE = "rupture patch lies outside the grid"


class ModelDomainError(RuntimeError):
    """The earthquake lies outside the model grids: the travel-time model cannot be seeded.

    Not a fault of the model. A subclass of RuntimeError, so a handler written for the
    RuntimeError raised here before still catches it. `note` is the seeding note and
    `grid_bbox` the basin grid's (lon0, lat0, lon1, lat1), longitudes on its 0..360 axis.
    """

    def __init__(self, message: str, *, note: str | None = None, grid_bbox=None):
        super().__init__(message)
        self.note = note
        self.grid_bbox = grid_bbox


def parse_utc(s: str | None) -> datetime | None:
    if not s:
        return None
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


def iso(dt: datetime | None) -> str | None:
    return None if dt is None else dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def local_text(dt: datetime, zone: str, country: str | None) -> str:
    """Local display time with an explicit zone.

    United States sites use the zone abbreviation (PST, AKST). Canadian sites use the UTC
    offset instead: British Columbia keeps one offset all year, and the abbreviation the
    time-zone database gives for it is not the name people there use.
    """
    loc = dt.astimezone(ZoneInfo(zone))
    if country == "CA":
        utc_offset = loc.utcoffset()
        assert utc_offset is not None  # loc comes from astimezone(ZoneInfo), so it is never naive
        off = utc_offset.total_seconds() / 3600.0
        sign = "+" if off >= 0 else "-"
        hours = f"{abs(off):g}"
        return loc.strftime("%Y-%m-%d %H:%M") + f" UTC{sign}{hours}"
    return loc.strftime("%Y-%m-%d %H:%M %Z")


def eta_uncertainty_min(eta_min: float, water_class: str) -> float:
    """Half-width of the ETA range in minutes.

    Open coast: the larger of 10 minutes or 5 percent of the travel time.
    Sheltered inland water: the larger of 20 minutes or 8 percent of the travel time.
    These follow the SPEC 4.1 validation targets; out/eta_validation.json reports how
    many official arrival times fall inside the range.
    """
    if water_class == "sheltered":
        return max(20.0, 0.08 * eta_min)
    return max(10.0, 0.05 * eta_min)


def _isochrones(grid: Grid, eta_min: np.ndarray, origin: datetime | None, tol: float,
                clip_out=None, digits: int = 3) -> list[dict]:
    z = np.ma.masked_invalid(eta_min)
    if z.count() == 0:
        return []
    gen = contour_generator(x=grid.lon, y=grid.lat, z=z, line_type=LineType.Separate)
    lo = int(np.ceil(float(z.min()) / ISO_STEP_MIN)) * ISO_STEP_MIN
    hi = int(min(float(z.max()), ISO_MAX_MIN))
    feats = []
    for level in range(max(lo, ISO_STEP_MIN), hi + 1, ISO_STEP_MIN):
        lines = [LineString(a) for a in gen.lines(float(level)) if len(a) >= 2]
        if not lines:
            continue
        geom = shapely.simplify(MultiLineString(lines), tol)
        if clip_out is not None:
            geom = geom.difference(clip_out)
        if geom.is_empty:
            continue
        parts = [g for g in getattr(geom, "geoms", [geom]) if g.geom_type == "LineString" and g.length > 2 * tol]
        if not parts:
            continue
        coords = [[[round(x, digits), round(y, digits)] for x, y in p.coords] for p in parts]
        feats.append({"type": "Feature",
                      "properties": {"minutes": level, "major": level % ISO_MAJOR_MIN == 0,
                                     "grid": grid.name,
                                     "time_utc": iso(origin + timedelta(minutes=level)) if origin else None,
                                     "method": tt.METHOD_LABEL, "label": UNOFFICIAL_LABEL},
                      "geometry": {"type": "MultiLineString", "coordinates": coords}})
    return feats


def _write_eta_grid(path: Path, grid: Grid, eta_min: np.ndarray, event: dict) -> None:
    with netCDF4.Dataset(path, "w", format="NETCDF4") as ds:
        ds.title = f"tsunami-module ETA grid {grid.name}, event {event['event_id']}"
        ds.method = tt.METHOD_LABEL
        ds.label = UNOFFICIAL_LABEL
        ds.origin_time = event.get("origin_time") or "not reported"
        ds.lon_axis = "0_360" if grid.lon_360 else "-180_180"
        ds.createDimension("lat", grid.lat.size); ds.createDimension("lon", grid.lon.size)
        ds.createVariable("lat", "f8", ("lat",))[:] = grid.lat
        ds.createVariable("lon", "f8", ("lon",))[:] = grid.lon
        v = ds.createVariable("eta_minutes", "f4", ("lat", "lon"), zlib=True, complevel=4,
                              least_significant_digit=2, fill_value=np.float32(-9999.0))
        v.units = "minutes after origin time"
        v[:] = np.where(np.isfinite(eta_min), eta_min, -9999.0).astype("float32")


def solve_event(event: dict, log=print) -> dict:
    """Solve Grid A from the rupture patch, then the Grid B nest from Grid A."""
    t0 = time.time()
    ga, gb = load_grid("A"), load_grid("B")
    raw_lat: Any = event.get("latitude")   # may be None: float(None) raises TypeError, handled below
    raw_lon: Any = event.get("longitude")
    try:
        lat, lon = float(raw_lat), float(raw_lon)
    except (TypeError, ValueError):
        lat = lon = float("nan")
    if not (np.isfinite(lat) and np.isfinite(lon)):
        # No position is not a position outside the grids: a plain failure, never "out_of_domain" (rule 3).
        raise RuntimeError("cannot seed the travel-time model: epicentre position not reported")
    if not ga.contains(lat, lon):
        # Outside the stated modelled area: no arrival times, even when the padded patch would reach the grid (D01).
        raise ModelDomainError(f"cannot seed the travel-time model: {OUTSIDE_GRID_NOTE}",
                               note=OUTSIDE_GRID_NOTE, grid_bbox=ga.bbox())
    planes = rupture.candidate_planes(event)
    si, sj, note = rupture.patch_cells(ga, event, planes)
    if si.size == 0:
        if note == OUTSIDE_GRID_NOTE:
            raise ModelDomainError(f"cannot seed the travel-time model: {note}", note=note, grid_bbox=ga.bbox())
        raise RuntimeError(f"cannot seed the travel-time model: {note}")
    graph_a = tt.build_graph(ga)
    eta_a = tt.solve(graph_a, si, sj)
    log(f"  grid A solved: {graph_a.n} ocean cells, {si.size} source cells, {time.time() - t0:.0f} s")
    del graph_a
    bi, bj, bt = tt.boundary_seeds(ga, eta_a, gb)
    in_b = gb.contains(event["latitude"], event["longitude"])
    if in_b:   # a source inside the nest also seeds the nest directly
        pi, pj, _ = rupture.patch_cells(gb, event, planes)
        bi, bj, bt = np.concatenate([bi, pi]), np.concatenate([bj, pj]), np.concatenate([bt, np.zeros(pi.size)])
    graph_b = tt.build_graph(gb)
    eta_b = tt.solve(graph_b, bi, bj, bt)
    log(f"  grid B solved: {graph_b.n} ocean cells, {bi.size} boundary seeds, {time.time() - t0:.0f} s")
    return {"A": ga, "B": gb, "eta_a_min": eta_a / 60.0, "eta_b_min": eta_b / 60.0,
            "planes": planes, "source_cells": int(si.size), "source_note": note}


def _eta_at(sol: dict, grid_name: str, i: int, j: int) -> float:
    v = (sol["eta_b_min"] if grid_name == "B" else sol["eta_a_min"])[i, j]
    return float(v) if np.isfinite(v) else float("nan")


def site_etas(sol: dict, event: dict) -> list[dict]:
    """Earliest modelled arrival along each site's shoreline."""
    origin = parse_utc(event.get("origin_time"))
    fc, cands = sites_mod.load_sites(), sites_mod.load_candidates()
    rows = []
    for f in fc["features"]:
        p = dict(f["properties"])
        best = None
        for c in cands.get(p["site_id"], []):
            v = _eta_at(sol, c["grid"], c["i"], c["j"])
            if np.isfinite(v) and (best is None or v < best[0]):
                best = (v, c)
        lon, lat = f["geometry"]["coordinates"]
        wclass = sites_mod.water_class(lat, lon)
        row = {**p, "water_class": wclass, "eta_minutes": None, "eta_uncertainty_minutes": None,
               "eta_utc": None, "eta_earliest_utc": None, "eta_latest_utc": None, "eta_local": None,
               "eta_note": None, "shore_lat": lat, "shore_lon": lon,
               "method": tt.METHOD_LABEL, "label": UNOFFICIAL_LABEL,
               "event_id": event["event_id"], "origin_time_utc": event.get("origin_time"),
               "data_as_of_utc": event.get("updated")}
        if best is None:
            row["eta_note"] = "not reached by the model grid"
        else:
            v, c = best
            unc = eta_uncertainty_min(v, wclass)
            row.update(eta_minutes=round(v, 1), eta_uncertainty_minutes=round(unc, 0),
                       shore_lat=c["lat"], shore_lon=c["lon"], grid=c["grid"],
                       wet_cell_distance_m=c["distance_m"], wet_cell_far=bool(c["distance_m"] > sites_mod.FAR_FLAG_M))
            if origin is None:
                row["eta_note"] = "origin time not reported; only minutes after origin are available"
            else:
                arr = origin + timedelta(minutes=v)
                row["eta_utc"] = iso(arr)
                row["eta_earliest_utc"] = iso(arr - timedelta(minutes=unc))
                row["eta_latest_utc"] = iso(arr + timedelta(minutes=unc))
                zone = p.get("time_zone") or DISPLAY_ZONE.get(p.get("state") or "")
                if zone:
                    row["eta_local"] = local_text(arr, zone, p.get("country"))
            notes = []
            if row["wet_cell_far"]:
                notes.append("nearest tidal-water cell is more than 5 km from the site boundary")
            if wclass == "sheltered":
                notes.append("sheltered inland water: arrival time is less certain")
            row["eta_note"] = "; ".join(notes) or row["eta_note"]
        rows.append(row)
    rows.sort(key=lambda r: (r["eta_minutes"] is None, r["eta_minutes"] or 0.0, r["name"]))
    return rows


CSV_COLUMNS = ["site_id", "name", "name_full", "area_type", "state", "admin_area", "water_class",
               "eta_utc", "eta_earliest_utc", "eta_latest_utc", "eta_local",
               "eta_minutes", "eta_uncertainty_minutes", "eta_scope", "eta_note",
               "shore_lat", "shore_lon", "grid", "wet_cell_distance_m", "wet_cell_far", "country", "time_zone",
               "method", "label", "event_id", "origin_time_utc", "data_as_of_utc", "source", "tier"]


def validate(sol: dict, event: dict, fixture: Path | None = None) -> dict | None:
    """Compare modelled arrival times with the official NTWC table. No per-site tuning."""
    fixture = fixture or VALIDATION_FIXTURES.get(event.get("event_id"))
    if fixture is None or not fixture.exists():
        return None
    origin = parse_utc(event.get("origin_time"))
    if origin is None:
        return None
    raw = json.loads(fixture.read_text(encoding="utf-8"))
    rows, groups = [], {}
    for s in raw["sites"]:
        gname = "B" if sol["B"].contains(s["lat"], s["lon"], margin_deg=0.05) else "A"
        cell = tt.nearest_ocean_cell(sol[gname], s["lat"], s["lon"], max_cells=60 if gname == "B" else 6)
        official = parse_utc(s["forecast_arrival_utc"])
        r = {"name": s["name"], "group": s["group"], "grid": gname, "official_utc": iso(official),
             "model_utc": None, "error_min": None, "cell_distance_m": None}
        if cell is not None:
            i, j, d = cell
            v = _eta_at(sol, gname, i, j)
            r["cell_distance_m"] = round(d, 0)
            if np.isfinite(v):
                model = origin + timedelta(minutes=v)
                r["model_utc"] = iso(model)
                # official is None when the fixture has no arrival time: that raises TypeError today, unchanged
                error_min = round((model - official).total_seconds() / 60.0, 1)  # ty: ignore[unsupported-operator]
                r["error_min"] = error_min
                kind = "sheltered" if s["group"] in SHELTERED_GROUPS else "open"
                r["inside_stated_range"] = bool(abs(error_min) <= eta_uncertainty_min(v, kind))
        rows.append(r)
        if r["error_min"] is not None:
            groups.setdefault(s["group"], []).append(r["error_min"])

    def stats(vals):
        a = np.abs(vals)
        return {"n": len(vals), "median_abs_error_min": round(float(np.median(a)), 1),
                "max_abs_error_min": round(float(a.max()), 1),
                "median_signed_error_min": round(float(np.median(vals)), 1)}

    by_group = {}
    for g, vals in sorted(groups.items()):
        st = stats(vals)
        target = TARGETS["sheltered" if g in SHELTERED_GROUPS else "open"]
        st["target_median_abs_error_min"] = target
        st["target_met"] = bool(st["median_abs_error_min"] <= target)
        by_group[g] = st
    combined = {}
    for label, names in (("outer_coast_and_alaska", OPEN_GROUPS), ("salish_sea_and_puget_sound", SHELTERED_GROUPS)):
        vals = [v for g in names for v in groups.get(g, [])]
        if vals:
            st = stats(vals)
            target = TARGETS["sheltered" if names is SHELTERED_GROUPS else "open"]
            st["target_median_abs_error_min"] = target
            st["target_met"] = bool(st["median_abs_error_min"] <= target)
            combined[label] = st
    scored = [r for r in rows if r["error_min"] is not None]
    return {"official_source_url": raw.get("source_url"), "official_retrieved_at": raw.get("retrieved_at_utc"),
            "official_note": "NTWC forecast arrival times are quantized to 5 minutes and use NTWC's own origin time",
            "error_sign": "model minus official, minutes; negative means the model arrives earlier",
            "model_method": tt.METHOD_LABEL, "sites_compared": len(scored), "sites_in_fixture": len(rows),
            "share_inside_stated_eta_range": round(float(np.mean([r["inside_stated_range"] for r in scored])), 2) if scored else None,
            "combined": combined, "by_group": by_group, "sites": rows}


def run(event: dict, out_dir: Path = paths.OUT, log=print) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    origin = parse_utc(event.get("origin_time"))
    log(f"travel-time run for {event['event_id']} (M{event['magnitude']}, origin {event.get('origin_time') or 'not reported'})")
    sol = solve_event(event, log)
    ga, gb = sol["A"], sol["B"]

    rows = site_etas(sol, event)
    with open(out_dir / "eta_sites.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=CSV_COLUMNS, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)
    feats = [{"type": "Feature", "id": r["site_id"], "properties": r,
              "geometry": {"type": "Point", "coordinates": [r["shore_lon"], r["shore_lat"]]}} for r in rows]
    meta = {"event_id": event["event_id"], "origin_time": event.get("origin_time"),
            "data_as_of": event.get("updated"), "method": tt.METHOD_LABEL, "label": UNOFFICIAL_LABEL,
            "eta_definition": "earliest modelled first arrival along the site's shoreline, if a tsunami was generated",
            "site_source": sites_mod.SOURCE, "site_sources": [sites_mod.SOURCE, sites_mod.SOURCE_BC]}
    (out_dir / "eta_sites.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "metadata": meta, "features": feats}), encoding="utf-8")

    b_lon0, b_lat0, b_lon1, b_lat1 = gb.bbox()
    b_box_360 = box(b_lon0 % 360.0, b_lat0, b_lon1 % 360.0, b_lat1)
    iso_feats = _isochrones(ga, sol["eta_a_min"], origin, tol=0.02, clip_out=b_box_360, digits=3)
    iso_feats += _isochrones(gb, sol["eta_b_min"], origin, tol=0.002, digits=4)
    (out_dir / "isochrones.geojson").write_text(
        json.dumps({"type": "FeatureCollection",
                    "metadata": {**meta, "step_minutes": ISO_STEP_MIN,
                                 "lon_note": "grid A lines use a continuous 0-360 longitude axis; grid B lines use -180..180"},
                    "features": iso_feats}), encoding="utf-8")

    src_feats = [{"type": "Feature", "properties": {"kind": "epicenter", "event_id": event["event_id"],
                                                     "magnitude": event["magnitude"],
                                                     "origin_time": event.get("origin_time")},
                  "geometry": {"type": "Point", "coordinates": [event["longitude"], event["latitude"]]}}]
    for k, p in enumerate(sol["planes"]):
        src_feats.append({"type": "Feature",
                          "properties": {"kind": "rupture_patch", "candidate": k + 1, **p,
                                         "scaling": rupture.SCALING_CITATION, "label": UNOFFICIAL_LABEL},
                          "geometry": {"type": "Polygon", "coordinates": [rupture.patch_outline(event, p)]}})
    (out_dir / "source.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "metadata": meta, "features": src_feats}), encoding="utf-8")

    _write_eta_grid(out_dir / "eta_grid_A.nc", ga, sol["eta_a_min"], event)
    _write_eta_grid(out_dir / "eta_grid_B.nc", gb, sol["eta_b_min"], event)

    val = validate(sol, event)
    if val is not None:
        (out_dir / "eta_validation.json").write_text(json.dumps(val, indent=1), encoding="utf-8")
    run_meta = {**meta, "source_patch": {"planes": sol["planes"], "source_cells": sol["source_cells"],
                                         "note": sol["source_note"], "scaling": rupture.SCALING_CITATION,
                                         "plane_choice": "union of both nodal planes" if len(sol["planes"]) > 1 else "single"},
                "grids": {"A": {"file": "eta_grid_A.nc", "bbox": ga.bbox(), "lon_axis": "0_360", "cell_arcsec": 120},
                          "B": {"file": "eta_grid_B.nc", "bbox": gb.bbox(), "lon_axis": "-180_180", "cell_arcsec": 15}},
                "sites_total": len(rows), "sites_with_eta": sum(r["eta_minutes"] is not None for r in rows),
                "isochrone_features": len(iso_feats), "validation_file": "eta_validation.json" if val else None}
    (out_dir / "eta_run.json").write_text(json.dumps(run_meta, indent=1), encoding="utf-8")
    log(f"  wrote {out_dir / 'eta_sites.csv'} ({run_meta['sites_with_eta']} of {len(rows)} sites with an ETA)")
    return {"rows": rows, "validation": val, "meta": run_meta, "solution": sol,
            "sites_fc": {"type": "FeatureCollection", "metadata": meta, "features": feats}}
