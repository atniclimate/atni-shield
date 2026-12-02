"""Tribal location layer (SPEC 3.2). T0 public data only.

Two sources, both read in place and never copied whole:

  United States: US Census Bureau TIGER/Line 2024 AIANNH (American Indian /
      Alaska Native / Native Hawaiian Areas), the public fallback named in the
      SPEC. Names and area types are the Census Bureau's, carried unchanged.

  British Columbia: the ATNI Cascadia Nation registry in the shared Tribal data
      pool (`cascadia-registry/`): First Nation names and location points from
      Indigenous Services Canada, reserve polygons from Natural Resources Canada
      (Aboriginal Lands of Canada), both under the Open Government Licence -
      Canada. The data steward confirmed T0 for this use on 2026-11-30 UTC.
      Only the registry index and boundary files are read. Contacts are not.

A boundary here is a representation, not a statement of jurisdiction.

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
from typing import Any

import numpy as np
import shapefile  # pyshp
import shapely
from scipy import ndimage
from scipy.spatial import cKDTree  # ty: ignore[missing-module-member] scipy stubs omit cKDTree; it exists at runtime
from shapely.geometry import shape

from .. import paths
from .geo import chord_to_m, haversine_m, unit_xyz
from .grids import Grid, load_grid

MAX_SITE_DISTANCE_M = 10_000.0   # features farther than this from tidal water are not coastal sites
FAR_FLAG_M = 5_000.0             # SPEC 4.1: flag a site whose wet cell is more than 5 km away
DENSIFY_DEG = 0.004              # boundary sampling step, about one Grid B cell
MAX_CANDIDATES = 400
STATES = {"AK", "WA", "OR", "CA"}
STATE_ZONE = {"AK": "America/Anchorage", "WA": "America/Los_Angeles", "OR": "America/Los_Angeles",
              "CA": "America/Los_Angeles", "BC": "America/Vancouver"}

SCOPE_AREA = "earliest point along the area's shoreline"
SCOPE_COMMUNITY = "community location point"
SCOPE_COASTAL_RESERVE = "nearest coastal reserve land (the community location is inland)"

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
SOURCE_BC = {
    "name": "ATNI Cascadia Nation registry (ISC First Nation Locations; NRCan Aboriginal Lands of Canada)",
    "url": "https://open.canada.ca/",
    "license": "Open Government Licence - Canada 2.0",
    "attribution": ("Contains information licensed under the Open Government Licence - Canada, "
                    "Indigenous Services Canada and Natural Resources Canada"),
    "tier": "T0",
    "tier_basis": "confirmed by the data steward in session, 2026-11-30 UTC",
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


def _sample_points(geom, extra=()) -> np.ndarray:
    """Densified boundary vertices plus a representative interior point, as lon/lat rows."""
    pts = [list(c) for c in extra]
    if geom is not None and not geom.is_empty:
        if geom.geom_type in ("Point", "MultiPoint"):
            pts += shapely.get_coordinates(geom).tolist()
        else:
            line = shapely.segmentize(geom.boundary, DENSIFY_DEG)
            pts += shapely.get_coordinates(line).tolist()
            rp = geom.representative_point()
            pts.append([rp.x, rp.y])
    return np.asarray(pts, dtype=float).reshape(-1, 2)


class _Placer:
    """Places one feature on the grids: shoreline point, wet cell, candidates."""

    def __init__(self):
        self.ga, self.gb = load_grid("A"), load_grid("B")
        self.ia, self.ib = _CoastIndex(self.ga), _CoastIndex(self.gb)

    def in_region(self, lat: float, lon: float) -> bool:
        return self.ga.contains(lat, lon)

    def place(self, pts: np.ndarray):
        """Return (shore_lon, shore_lat, grid, wet_lat, wet_lon, distance_m, candidates) or None."""
        if pts.size == 0:
            return None
        ga, gb = self.ga, self.gb
        lon, lat = pts[:, 0], pts[:, 1]
        in_b = np.array([gb.contains(la, lo, margin_deg=0.05) for la, lo in zip(lat, lon)])
        gi = np.zeros(lat.size, int); gj = np.zeros(lat.size, int); gd = np.full(lat.size, np.inf)
        for mask, idx in ((in_b, self.ib), (~in_b, self.ia)):
            if mask.any():
                i, j, d = idx.nearest(lat[mask], lon[mask])
                gi[mask], gj[mask], gd[mask] = i, j, d
        k = int(np.argmin(gd))
        dmin = float(gd[k])
        if not np.isfinite(dmin) or dmin > MAX_SITE_DISTANCE_M:
            return None
        g = gb if in_b[k] else ga
        cell_diag = float(haversine_m(g.lat[gi[k]], 0.0, g.lat[gi[k]] + g.dlat, g.dlon))
        tol = max(dmin * 1.5, cell_diag)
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
        wet_lon = ((float(g.lon[gj[k]]) + 180.0) % 360.0) - 180.0
        return (round(float(lon[k]), 5), round(float(lat[k]), 5), "B" if in_b[k] else "A",
                round(float(g.lat[gi[k]]), 5), round(wet_lon, 5), dmin, clist)


def _feature(site_id: str, placed, props: dict) -> dict:
    shore_lon, shore_lat, grid_name, wet_lat, wet_lon, dmin, clist = placed
    p = {"site_id": site_id, **props,
         "grid": grid_name, "wet_cell_lat": wet_lat, "wet_cell_lon": wet_lon,
         "wet_cell_distance_m": round(dmin, 0), "wet_cell_far": bool(dmin > FAR_FLAG_M),
         "shore_candidate_count": len(clist),
         "low_lying": None,
         "low_lying_note": "not evaluated: the source layer carries no elevation and no official hazard-zone layer is loaded for this area",
         "tier": "T0"}
    return {"type": "Feature", "id": site_id, "properties": p,
            "geometry": {"type": "Point", "coordinates": [shore_lon, shore_lat]}}


def _area(site_id: str, name: str, name_full: str, geom) -> dict:
    simple = geom.simplify(0.001, preserve_topology=True)
    return {"type": "Feature", "id": site_id,
            "properties": {"site_id": site_id, "name": name, "name_full": name_full},
            "geometry": json.loads(shapely.to_geojson(shapely.set_precision(simple, 1e-5)))}


def _state_lookup(county_zip: Path):
    """Point to (state code, county-equivalent name) from the Census county boundaries."""
    r = shapefile.Reader(str(county_zip))
    geoms, codes = [], []
    for sr in r.iterShapeRecords():
        record, shp = sr.record, sr.shape
        assert record is not None and shp is not None   # iterShapeRecords yields both for every feature
        st = record["STUSPS"]
        if st in STATES:
            geoms.append(shape(shp.__geo_interface__))
            codes.append((st, record["NAMELSAD"]))
    tree = shapely.STRtree(geoms)

    def lookup(lon: float, lat: float):
        pt = shapely.Point(lon, lat)
        hits = tree.query(pt, predicate="intersects")
        if len(hits):
            return codes[int(hits[0])]
        k = tree.nearest(pt)
        if k is not None and geoms[int(k)].distance(pt) < 0.5:
            return codes[int(k)]
        return (None, None)

    return lookup


def _bc_region_lookup(registry_dir: Path):
    """Point to BC Emergency Management and Climate Readiness response region name, or None."""
    path = registry_dir / "geo" / "bc-regions.json"
    if not path.exists():
        return lambda lon, lat: None
    fc = json.loads(path.read_text(encoding="utf-8"))
    geoms = [shape(f["geometry"]) for f in fc["features"]]
    names = [f["properties"].get("name") for f in fc["features"]]
    tree = shapely.STRtree(geoms)

    def lookup(lon: float, lat: float):
        pt = shapely.Point(lon, lat)
        hits = tree.query(pt, predicate="intersects")
        if len(hits):
            return names[int(hits[0])]
        k = tree.nearest(pt)
        return names[int(k)] if k is not None and geoms[int(k)].distance(pt) < 0.5 else None

    return lookup


def _us_sites(placer: _Placer, aiannh_zip: Path, county_zip: Path):
    state_of = _state_lookup(county_zip)
    r = shapefile.Reader(str(aiannh_zip))
    feats, areas, cands, n_region = [], [], {}, 0
    for sr in r.iterShapeRecords():
        assert sr.record is not None and sr.shape is not None   # iterShapeRecords yields both for every feature
        rec: dict[str, Any] = sr.record.as_dict()
        lat0, lon0 = float(rec["INTPTLAT"]), float(rec["INTPTLON"])
        if not placer.in_region(lat0, lon0):
            continue
        n_region += 1
        geom = shape(sr.shape.__geo_interface__)
        if not geom.is_valid:
            geom = shapely.make_valid(geom)
        placed = placer.place(_sample_points(geom))
        if placed is None:
            continue
        site_id = "aiannh-" + rec["GEOID"]
        state, county = state_of(lon0, lat0)
        cands[site_id] = placed[6]
        feats.append(_feature(site_id, placed, {
            "name": rec["NAME"], "name_full": rec["NAMELSAD"],
            "area_type": MTFCC_LABEL.get(rec["MTFCC"], "Census AIANNH area"),
            "census_mtfcc": rec["MTFCC"],
            "recognition": {"F": "federal", "S": "state"}.get(rec["AIANNHR"]),
            "state": state, "country": "US", "time_zone": STATE_ZONE.get(state or ""),
            "admin_area": county, "admin_area_type": "county or equivalent (US Census)",
            "eta_scope": SCOPE_AREA, "source": SOURCE["name"]}))
        areas.append(_area(site_id, rec["NAME"], rec["NAMELSAD"], geom))
    return feats, areas, cands, n_region


def _bc_sites(placer: _Placer, registry_dir: Path):
    """British Columbia First Nations from the Cascadia Nation registry (index and boundaries only)."""
    index_path = registry_dir / "registry" / "nations-index.json"
    if not index_path.exists():
        return [], [], {}, 0, f"registry not found at {registry_dir}"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    region_of = _bc_region_lookup(registry_dir)
    feats, areas, cands, n_region = [], [], {}, 0
    for n in index["nations"]:
        if n.get("kind") != "first-nation" or "BC" not in (n.get("jurisdictions") or []):
            continue
        hq = n.get("hq")            # [lat, lon] or null
        geom = None
        bpath = registry_dir / "geo" / "boundaries" / f"{n['id']}.json"
        if n.get("hasBoundary") and bpath.exists():
            fc = json.loads(bpath.read_text(encoding="utf-8"))
            parts = [shape(f["geometry"]) for f in fc.get("features", []) if f.get("geometry")]
            parts = [g if g.is_valid else shapely.make_valid(g) for g in parts]
            if parts:
                geom = shapely.unary_union(parts)
        extra = [(hq[1], hq[0])] if hq else []
        ref = extra[0] if extra else (geom.representative_point().coords[0] if geom is not None else None)
        if ref is None or not placer.in_region(ref[1], ref[0]):
            continue
        n_region += 1
        # A First Nation's reserves are often scattered, some far from the community. The site
        # is the community location point when that is on tidal water; only when it is inland
        # does the site fall back to the Nation's nearest coastal reserve land.
        placed = placer.place(_sample_points(None, extra)) if extra else None
        scope = SCOPE_COMMUNITY
        if placed is None:
            placed = placer.place(_sample_points(geom))
            scope = SCOPE_COASTAL_RESERVE
        if placed is None:
            continue
        site_id = n["id"]
        name = n.get("preferredName") or n["name"]
        cands[site_id] = placed[6]
        feats.append(_feature(site_id, placed, {
            "name": name, "name_full": name,
            "area_type": ("First Nation reserve lands (NRCan Aboriginal Lands of Canada)" if geom is not None
                          else "First Nation location point (Indigenous Services Canada)"),
            "census_mtfcc": None, "recognition": None,
            "state": "BC", "country": "CA", "time_zone": n.get("tz") or STATE_ZONE["BC"],
            "admin_area": region_of(*(extra[0] if extra else (placed[0], placed[1]))),
            "admin_area_type": "emergency response region (BC Emergency Management and Climate Readiness)",
            "eta_scope": scope, "source": SOURCE_BC["name"]}))
        if geom is not None:
            areas.append(_area(site_id, name, name, geom))
    return feats, areas, cands, n_region, None


def build_sites(aiannh_zip: Path = paths.RAW_AIANNH, county_zip: Path = paths.RAW_COUNTIES,
                registry_dir: Path = paths.RAW_CASCADIA, out_dir: Path = paths.SITES) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    placer = _Placer()
    feats, areas, cands, n_us = _us_sites(placer, aiannh_zip, county_zip)
    bc_feats, bc_areas, bc_cands, n_bc, bc_note = _bc_sites(placer, registry_dir)
    feats += bc_feats; areas += bc_areas; cands.update(bc_cands)
    feats.sort(key=lambda f: (f["properties"]["state"] or "ZZ", f["properties"]["name"]))
    counts: dict = {}
    for f in feats:
        counts[f["properties"]["state"] or "unknown"] = counts.get(f["properties"]["state"] or "unknown", 0) + 1
    meta = {"sources": [SOURCE, SOURCE_BC], "source": SOURCE,
            "crs": "EPSG:4326 (sources are NAD83 geographic, treated as WGS84)",
            "feature_count": len(feats), "by_state": counts,
            "features_in_region_before_coastal_filter": n_us + n_bc,
            "coastal_filter_m": MAX_SITE_DISTANCE_M,
            "british_columbia": bc_note or f"{len(bc_feats)} coastal First Nations of {n_bc} in the model region",
            "representation_note": "A boundary here is a representation, not a statement of jurisdiction."}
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
    51N, or between 47.0N and 48.1N east of 123.3W. Fjords and inlets elsewhere (the
    British Columbia mainland coast, Southeast Alaska) are NOT classed as sheltered by
    this rule, although arrival times at their heads are also less certain.
    """
    if 48.1 <= lat <= 51.0 and -124.6 <= lon <= -121.0:
        return "sheltered"
    if 47.0 <= lat < 48.1 and -123.3 <= lon <= -121.0:
        return "sheltered"
    return "open"
