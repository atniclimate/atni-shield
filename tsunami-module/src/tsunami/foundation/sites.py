"""Tribal location layer (SPEC 3.2). T0 public data only.

Source: US Census Bureau TIGER/Line 2024 AIANNH (American Indian / Alaska
Native / Native Hawaiian Areas), the public fallback named in the SPEC. Names
and area types are the Census Bureau's, carried through unchanged. No location
is invented: British Columbia First Nations are absent until the operator
supplies a T0 source.

For each coastal feature this builds:
  - a representative shoreline point (the boundary point nearest tidal water),
  - the nearest ocean-connected wet cell in Grid B (or Grid A outside the nest),
  - the distance between them, flagged when over 5 km,
  - a list of shoreline candidate cells, so that the travel-time step can report
    the earliest arrival anywhere along the feature's shoreline.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import shapefile  # pyshp
import shapely
from scipy import ndimage
from scipy.spatial import cKDTree
from shapely.geometry import shape

from .. import paths
from .geo import chord_to_m, haversine_m, m_to_chord, unit_xyz
from .grids import Grid, load_grid

MAX_SITE_DISTANCE_M = 10_000.0   # features farther than this from tidal water are not coastal sites
FAR_FLAG_M = 5_000.0             # SPEC 4.1: flag a site whose wet cell is more than 5 km away
DENSIFY_DEG = 0.004              # boundary sampling step, about one Grid B cell
MAX_CANDIDATES = 400
STATES = {"AK", "WA", "OR", "CA"}

MTFCC_LABEL = {
    "G2101": "Reservation (Census AIANNH)",
    "G2102": "Off-reservation trust land (Census AIANNH)",
    "G2120": "Hawaiian home land (Census AIANNH)",
    "G2130": "Alaska Native Village Statistical Area (Census AIANNH)",
    "G2140": "Oklahoma Tribal Statistical Area (Census AIANNH)",
    "G2150": "State Designated Tribal Statistical Area (Census AIANNH)",
    "G2160": "Tribal Designated Statistical Area (Census AIANNH)",
    "G2170": "Joint-use area (Census AIANNH)",
}

SOURCE = {
    "name": "US Census Bureau TIGER/Line 2024 AIANNH",
    "url": "https://www2.census.gov/geo/tiger/TIGER2024/AIANNH/tl_2024_us_aiannh.zip",
    "license": "US Government work, public domain",
    "tier": "T0",
}


class _CoastIndex:
    """Nearest ocean-connected wet cell lookup for one grid."""

    def __init__(self, grid: Grid):
        self.grid = grid
        land = ~grid.ocean
        coastal = grid.ocean & ndimage.binary_dilation(land, structure=np.ones((3, 3), bool))
        self.ci, self.cj = np.nonzero(coastal)
        self.tree = cKDTree(unit_xyz(grid.lat[self.ci], grid.lon[self.cj]))

    def nearest(self, lat: np.ndarray, lon: np.ndarray):
        """Return (i, j, distance_m) of the nearest ocean cell for each point."""
        g = self.grid
        glon = g.norm_lon(lon)
        i = np.rint((lat - g.lat[0]) / g.dlat).astype(int)
        j = np.rint((glon - g.lon[0]) / g.dlon).astype(int)
        inside = (i >= 0) & (i < g.lat.size) & (j >= 0) & (j < g.lon.size)
        ic, jc = np.clip(i, 0, g.lat.size - 1), np.clip(j, 0, g.lon.size - 1)
        own = inside & g.ocean[ic, jc]
        chord, k = self.tree.query(unit_xyz(lat, glon))
        oi = np.where(own, ic, self.ci[k])
        oj = np.where(own, jc, self.cj[k])
        dist = np.where(own, haversine_m(lat, glon, g.lat[ic], g.lon[jc]), chord_to_m(chord))
        return oi, oj, dist


def _boundary_points(geom) -> np.ndarray:
    line = shapely.segmentize(geom.boundary, DENSIFY_DEG)
    xy = shapely.get_coordinates(line)
    rp = geom.representative_point()
    return np.vstack([xy, [[rp.x, rp.y]]])


def _state_lookup(county_zip: Path):
    r = shapefile.Reader(str(county_zip))
    geoms, codes = [], []
    for sr in r.iterShapeRecords():
        st = sr.record["STUSPS"]
        if st in STATES:
            geoms.append(shape(sr.shape.__geo_interface__))
            codes.append(st)
    tree = shapely.STRtree(geoms)

    def lookup(lon: float, lat: float):
        pt = shapely.Point(lon, lat)
        hits = tree.query(pt, predicate="intersects")
        if len(hits):
            return codes[int(hits[0])]
        k = tree.nearest(pt)
        if k is not None and geoms[int(k)].distance(pt) < 0.5:
            return codes[int(k)]
        return None

    return lookup


def build_sites(aiannh_zip: Path = paths.RAW_AIANNH, county_zip: Path = paths.RAW_COUNTIES,
                out_dir: Path = paths.SITES) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    ga, gb = load_grid("A"), load_grid("B")
    ia, ib = _CoastIndex(ga), _CoastIndex(gb)
    state_of = _state_lookup(county_zip)

    r = shapefile.Reader(str(aiannh_zip))
    a_lon0, a_lat0, a_lon1, a_lat1 = ga.bbox()
    feats, areas, cands = [], [], {}
    n_region = 0
    for sr in r.iterShapeRecords():
        rec = sr.record.as_dict()
        lat0, lon0 = float(rec["INTPTLAT"]), float(rec["INTPTLON"])
        if not (a_lat0 <= lat0 <= a_lat1 and a_lon0 <= lon0 % 360.0 <= a_lon1):
            continue
        n_region += 1
        geom = shape(sr.shape.__geo_interface__)
        if not geom.is_valid:
            geom = shapely.make_valid(geom)
        pts = _boundary_points(geom)
        lon, lat = pts[:, 0], pts[:, 1]
        in_b = np.array([gb.contains(la, lo, margin_deg=0.05) for la, lo in zip(lat, lon)])
        gi = np.zeros(lat.size, int); gj = np.zeros(lat.size, int); gd = np.full(lat.size, np.inf)
        for mask, idx in ((in_b, ib), (~in_b, ia)):
            if mask.any():
                i, j, d = idx.nearest(lat[mask], lon[mask])
                gi[mask], gj[mask], gd[mask] = i, j, d
        k = int(np.argmin(gd))
        dmin = float(gd[k])
        if not np.isfinite(dmin) or dmin > MAX_SITE_DISTANCE_M:
            continue
        grid_name = "B" if in_b[k] else "A"
        g = gb if in_b[k] else ga
        cell_diag = haversine_m(g.lat[gi[k]], 0.0, g.lat[gi[k]] + g.dlat, g.dlon)
        tol = max(dmin * 1.5, float(cell_diag))
        sel = np.nonzero(gd <= tol)[0]
        seen, clist = set(), []
        for s in sel[np.argsort(gd[sel])]:
            key = ("B" if in_b[s] else "A", int(gi[s]), int(gj[s]))
            if key in seen:
                continue
            seen.add(key)
            clist.append({"grid": key[0], "i": key[1], "j": key[2],
                          "lat": round(float(lat[s]), 5), "lon": round(float(lon[s]), 5),
                          "distance_m": round(float(gd[s]), 0)})
        if len(clist) > MAX_CANDIDATES:
            keep = np.unique(np.linspace(0, len(clist) - 1, MAX_CANDIDATES).astype(int))
            clist = [clist[int(q)] for q in keep]
        site_id = "aiannh-" + rec["GEOID"]
        cands[site_id] = clist
        wet_lon = float(g.lon[gj[k]])
        wet_lon = ((wet_lon + 180.0) % 360.0) - 180.0
        props = {
            "site_id": site_id,
            "name": rec["NAME"],
            "name_full": rec["NAMELSAD"],
            "area_type": MTFCC_LABEL.get(rec["MTFCC"], "Census AIANNH area"),
            "census_mtfcc": rec["MTFCC"],
            "recognition": {"F": "federal", "S": "state"}.get(rec["AIANNHR"]),
            "state": state_of(lon0, lat0),
            "country": "US",
            "grid": grid_name,
            "wet_cell_lat": round(float(g.lat[gi[k]]), 5),
            "wet_cell_lon": round(wet_lon, 5),
            "wet_cell_distance_m": round(dmin, 0),
            "wet_cell_far": bool(dmin > FAR_FLAG_M),
            "shore_candidate_count": len(clist),
            "low_lying": None,
            "low_lying_note": "not evaluated: the source layer carries no elevation and hazard-zone intersection has not been run",
            "tier": "T0",
            "source": SOURCE["name"],
        }
        feats.append({"type": "Feature", "id": site_id, "properties": props,
                      "geometry": {"type": "Point",
                                   "coordinates": [round(float(lon[k]), 5), round(float(lat[k]), 5)]}})
        simple = geom.simplify(0.001, preserve_topology=True)
        areas.append({"type": "Feature", "id": site_id,
                      "properties": {"site_id": site_id, "name": rec["NAME"], "name_full": rec["NAMELSAD"]},
                      "geometry": json.loads(shapely.to_geojson(shapely.set_precision(simple, 1e-5)))})

    feats.sort(key=lambda f: (f["properties"]["state"] or "ZZ", f["properties"]["name"]))
    meta = {"source": SOURCE, "crs": "EPSG:4326 (source is NAD83 geographic, treated as WGS84)",
            "feature_count": len(feats), "features_in_region_before_coastal_filter": n_region,
            "coastal_filter_m": MAX_SITE_DISTANCE_M,
            "british_columbia": "no layer: awaiting a T0 source from the operator"}
    (out_dir / "tribal_sites.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "metadata": meta, "features": feats}), encoding="utf-8")
    (out_dir / "tribal_site_areas.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "metadata": meta, "features": areas}), encoding="utf-8")
    (out_dir / "tribal_site_shore_points.json").write_text(json.dumps(cands), encoding="utf-8")
    return meta


def load_sites() -> dict:
    return json.loads(paths.SITES_GEOJSON.read_text(encoding="utf-8"))


def load_candidates() -> dict:
    return json.loads(paths.SITES_CANDIDATES.read_text(encoding="utf-8"))


def water_class(lat: float, lon: float) -> str:
    """"sheltered" for the Salish Sea (Strait of Juan de Fuca, the San Juan and Gulf Islands,
    Strait of Georgia, Puget Sound and Hood Canal), otherwise "open".

    A documented box rule, not a physical measure: north of 48.1N and east of 124.6W up to
    51N, or between 47.0N and 48.1N east of 123.3W.
    """
    if 48.1 <= lat <= 51.0 and -124.6 <= lon <= -121.0:
        return "sheltered"
    if 47.0 <= lat < 48.1 and -123.3 <= lon <= -121.0:
        return "sheltered"
    return "open"
