"""Building footprints near Tribal locations (context layer; docs/CONTRACT.md section 7f).

What this step does
  1. Draws a window around every Tribal location in the site layer: the site's
     area polygon widened by WINDOW_BUFFER_M, or a disc of POINT_WINDOW_M where
     the site is a point only.
  2. Asks the building source (tsunami.ingest.buildings) for the 0.1 degree
     cells those windows touch near tidal water.
  3. Keeps a building when its centre is inside a window and it is either
     within COASTAL_BAND_M of tidal water, as this module's bathymetry grids
     resolve it, or inside or at the edge of an official hazard zone.
  4. Marks each kept building against the official published hazard-zone
     polygons of tsunami.foundation.hazard whose features carry tier T0: "in"
     when its centre is inside one, "edge" when its outline comes within the
     edge tolerance of its state (EDGE_TOLERANCE_M) of one, because the
     published edge is uncertain. Washington is marked against the
     full-resolution DS-22 polygons in their own projected CRS.
  5. Writes the database files: buildings.parquet, buildings.pmtiles.gz,
     buildings.json, README.txt and LICENSE-ODbL-1.0.txt. The tiles are a
     PMTiles version 3 archive at zoom TILE_ZOOM; the .gz ending is part of the
     name only. The building outlines are a database under the Open Database
     License 1.0, published with its licence, its readme and the whole table.

What it never does (CLAUDE.md rules 2 and 3)
  - It computes no inundation extent, no water depth and no "flooded" or
    "dry" class for any building. The only hazard statement is whether a
    building lies within an official published polygon, labeled with that
    polygon's scenario and publisher.
  - It attaches no ground elevation and it does not estimate or fill in a
    height. A height is shown only where the source reports one.

Run:  python -m tsunami.cli build-buildings [--release R] [--refresh] [--offline]
Needs the optional packages: `uv pip install -e ".[buildings]"`.
"""
from __future__ import annotations

import hashlib
import json
import math
import textwrap
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import Point, shape

from .. import paths
from ..ingest import buildings as source_mod
from ..ingest.buildings import CELL_DEG, cell_bbox, cell_of

COASTAL_BAND_M = 2000.0     # keep buildings this close to tidal water (plus the grid's own half-cell tolerance)
WINDOW_BUFFER_M = 300.0     # widen a site area by this much (the stored areas are simplified to about 100 m)
POINT_WINDOW_M = 2000.0     # radius of the window where a site has no area polygon
# Per state (owner Q1): OR polygons are generalized by the service to about 40 m; WA polygons are
# the full-resolution DS-22 ones, from 10 m and 3 m model grids smoothed by the publisher.
EDGE_TOLERANCE_M = {"OR": 50.0, "WA": 10.0}
DEFAULT_EDGE_TOLERANCE_M = 50.0
US_FOOT_M = 1200.0 / 3937.0  # the US survey foot of EPSG:2927
EDGE_WHY = {"OR": "the published polygons are generalized to about 40 m",
            "WA": "the polygons come from 10 m and 3 m model grids, smoothed by the publisher"}
WA_FULL_GENERALIZED = ("full resolution as published (smoothed by the publisher; 10 m regional and 3 m TRMS "
                       "model grids)")
AWAITING_TIER = "official layer awaiting a tier ruling"
# A mark that comes from an area the publisher did not model for tsunami inundation (WA DS-22's "Areas not
# modeled" feature, owner Q5 (a)) carries this kind (tile field zk, Parquet official_zone_kind), so the page
# says it in the source's own words and never as a modelled hazard zone. A mark from a modelled area wins.
NOT_MODELLED_KIND = "not_modelled"
TILE_ZOOM = 13              # one zoom level: a tile is about 3 km wide; the map overzooms from it
TILE_EXTENT = 8192          # tile coordinate range: about 0.4 m per unit at this zoom and these latitudes
TILE_LAYER = "buildings"
LATTICE = 5                 # sample points per side when asking whether a cell is near tidal water
M_PER_DEG = 111_195.0

INDEX = paths.BUILDINGS / "buildings.json"
PARQUET = paths.BUILDINGS / "buildings.parquet"
# The .gz ending is part of the name only (the file is a plain PMTiles archive): static hosts that
# compress other types on the fly then answer range requests on it unchanged.
TILES = paths.BUILDINGS / "buildings.pmtiles.gz"
README = paths.BUILDINGS / "README.txt"
LICENSE = paths.BUILDINGS / "LICENSE-ODbL-1.0.txt"
ODBL_TEXT = Path(__file__).parent / "licenses" / "ODbL-1.0.txt"
ODBL_SHA256 = "607680718977f6f6c9607972afd98f208573f19251315ed1362a8589b51beaf5"
ODBL_NAME = "Open Database License 1.0"
ODBL_URI = "https://opendatacommons.org/licenses/odbl/1-0/"
NOTICE = ("Made available under the Open Database License 1.0; see README.txt and LICENSE-ODbL-1.0.txt "
          "published with this file")
TILES_DESCRIPTION = ("Building outlines near Tribal locations. (c) OpenStreetMap contributors, Overture Maps "
                     "Foundation, and the other sources listed in README.txt. Made available under the Open "
                     "Database License 1.0, https://opendatacommons.org/licenses/odbl/1-0/ . Context layer: no "
                     "inundation is computed. See README.txt and LICENSE-ODbL-1.0.txt beside this file.")

LAYER_LABEL = ("Building outlines from public map data, for orientation. Not a survey: buildings can be "
               "missing, out of date or misplaced, and nothing here says who is inside them.")
ZONE_LABEL = "Official published hazard zone for a scenario. Not the expected inundation for this event."
NOT_SAFETY = ("Outside the zones shown is not the same as outside the hazard: only some official scenarios are "
              "loaded, the studies do not cover every shoreline, and this tool computes no flooding of its own.")
COUNT_METHOD = ("Count of mapped building outlines against the official published polygons. Low: the "
                "building's centre is inside a polygon. High: its outline also comes within the edge "
                "tolerance of its state.")
COUNT_LABEL = ("Derived by this module from public map data and official polygons. Not an official count, "
               "not a count of people, and not a forecast of damage for any event.")
UNAVAILABLE_HINT = "Building outlines are not included in this copy of the data."
MISSING_FILE = UNAVAILABLE_HINT + " The building index is present but one of its files is missing."


# ---- small geometry helpers ---------------------------------------------------

def buffer_m(geom, metres: float):
    """Buffer a longitude / latitude geometry by a distance in metres (local scale at its latitude)."""
    k = max(0.05, math.cos(math.radians(geom.representative_point().y)))
    scale = np.array([k, 1.0])
    g = shapely.transform(geom, lambda xy: xy * scale)
    g = g.buffer(metres / M_PER_DEG, quad_segs=6)
    return shapely.transform(g, lambda xy: xy / scale)


def polygons_only(g):
    """The polygonal part of a geometry (repairing can leave stray lines and points behind)."""
    if g is None or g.is_empty:
        return shapely.Polygon()
    if g.geom_type in ("Polygon", "MultiPolygon"):
        return g
    parts = [p for p in getattr(g, "geoms", []) if p.geom_type in ("Polygon", "MultiPolygon")]
    return shapely.unary_union(parts) if parts else shapely.Polygon()


def _valid_polygon(g):
    if g is None:
        return shapely.Polygon()
    if not g.is_valid:
        g = shapely.make_valid(g)
    return polygons_only(g)


def classify_zone(centre_inside: np.ndarray, outline_near: np.ndarray) -> np.ndarray:
    """"in", "edge" or None per building. Pure function.

    centre_inside: the building's centre is inside an official polygon.
    outline_near:  its outline meets a polygon widened by the edge tolerance.
    """
    out = np.full(centre_inside.shape, None, dtype=object)
    out[np.asarray(outline_near, bool)] = "edge"
    out[np.asarray(centre_inside, bool)] = "in"
    return out


def edge_tolerance_m(state) -> float:
    """The edge tolerance in metres for a state's official layer (50 m for a state not listed)."""
    return EDGE_TOLERANCE_M.get(state, DEFAULT_EDGE_TOLERANCE_M)


def count_method(state) -> str:
    """The count method sentence of one state, naming its edge tolerance and why."""
    why = EDGE_WHY.get(state, "the published polygons are generalized")
    return ("Count of mapped building outlines against the official published polygons. Low: the building's "
            "centre is inside a polygon. High: its outline also comes within about "
            f"{edge_tolerance_m(state):.0f} m of one ({why}).")


def count_range(zone: np.ndarray) -> dict:
    """Low and high counts of buildings in an official zone. Pure function."""
    low = int(np.sum(zone == "in"))
    return {"low": low, "high": low + int(np.sum(zone == "edge"))}


# ---- tidal water --------------------------------------------------------------

class TidalDistance:
    """Distance from a point to the nearest ocean-connected wet cell of the module's grids."""

    def __init__(self):
        from .grids import load_grid
        from .sites import _CoastIndex
        self.ga, self.gb = load_grid("A"), load_grid("B")
        self.ia, self.ib = _CoastIndex(self.ga), _CoastIndex(self.gb)

    def __call__(self, lat, lon):
        """Return (distance_m, tolerance_m): the tolerance is half a cell diagonal of the grid used."""
        lat = np.atleast_1d(np.asarray(lat, dtype=float))
        lon = np.atleast_1d(np.asarray(lon, dtype=float))
        gb, m = self.gb, 0.05
        in_b = ((lat >= gb.lat[0] + m) & (lat <= gb.lat[-1] - m)
                & (lon >= gb.lon[0] + m) & (lon <= gb.lon[-1] - m))
        dist = np.full(lat.shape, np.inf)
        tol = np.zeros(lat.shape)
        for mask, idx in ((in_b, self.ib), (~in_b, self.ia)):
            if mask.any():
                g = idx.grid
                dist[mask] = idx.nearest(lat[mask], lon[mask])[2]
                tol[mask] = 0.5 * np.hypot(g.dlat * M_PER_DEG,
                                           g.dlon * M_PER_DEG * np.cos(np.radians(lat[mask])))
        return dist, tol


# ---- inputs -------------------------------------------------------------------

def site_windows() -> list[dict]:
    """One window per Tribal location: its widened area, or a disc where it is a point only."""
    sites = json.loads(paths.SITES_GEOJSON.read_text(encoding="utf-8"))
    areas = json.loads((paths.SITES / "tribal_site_areas.geojson").read_text(encoding="utf-8"))
    area_of = {f["properties"]["site_id"]: _valid_polygon(shape(f["geometry"])) for f in areas["features"]}
    out = []
    for f in sites["features"]:
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"][:2]
        area = area_of.get(p["site_id"])
        if area is not None and not area.is_empty:
            geom, basis = buffer_m(area, WINDOW_BUFFER_M), "area"
        else:
            geom, basis = buffer_m(Point(lon, lat), POINT_WINDOW_M), "point"
        out.append({"site_id": p["site_id"], "name": p.get("name"), "state": p.get("state"),
                    "basis": basis, "geom": geom})
    return out


def _hazard_fc() -> dict:
    try:
        fc = json.loads((paths.CACHE / "hazard" / "hazard_zones.geojson").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return fc if isinstance(fc, dict) else {}


def _zone_entry(geom, p: dict, **extra) -> dict:
    return {"geom": geom, "state": p.get("state"), "publisher": p.get("publisher"),
            "scenario": p.get("scenario"), "zone": p.get("zone"), "citation": p.get("citation"),
            "source_url": p.get("source_url"), "generalized": p.get("generalized"),
            "dataset_citation": p.get("dataset_citation"), "published": p.get("published"),
            "edition": p.get("edition"), "tier": p.get("tier"), **extra}


def cell_zones() -> list[dict]:
    """The display polygons of hazard_zones.geojson (simplified, 50 m near), used only to choose the cells to
    read. They mark no building, so they are not tier-gated; the cells read stay the same as before B2a."""
    zones = []
    for f in _hazard_fc().get("features", []):
        g = _valid_polygon(shape(f["geometry"]))
        if g.is_empty:
            continue
        zones.append(_zone_entry(g, f["properties"], near=buffer_m(g, DEFAULT_EDGE_TOLERANCE_M)))
    return zones


def official_zones() -> tuple[list[dict], dict, list[str]]:
    """The official polygons buildings are marked against, the coverage note, and the states withheld.

    Only a state whose features all carry tier "T0" is used (CLAUDE.md rule 4); a state with any
    feature lacking it is withheld and marks nothing. Washington is read at full resolution from
    DS-22 (hazard.washington_full) and marked in EPSG:2927; when that fails the build fails (no
    fallback to the simplified polygons). Other states use hazard_zones.geojson with a buffer in metres.
    """
    fc = _hazard_fc()
    coverage = (fc.get("metadata") or {}).get("coverage") or {}
    by_state: dict[str, list] = {}
    for f in fc.get("features", []):
        by_state.setdefault(f["properties"].get("state"), []).append(f)
    zones, withheld = [], []
    for state, feats in by_state.items():
        if not all(f["properties"].get("tier") == "T0" for f in feats):
            withheld.append(state)
            continue
        tol = edge_tolerance_m(state)
        if state == "WA":
            from . import hazard
            for item in hazard.washington_full():
                p = {**item["props"], "generalized": WA_FULL_GENERALIZED}
                kind = NOT_MODELLED_KIND if p.get("zone") == hazard.WA_ZONE_NOT_MODELLED else None
                zones.append(_zone_entry(item["geom_2927"], p, proj="EPSG:2927", tol=tol / US_FOOT_M,
                                         near=None, tol_m=tol, kind=kind))
            continue
        for f in feats:
            g = _valid_polygon(shape(f["geometry"]))
            if g.is_empty:
                continue
            zones.append(_zone_entry(g, f["properties"], near=buffer_m(g, tol), tol_m=tol))
    # Modelled areas first (a stable sort): select_and_tag gives a mark to the first zone that makes it,
    # so a building marked by a modelled area and a not-modelled one carries the modelled area's mark.
    zones.sort(key=lambda z: z.get("kind") is not None)
    return zones, coverage, sorted(s for s in withheld if s)


def query_cells(windows: list[dict], zones: list[dict], tidal) -> list[tuple[int, int]]:
    """Lattice cells to fetch: they meet a window and are near tidal water or meet an official zone."""
    zone_tree = shapely.STRtree([z["near"] for z in zones]) if zones else None
    frac = (np.arange(LATTICE) + 0.5) / LATTICE
    cells: set[tuple[int, int]] = set()
    rejected: set[tuple[int, int]] = set()
    for w in windows:
        g = w["geom"]
        shapely.prepare(g)
        minx, miny, maxx, maxy = g.bounds
        (i0, j0), (i1, j1) = cell_of(minx, miny), cell_of(maxx, maxy)
        for i in range(i0, i1 + 1):
            for j in range(j0, j1 + 1):
                c = (i, j)
                if c in cells:
                    continue
                west, south, east, north = cell_bbox(c)
                box = shapely.box(west, south, east, north)
                if not g.intersects(box):
                    continue
                if c not in rejected:
                    lon, lat = np.meshgrid(west + frac * CELL_DEG, south + frac * CELL_DEG)
                    dist, tol = tidal(lat.ravel(), lon.ravel())
                    step = CELL_DEG / LATTICE
                    half = 0.5 * math.hypot(step * M_PER_DEG,
                                            step * M_PER_DEG * math.cos(math.radians(south)))
                    if float(np.min(dist - tol)) <= COASTAL_BAND_M + half:
                        cells.add(c)
                        continue
                    rejected.add(c)
                # Far from tidal water: still wanted when an official zone reaches into the window here.
                if zone_tree is not None and zone_tree.query(box).size \
                        and zone_tree.query(box.intersection(g), predicate="intersects").size:
                    cells.add(c)
    return sorted(cells)


# ---- selection ----------------------------------------------------------------

def _projected_trees(centres, outlines, crs: str):
    """Trees of the centres and of the outlines, both moved once into a zone's CRS.

    Nothing is buffered (a full-resolution zone has millions of vertices): "edge" is the exact
    distance test of the prepared zone against each outline (predicate "dwithin").
    """
    from pyproj import Transformer
    tf = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    move = lambda g: shapely.transform(g, lambda x, y: tf.transform(x, y), interleaved=False)  # noqa: E731
    return shapely.STRtree(move(centres)), shapely.STRtree(move(outlines))


def select_and_tag(table, windows: list[dict], zones: list[dict], tidal) -> dict:
    """Pick the buildings to keep and mark them against the official zones.

    Returns arrays aligned with each other: the kept rows of `table`, their valid
    geometries, the sites whose window holds each centre, and the zone mark.
    """
    ids = table.column("id").to_numpy(zero_copy_only=False)
    _, first = np.unique(ids, return_index=True)       # a building on a cell edge arrives twice
    first.sort()
    table = table.take(first)
    geoms = shapely.from_wkb(table.column("geometry").to_numpy(zero_copy_only=False), on_invalid="ignore")
    bad = ~shapely.is_valid(geoms) | shapely.is_missing(geoms)
    if bad.any():
        geoms[bad] = [_valid_polygon(g) for g in geoms[bad]]
    type_id = shapely.get_type_id(geoms)
    ok = ((type_id == 3) | (type_id == 6)) & ~shapely.is_empty(geoms)

    centres = shapely.centroid(geoms)
    cx, cy = shapely.get_x(centres), shapely.get_y(centres)

    win_tree = shapely.STRtree([w["geom"] for w in windows])
    b_idx, w_idx = win_tree.query(centres, predicate="within")
    in_window = np.zeros(len(geoms), bool)
    in_window[b_idx] = True
    ok &= in_window

    centre_in = np.zeros(len(geoms), bool)
    outline_near = np.zeros(len(geoms), bool)
    zone_ref = np.full(len(geoms), -1, dtype=int)
    if zones:
        cand = np.nonzero(ok)[0]
        ctree = shapely.STRtree(centres[cand])
        gtree = shapely.STRtree(geoms[cand])
        projected: dict[str, tuple] = {}           # crs -> (centre tree, outline tree), both in that CRS
        for k, z in enumerate(zones):               # the zone is the prepared side of each test
            if z.get("proj"):
                if z["proj"] not in projected:
                    projected[z["proj"]] = _projected_trees(centres[cand], geoms[cand], z["proj"])
                pc_tree, po_tree = projected[z["proj"]]
                near = cand[po_tree.query(z["geom"], predicate="dwithin", distance=float(z["tol"]))]
            else:
                pc_tree = ctree
                near = cand[gtree.query(z["near"], predicate="intersects")]
            fresh = near[zone_ref[near] < 0]
            outline_near[near] = True
            zone_ref[fresh] = k
            inside = cand[pc_tree.query(z["geom"], predicate="contains")]
            zone_ref[inside[~centre_in[inside]]] = k   # an "in" match outranks an earlier "edge" match
            centre_in[inside] = True
    zone = classify_zone(centre_in, outline_near)

    dist, tol = tidal(cy, cx)
    near_tide = dist <= COASTAL_BAND_M + tol
    keep = ok & (near_tide | (zone != None))  # noqa: E711  (elementwise comparison with None)

    sites_of: dict[int, list[int]] = {}
    for b, w in zip(b_idx.tolist(), w_idx.tolist()):
        if keep[b]:
            sites_of.setdefault(b, []).append(w)
    rows = np.nonzero(keep)[0]
    return {"table": table.take(rows), "geoms": geoms[rows], "lon": cx[rows], "lat": cy[rows],
            "zone": zone[rows], "zone_ref": zone_ref[rows],
            "site_idx": [sorted(sites_of[b]) for b in rows.tolist()],
            "kept_by_zone_only": int(np.sum(keep & ~near_tide)),
            "considered": int(len(geoms)), "inside_a_window": int(np.sum(in_window))}


# ---- outputs ------------------------------------------------------------------

def _sha256(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _masked(values, fill):
    """(array, mask) for pyogrio: mask is True where the value is missing."""
    mask = np.array([v is None or (isinstance(v, float) and math.isnan(v)) for v in values], bool)
    return np.array([fill if m else v for v, m in zip(values, mask)]), mask


def write_tiles(sel: dict, states: list, zone_states: list, path=None, zone_kinds=None) -> dict:
    """Vector tiles at one zoom level, written by GDAL's PMTiles driver (through pyogrio). Default path TILES."""
    import pyogrio.raw
    path = TILES if path is None else path
    t = sel["table"]
    height = [None if v is None else round(float(v), 1) for v in t.column("height_m").to_pylist()]
    kinds = list(zone_kinds) if zone_kinds is not None else [None] * t.num_rows
    fields = {
        "h": _masked(height, 0.0),                                   # metres above ground, as reported
        "z": _masked(list(sel["zone"]), ""),                         # "in" | "edge" (official zone)
        "zs": _masked(zone_states, ""),                              # state whose official layer gave the mark
        "zk": _masked(kinds, ""),                                    # "not_modelled" when an area not modelled gave it
        "st": _masked(states, ""),                                   # state or province of the Tribal location
        "c": _masked(t.column("class").to_pylist(), ""),             # building class, where the source has one
        "n": _masked(t.column("name").to_pylist(), ""),              # building name, where the source has one
        "hs": _masked(t.column("height_source").to_pylist(), ""),    # dataset the height came from
        "fs": _masked(t.column("footprint_source").to_pylist(), ""), # dataset the outline came from
    }
    tmp = path.with_name(path.stem + ".build.pmtiles")
    for p in (tmp, path.with_name(tmp.name + ".tmp.mbtiles")):
        p.unlink(missing_ok=True)
    pyogrio.raw.write(
        str(tmp), geometry=shapely.to_wkb(sel["geoms"]),
        field_data=[v[0] for v in fields.values()], fields=list(fields),
        field_mask=[v[1] for v in fields.values()],
        geometry_type="MultiPolygon", promote_to_multi=True, crs="EPSG:4326",
        driver="PMTiles", layer=TILE_LAYER, encoding="UTF-8",
        MINZOOM=TILE_ZOOM, MAXZOOM=TILE_ZOOM, EXTENT=TILE_EXTENT, BUFFER=TILE_EXTENT // 50,
        # Limits far above what any tile here holds: the writer drops features when a tile exceeds them.
        MAX_SIZE=8_000_000, MAX_FEATURES=400_000,
        NAME="Building outlines near Tribal locations", TYPE="overlay",
        DESCRIPTION=TILES_DESCRIPTION)
    tmp.replace(path)
    return {"url": f"buildings/{path.name}", "format": "pmtiles", "source_layer": TILE_LAYER,
            "minzoom": TILE_ZOOM, "maxzoom": TILE_ZOOM, "extent": TILE_EXTENT,
            "bytes": path.stat().st_size, "sha256": _sha256(path)}


def _zone_notes(zones: list[dict], coverage: dict, withheld=()) -> dict:
    by_state: dict[str, dict] = {}
    for state in ("AK", "BC", "WA", "OR", "CA"):
        mine = [z for z in zones if z["state"] == state]
        if not mine:
            note = (AWAITING_TIER if state in withheld else
                    "No official hazard-zone layer is loaded for this state or province, so buildings here "
                    "carry no zone mark.")
            by_state[state] = {"loaded": False, "note": note}
            continue
        scenarios = sorted({str(z["scenario"]) for z in mine})
        first = lambda key: next((z.get(key) for z in mine if z.get(key)), None)  # noqa: E731
        modelled = [z for z in mine if z.get("kind") is None] or mine
        by_state[state] = {"loaded": True, "publisher": mine[0]["publisher"], "zone": modelled[0]["zone"],
                           "scenarios": scenarios, "coverage": coverage.get(state),
                           "generalized": mine[0]["generalized"], "source_url": mine[0]["source_url"],
                           "tier": "T0", "edge_tolerance_m": edge_tolerance_m(state),
                           "count_method": count_method(state),
                           "dataset_citation": first("dataset_citation") or first("citation"),
                           "published": first("published"), "edition": first("edition")}
        # An area the publisher did not model: its own words (the source's CITATION), for a mark against it.
        area = next((z for z in mine if z.get("kind") == NOT_MODELLED_KIND), None)
        if area is not None:
            by_state[state]["not_modelled_area"] = {"zone": area.get("zone"), "citation": area.get("citation")}
    return by_state


def unavailable(error: str = UNAVAILABLE_HINT) -> dict:
    """The /api/buildings payload when the layer has not been built."""
    return {"status": "unavailable", "error": error, "layer": "buildings", "tier": "T0", "tiles": None,
            "source": None, "counts": None, "labels": {"layer": LAYER_LABEL, "zone": ZONE_LABEL,
                                                       "not_safety": NOT_SAFETY}}


def load_index() -> dict:
    """The /api/buildings payload: the built index, or an explicit "unavailable"."""
    try:
        idx = json.loads(INDEX.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return unavailable()
    tiles = idx.get("tiles") if isinstance(idx, dict) else None
    if not tiles or idx.get("status") != "ok":
        return unavailable()
    # An index built before the database package existed (no "package") is not served either.
    if _missing(idx):
        return unavailable(MISSING_FILE)
    return idx


def _missing(idx: dict) -> list[str]:
    names = file_names(idx)
    if names is None:
        return ["the index does not name all four files"]
    return [f"{n} is missing from {INDEX.parent.name}/" for n in names if not (INDEX.parent / n).is_file()]


def missing_files() -> list[str]:
    """Why a built index is not served (load_index answered MISSING_FILE): each file it names that is
    not beside it, or a note that it names no package. Empty when there is no built index."""
    try:
        idx = json.loads(INDEX.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(idx, dict) or idx.get("status") != "ok" or not idx.get("tiles"):
        return []
    return _missing(idx)


def _basename(url) -> str:
    return str(url or "").rsplit("/", 1)[-1]


def file_names(idx: dict) -> list[str] | None:
    """Basenames of the files an index names beside itself: the archive, README, licence and the
    Parquet copy, in that order. None when the index names no package or a name is empty."""
    pkg = idx.get("package") if isinstance(idx, dict) else None
    if not isinstance(pkg, dict):
        return None
    urls = [(idx.get("tiles") or {}).get("url")] + [(pkg.get(k) or {}).get("url") for k in ("readme", "license", "copy")]
    names = [_basename(u) for u in urls]
    return names if all(names) else None


# ---- the ODbL package ---------------------------------------------------------

def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _wrap(text: str, first: str = "  ", rest: str | None = None) -> list[str]:
    return textwrap.wrap(text, width=78, initial_indent=first, subsequent_indent=first if rest is None else rest,
                         break_long_words=False, break_on_hyphens=False)


def _tolerance(row: dict, zones: dict) -> str:
    n = row.get("edge_tolerance_m", zones.get("edge_tolerance_m"))
    return f"about {float(n):.0f} m" if isinstance(n, (int, float)) else "not reported"


def readme_text(index: dict) -> str:
    """README.txt of the database, filled from the index (docs/CONTRACT.md section 7f). Pure function, ASCII."""
    src = index.get("source") or {}
    zones = index.get("zones") or {}
    rep = lambda v: "not reported" if v in (None, "") else str(v)  # noqa: E731
    out = ["Building outlines near Tribal locations (ATNI-SHIELD tsunami module)", "",
           "Tier: T0 (public data only).", "",
           "This folder holds a database of building outlines. It is made available",
           "under the Open Database License 1.0 (ODbL 1.0):",
           "  https://opendatacommons.org/licenses/odbl/1-0/",
           "The full licence text is LICENSE-ODbL-1.0.txt, beside this file. Rights in",
           "individual contents are licensed under the terms listed under Credits.",
           "The code licence of ATNI-SHIELD (PolyForm Noncommercial 1.0.0) covers the",
           "code only and does not apply to this database.", "",
           "Files",
           "  buildings.pmtiles.gz  the database as vector tiles (PMTiles version 3,",
           "                        zoom 13). The .gz ending is part of the name only,",
           "                        so that web servers answer range requests",
           "                        correctly; the file is not a gzip stream. Rename it",
           "                        to buildings.pmtiles to open it in other tools.",
           "  buildings.parquet     the whole database as one table (Parquet, zstd;",
           "                        geometry as WKB in EPSG:4326). This is the",
           "                        machine-readable copy offered under ODbL 4.6.",
           "  LICENSE-ODbL-1.0.txt  the licence.",
           "  README.txt            this file.", "",
           "Source"]
    out += _wrap(f"Overture Maps Foundation buildings, release {rep(src.get('release'))}, read from "
                 f"{rep(src.get('source_url'))} between {rep(src.get('retrieved_at_earliest'))} and "
                 f"{rep(src.get('retrieved_at'))}.")
    out += ["  Overture's licence for the buildings theme: ODbL.", "", "Credits (as the sources give them)"]
    for c in src.get("credits") or []:
        share = (f"Outlines: {int(c.get('footprints') or 0):,}; heights: {int(c.get('heights') or 0):,}."
                 if "footprints" in c or "heights" in c else f"Role: {c.get('role') or 'not reported'}.")
        out += _wrap(f"- {c.get('text')}. Licence: {c.get('license') or 'not reported'}, {c.get('license_url')}. "
                     + share, "  ", "    ")
    out += ["", "Changes made to the source"]
    out += _wrap(f"Selection: {rep((index.get('extent') or {}).get('rule'))}")
    out += ["  Each kept outline is marked against official published hazard-zone",
            "  polygons only:"]
    by_state = zones.get("by_state") or {}
    for st, row in by_state.items():
        if row.get("loaded"):
            scen = "; ".join(str(s).rstrip(". ") for s in row.get("scenarios") or []) or "not reported"
            out += _wrap(f"- {st}: {rep(row.get('publisher'))}, scenario {scen}, "
                         f"{row.get('edition') or 'edition not reported'}; edge tolerance "
                         f"{_tolerance(row, zones)}.", "  ", "    ")
            area = row.get("not_modelled_area")
            if isinstance(area, dict):
                out += _wrap(f"- {st}: the layer also holds an area the publisher did not model for "
                             f"tsunami inundation, in the source's words: \"{rep(area.get('citation'))}\". "
                             f"A mark against that area carries zk \"{NOT_MODELLED_KIND}\".", "  ", "    ")
    for st, row in by_state.items():
        if not row.get("loaded") and "tier ruling" in str(row.get("note") or ""):
            out += _wrap(f"- {st}: no marks; the official layer is awaiting a tier ruling.", "  ", "    ")
    out += ['  "in": the outline\'s centre is inside a polygon. "edge": the outline',
            "  comes within the edge tolerance of one. The polygons are not part of",
            "  this database; their agencies publish them.",
            "  Outlines are not edited. No flooding, water depth or damage is",
            "  computed. No height is estimated: a missing height is left missing.", "",
            "Fields (tile name, then the Parquet column)",
            "  h   height_m             height above ground in metres, as reported",
            "  hs  height_source        dataset the height came from",
            "  fs  footprint_source     dataset the outline came from",
            "  z   official_zone        in | edge",
            "  zs  official_zone_state  state whose official layer gave the mark",
            "  zk  official_zone_kind   not_modelled when the mark comes from an area",
            "                           the publisher did not model for tsunami",
            "                           inundation; absent otherwise",
            "  st  state                state or province of the Tribal location",
            "                           whose window holds the building",
            "  c   class                building class from the source",
            "  n   name                 building name from the source",
            "  Parquet only: id (Overture id), floors, subtype, geometry.",
            "  An absent value means not reported or not applicable.", "",
            "Not a survey: buildings can be missing, out of date or misplaced, and",
            "nothing here says who is inside them. Outside the zones shown is not the",
            "same as outside the hazard. Follow official instructions:",
            "https://www.tsunami.gov", "",
            f"Built {rep(index.get('built_at'))} by build-buildings (ATNI-SHIELD tsunami module).", ""]
    text = "\n".join(out)
    text.encode("ascii")            # raises on any non-ASCII character from the data
    return text


def write_package(index: dict) -> dict:
    """Write LICENSE-ODbL-1.0.txt and README.txt beside the archive; return the index's "package" block.

    Called after the Parquet copy and the tiles are written. Refuses an altered licence text and a
    Parquet copy that still carries a site_ids column.
    """
    import pyarrow.parquet as pq

    text = ODBL_TEXT.read_bytes()
    if hashlib.sha256(text).hexdigest() != ODBL_SHA256:
        raise RuntimeError(f"{ODBL_TEXT.name} is not the ODbL 1.0 text this module ships (sha256 differs)")
    columns = list(pq.read_schema(PARQUET).names)
    if "site_ids" in columns:
        raise RuntimeError("the Parquet copy carries a site_ids column; it must not be published")
    LICENSE.write_bytes(text)
    README.write_bytes(readme_text(index).encode("ascii"))
    return {"readme": {"url": f"buildings/{README.name}", "sha256": _sha256(README)},
            "license": {"url": f"buildings/{LICENSE.name}", "sha256": ODBL_SHA256, "name": ODBL_NAME,
                        "uri": ODBL_URI},
            "copy": {"url": f"buildings/{PARQUET.name}", "format": "parquet", "bytes": PARQUET.stat().st_size,
                     "sha256": _sha256(PARQUET), "columns": columns}}


def build(*, source_key: str = "overture", release: str | None = None, refresh: bool = False,
          offline: bool = False, log=print) -> dict:
    import pyarrow as pa
    import pyarrow.parquet as pq

    built_at = _now()           # the build's own run time (not a record time)
    paths.BUILDINGS.mkdir(parents=True, exist_ok=True)
    windows = site_windows()
    zones, coverage, withheld = official_zones()
    tidal = TidalDistance()
    cells = query_cells(windows, cell_zones(), tidal)
    log(f"buildings: {len(windows)} site windows, {len(zones)} official zone polygons"
        + (f" (withheld, no tier: {', '.join(withheld)})" if withheld else "") + f", {len(cells)} cells to read")

    source = source_mod.get_source(source_key, release)
    raw, receipt = source_mod.fetch_cells(source, cells, paths.BUILDINGS, refresh=refresh, offline=offline, log=log)
    sel = select_and_tag(raw, windows, zones, tidal)
    t = sel["table"]
    n = t.num_rows
    if n == 0:
        raise RuntimeError("no building was selected; the layer is left as it was")
    log(f"buildings: {receipt['rows_before_dedupe']} rows read, {sel['considered']} distinct, "
        f"{sel['inside_a_window']} inside a site window, {n} kept")

    states = [windows[ks[0]]["state"] for ks in sel["site_idx"]]
    zone = sel["zone"]
    zone_state = [zones[k]["state"] if k >= 0 else None for k in sel["zone_ref"].tolist()]
    zone_kind = [zones[k].get("kind") if k >= 0 else None for k in sel["zone_ref"].tolist()]
    has_height = np.array([v is not None for v in t.column("height_m").to_pylist()], bool)

    datasets: dict[str, int] = {}
    for v in t.column("footprint_source").to_pylist():
        datasets[v or "not reported"] = datasets.get(v or "not reported", 0) + 1
    height_sources: dict[str, int] = {}
    for v in t.column("height_source").to_pylist():
        if v:
            height_sources[v] = height_sources.get(v, 0) + 1
    # Before anything is written: a dataset with no credit line stops the build here.
    credits = source_mod.credits_for(datasets, height_sources)

    # No building-to-location column: the database names the state or province only.
    out = t.append_column("state", pa.array(states, pa.string())) \
           .append_column("official_zone", pa.array(list(zone), pa.string())) \
           .append_column("official_zone_state", pa.array(zone_state, pa.string())) \
           .append_column("official_zone_kind", pa.array(zone_kind, pa.string()))
    geom_col = out.schema.get_field_index("geometry")
    out = out.set_column(geom_col, "geometry", pa.array(shapely.to_wkb(sel["geoms"]).tolist(), pa.binary()))
    meta = {"source": source.key, "release": str(source.release), "license": source.license,
            "source_url": source.source_url(), "retrieved_at": str(receipt["retrieved_at"]),
            "crs": "EPSG:4326", "geometry_encoding": "WKB", "tier": "T0",
            "license_url": ODBL_URI, "attribution": source.attribution,
            "credits": json.dumps(credits), "notice": NOTICE}
    pq.write_table(out.replace_schema_metadata(meta), PARQUET, compression="zstd")

    tiles = write_tiles(sel, states, zone_state, zone_kinds=zone_kind)
    tiles["bounds"] = [round(float(v), 5) for v in shapely.total_bounds(sel["geoms"])]

    states_arr = np.array(states, dtype=object)
    by_state = {}
    notes = _zone_notes(zones, coverage, withheld)
    for st in ("AK", "BC", "WA", "OR", "CA"):
        m = states_arr == st
        row = {"buildings": int(m.sum()), "with_reported_height": int((m & has_height).sum())}
        row["in_official_zone"] = count_range(zone[m]) if notes[st]["loaded"] else None
        by_state[st] = row

    index = {
        "status": "ok", "error": None, "layer": "buildings", "tier": "T0", "built_at": built_at,
        "source": {**source.describe(), "retrieved_at": receipt["retrieved_at"],
                   "retrieved_at_earliest": receipt["retrieved_at_earliest"],
                   "footprint_datasets": datasets, "height_datasets": height_sources, "credits": credits},
        "tiles": tiles,
        "counts": {"buildings": n, "with_reported_height": int(has_height.sum()),
                   "without_reported_height": int(n - has_height.sum()), "by_state": by_state},
        "height": {"field": "h", "units": "m", "meaning": source.height_meaning,
                   "estimated_by_this_module": False,
                   "missing": "not reported: the field is absent and the building is drawn flat"},
        "extent": {"rule": ("Buildings whose centre is inside a Tribal location's window (its area widened "
                            f"by {WINDOW_BUFFER_M:.0f} m, or a {POINT_WINDOW_M / 1000:.0f} km disc where the "
                            "location is a point only) and that are within about "
                            f"{COASTAL_BAND_M / 1000:.0f} km of tidal water as this module's bathymetry grids "
                            "resolve it, or inside or at the edge of an official hazard zone. Buildings "
                            "elsewhere are not loaded."),
                   "coastal_band_m": COASTAL_BAND_M, "window_buffer_m": WINDOW_BUFFER_M,
                   "point_window_m": POINT_WINDOW_M, "site_windows": len(windows), "cells_read": len(cells)},
        "zones": {"field": "z",
                  "values": {"in": "the building's centre is inside an official published hazard-zone polygon",
                             "edge": ("the building's outline comes within the edge tolerance of its state "
                                      "(by_state edge_tolerance_m) of an official polygon, so which side of the "
                                      "published edge it is on is uncertain")},
                  "kinds": {NOT_MODELLED_KIND: ("the mark (field zk) comes from an area the publisher did not "
                                                "model for tsunami inundation; by_state not_modelled_area gives "
                                                "the source's own words for it")},
                  "by_state": notes,
                  "count_method": COUNT_METHOD, "count_label": COUNT_LABEL},
        "fields": {"h": "height above ground in metres, as reported by the source; absent when not reported",
                   "z": "official zone mark: in | edge; absent otherwise",
                   "zs": "state whose official hazard-zone layer gave the mark; absent when there is none",
                   "zk": ("not_modelled when the mark comes from an area the publisher did not model for "
                          "tsunami inundation; absent otherwise"),
                   "st": "state or province of the Tribal location whose window holds the building",
                   "c": "building class from the source; absent when not reported",
                   "n": "building name from the source; absent when not reported",
                   "hs": "dataset the height came from; absent when there is no height",
                   "fs": "dataset the outline came from; absent when not reported"},
        "labels": {"layer": LAYER_LABEL, "zone": ZONE_LABEL, "not_safety": NOT_SAFETY},
    }
    index["package"] = write_package(index)
    INDEX.write_text(json.dumps(index, indent=1), encoding="utf-8")

    return {"buildings": n, "with_reported_height": int(has_height.sum()),
            "kept_by_zone_only": sel["kept_by_zone_only"], "cells": len(cells),
            "cells_fetched": receipt["cells_fetched"], "release": source.release,
            "tiles_bytes": tiles["bytes"], "by_state": by_state,
            "files": [TILES.name, PARQUET.name, INDEX.name, README.name, LICENSE.name]}
