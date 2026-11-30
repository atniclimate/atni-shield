"""Official hazard-zone context layer (SPEC 3.3).

Only official published polygons are shown, each labeled with its publisher and
scenario. They are a context layer and are never presented as the expected
inundation for a live event. This module computes no inundation extents.

Loaded:
  Oregon: DOGAMI tsunami evacuation zones (Open-File Report O-13-19), the
      DISTANT zone (AKMax scenario). Polygons are generalized by the map service.
  Washington: Washington Geological Survey tsunami hazard areas (Digital Data
      Series 22), the "Alaska subduction zone M9.2" maximal distant-source
      scenario, from the public bulk download. Simplified here for display.
Both are distant Alaska-source scenarios, the relevant kind for a distant
Alaska earthquake. The local Cascadia and Seattle Fault scenarios in the same
publications are not loaded.

Run:  python -m tsunami.foundation.hazard [--download]
The Washington layer needs the optional packages pyogrio and pyproj
(`uv pip install -e ".[hazard]"`) and the extracted geodatabase under
data/cache/hazard/wa_wgs/.
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone

import shapely
from shapely.geometry import shape

from .. import paths

HAZARD = paths.CACHE / "hazard"
RAW_DOGAMI = HAZARD / "dogami_distant_raw.geojson"
WA_ZIP = HAZARD / "ger_portal_tsunami_hazard.zip"
WA_GDB = HAZARD / "wa_wgs" / "WGS_TSUNAMI_HAZARD.gdb"
WA_URL = "https://fortress.wa.gov/dnr/geologydata/publications/data_download/ger_portal_tsunami_hazard.zip"
WA_SCENARIO = "Alaska subduction zone M9.2"
ZONES = HAZARD / "hazard_zones.geojson"
SITE_FLAGS = HAZARD / "site_hazard_flags.json"
DOGAMI_QUERY = ("https://services8.arcgis.com/8PAo5HGmvRMlF2eU/arcgis/rest/services/"
                "DOGAMI_Tsunami_Evacuation_Zones_2013/FeatureServer/0/query")
DOGAMI_PARAMS = {"where": "Type='Distant Tsunami Evacuation Zone'", "outFields": "Id,Location,Type",
                 "outSR": "4326", "maxAllowableOffset": "0.0004", "geometryPrecision": "5", "f": "geojson"}
NOT_EXPECTED = "Official published hazard zone for a scenario. Not the expected inundation for this event."
TOUCH_TOLERANCE_DEG = 0.0015   # about 150 m: both layers are generalized, so lean towards "intersects"
WA_SIMPLIFY_FT = 100.0         # about 30 m, in the source's State Plane feet


def _mtime(path) -> str:
    return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def download() -> None:
    import httpx
    HAZARD.mkdir(parents=True, exist_ok=True)
    r = httpx.get(DOGAMI_QUERY, params=DOGAMI_PARAMS, timeout=120,
                  headers={"User-Agent": "ATNI-SHIELD-tsunami-module/0.1"})
    r.raise_for_status()
    RAW_DOGAMI.write_bytes(r.content)


def extract_washington() -> bool:
    """Unpack only the vector geodatabase from the Washington bulk download, if it is present."""
    if WA_GDB.exists() or not WA_ZIP.exists():
        return WA_GDB.exists()
    import zipfile
    target = WA_GDB.parent
    target.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(WA_ZIP) as z:
        for name in z.namelist():
            if "WGS_TSUNAMI_HAZARD.gdb/" in name and not name.endswith("/"):
                rel = name[name.index("WGS_TSUNAMI_HAZARD.gdb/"):]
                out = (target / rel).resolve()
                if target.resolve() not in out.parents:
                    raise ValueError(f"unexpected path in archive: {name}")
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(z.read(name))
    return WA_GDB.exists()


def _oregon():
    if not RAW_DOGAMI.exists():
        return [], []
    raw = json.loads(RAW_DOGAMI.read_text(encoding="utf-8"))
    retrieved = _mtime(RAW_DOGAMI)
    feats, geoms = [], []
    for f in raw["features"]:
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        geoms.append(g)
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
            "publisher": "Oregon Department of Geology and Mineral Industries (DOGAMI)",
            "zone": "Distant tsunami evacuation zone",
            "scenario": "AKMax: maximum-considered distant tsunami from an Alaska source",
            "model_area": f["properties"].get("Location"),
            "citation": "DOGAMI Open-File Report O-13-19, tsunami evacuation zones",
            "source_url": DOGAMI_QUERY, "retrieved_at": retrieved,
            "generalized": "simplified by the map service to about 40 m for display",
            "label": NOT_EXPECTED, "state": "OR"}})
    return feats, geoms


def _polygons_only(g):
    """Drop the stray lines and points that repairing a geometry can leave behind."""
    if g.geom_type in ("Polygon", "MultiPolygon"):
        return g
    parts = [p for p in getattr(g, "geoms", []) if p.geom_type in ("Polygon", "MultiPolygon")]
    return shapely.unary_union(parts) if parts else shapely.Polygon()


def _washington():
    """Alaska M9.2 distant-source hazard areas from the WGS geodatabase, reprojected to WGS84."""
    if not WA_GDB.exists():
        return [], [], "geodatabase not extracted"
    try:
        import pyogrio
        from pyproj import Transformer
    except ImportError:
        return [], [], "optional packages pyogrio and pyproj are not installed"
    meta, _fids, wkb, cols = pyogrio.raw.read(str(WA_GDB), layer="TSU_HAZARD_AREAS")
    names = list(meta["fields"])
    tf = Transformer.from_crs(meta["crs"], "EPSG:4326", always_xy=True)
    retrieved = _mtime(WA_ZIP) if WA_ZIP.exists() else None
    feats, geoms = [], []
    for k, g in enumerate(shapely.from_wkb(wkb)):
        row = {n: cols[i][k] for i, n in enumerate(names)}
        if row.get("TSUNAMI_SCENARIO_NAME") != WA_SCENARIO:
            continue
        g = shapely.make_valid(g) if not g.is_valid else g
        g = g.simplify(WA_SIMPLIFY_FT, preserve_topology=True)
        g = shapely.transform(g, lambda x, y: tf.transform(x, y), interleaved=False)
        g = _polygons_only(shapely.make_valid(g))
        try:
            g = _polygons_only(shapely.set_precision(g, 1e-5))
        except shapely.errors.GEOSException:
            g = _polygons_only(shapely.make_valid(g.buffer(0)))
        if g.is_empty:
            continue
        geoms.append(g)
        feats.append({"type": "Feature", "geometry": json.loads(shapely.to_geojson(g)), "properties": {
            "publisher": "Washington Geological Survey, Washington State Department of Natural Resources",
            "zone": "Tsunami hazard area (modelled inundation)",
            "scenario": f"{WA_SCENARIO}: {str(row.get('TSUNAMI_SCENARIO_DESCRIPTION') or '').strip()}",
            "study_type": row.get("STUDY_TYPE"),
            "citation": row.get("CITATION"), "publication_url": row.get("HYPERLINK"),
            "source_url": WA_URL, "retrieved_at": retrieved,
            "generalized": "simplified by this module to about 30 m for display",
            "label": NOT_EXPECTED, "state": "WA"}})
    return feats, geoms, None


def build() -> dict:
    or_feats, or_geoms = _oregon()
    wa_feats, wa_geoms, wa_note = _washington()
    coverage = {
        "OR": "DOGAMI distant (AKMax) tsunami evacuation zone" if or_feats else "not loaded",
        "WA": (f"Washington Geological Survey hazard areas, scenario '{WA_SCENARIO}' (maximal distant source)"
               if wa_feats else f"not loaded: {wa_note}"),
        "CA": "not loaded", "AK": "not loaded", "BC": "not loaded"}
    fc = {"type": "FeatureCollection", "metadata": {"note": NOT_EXPECTED, "coverage": coverage},
          "features": or_feats + wa_feats}
    ZONES.write_text(json.dumps(fc), encoding="utf-8")

    unions = {}
    if or_geoms:
        unions["OR"] = (shapely.unary_union(or_geoms).buffer(TOUCH_TOLERANCE_DEG),
                        "the DOGAMI distant-tsunami evacuation zone (AKMax scenario; generalized polygons)")
    if wa_geoms:
        unions["WA"] = (shapely.unary_union(wa_geoms).buffer(TOUCH_TOLERANCE_DEG),
                        "the Washington Geological Survey Alaska M9.2 distant-source hazard area "
                        "(simplified polygons; the studies do not cover every shoreline)")
    areas = json.loads((paths.SITES / "tribal_site_areas.geojson").read_text(encoding="utf-8"))
    sites = json.loads(paths.SITES_GEOJSON.read_text(encoding="utf-8"))
    state_of = {f["properties"]["site_id"]: f["properties"].get("state") for f in sites["features"]}
    flags = {}
    for f in areas["features"]:
        sid = f["properties"]["site_id"]
        st = state_of.get(sid)
        if st not in unions:
            continue   # no official zone layer loaded for this state or province: the flag stays null
        union, label = unions[st]
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        hit = bool(g.intersects(union))
        if hit:
            flags[sid] = {"low_lying": True, "low_lying_note": "intersects " + label}
        elif st == "OR":
            flags[sid] = {"low_lying": False, "low_lying_note": "does not intersect " + label}
        else:
            # Washington's studies are regional and do not cover every shoreline, so
            # "no intersection" is not evidence that a site is clear. Leave it unknown.
            flags[sid] = {"low_lying": None,
                          "low_lying_note": "no intersection with " + label + "; not evidence of safety"}
    SITE_FLAGS.write_text(json.dumps(flags, indent=1), encoding="utf-8")
    return {"zones": {"OR": len(or_feats), "WA": len(wa_feats)}, "wa_note": wa_note,
            "sites_evaluated": len(flags), "sites_intersecting": sum(v["low_lying"] is True for v in flags.values()),
            "bytes": ZONES.stat().st_size}


def load_site_flags() -> dict:
    try:
        return json.loads(SITE_FLAGS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--download", action="store_true", help="refetch the Oregon zones")
    a = ap.parse_args()
    if a.download or not RAW_DOGAMI.exists():
        download()
    extract_washington()
    print(build())
