"""Official hazard-zone context layer (SPEC 3.3).

Only official published polygons are shown, each labeled with its publisher and
scenario. They are a context layer and are never presented as the expected
inundation for a live event. This module computes no inundation extents.

Loaded:
  Oregon: DOGAMI tsunami evacuation zones (Open-File Report O-13-19), the
      DISTANT zone (AKMax scenario). Polygons are generalized by the map service.
  Washington: Washington Geological Survey tsunami hazard areas (Digital Data
      Series 22), the "Alaska subduction zone M9.2" maximal distant-source
      scenario, from the public bulk download. Simplified here for display;
      washington_full() gives the same polygons at full resolution, as
      published, for marking buildings; write_wa_tiles() writes them as
      vector tiles at zoom 13 (WA_TILES) for the map, named in the
      payload's metadata.tiles.
Both are distant Alaska-source scenarios, the relevant kind for a distant
Alaska earthquake. The local Cascadia and Seattle Fault scenarios in the same
publications are not loaded.

Tier (CLAUDE.md rule 4): both layers are T0 by owner rulings of 2026-12-01
(TIER_BASIS). The Washington ruling covers the TSU_HAZARD_AREAS polygons only:
no other layer of the DS-22 download (rasters, routes, arrival points,
facilities, minimum depth, publications) is read here.

Run:  python -m tsunami.foundation.hazard [--download]
The Washington layer needs the optional packages pyogrio and pyproj
(`uv pip install -e ".[hazard]"`) and the geodatabase, extracted under
data/cache/hazard/wa_wgs/ or read inside the downloaded zip.
"""
from __future__ import annotations

import argparse
import html
import json
import re
from datetime import datetime, timezone

import shapely
from shapely.geometry import shape

from .. import paths

HAZARD = paths.CACHE / "hazard"
RAW_DOGAMI = HAZARD / "dogami_distant_raw.geojson"
WA_ZIP = HAZARD / "ger_portal_tsunami_hazard.zip"
WA_GDB = HAZARD / "wa_wgs" / "WGS_TSUNAMI_HAZARD.gdb"
WA_META = WA_GDB.parent / "metadata" / "SHARED_GER.TSU_HAZARD_AREAS.html"
WA_META_MEMBER = "metadata/SHARED_GER.TSU_HAZARD_AREAS.html"
WA_LAYER = "TSU_HAZARD_AREAS"   # the only DS-22 layer covered by the tier ruling
WA_URL = "https://fortress.wa.gov/dnr/geologydata/publications/data_download/ger_portal_tsunami_hazard.zip"
WA_SCENARIO = "Alaska subduction zone M9.2"
WA_PUBLISHER = "Washington Geological Survey, Washington State Department of Natural Resources"
WA_ZONE = "Tsunami hazard area (modelled inundation)"
WA_ZONE_NOT_MODELLED = ("Area not modelled for tsunami inundation; the publisher anticipates inundation and "
                        "wave effects")
TIER_BASIS = {"WA": "owner ruling 2026-12-01: WA DNR hazard-zone polygons are public (T0)",
              "OR": "owner ruling 2026-12-01: DOGAMI tsunami evacuation zones are public (T0)"}
NOT_REPORTED_CITATIONS = ("TBD", "N/A")
ZONES = HAZARD / "hazard_zones.geojson"
SITE_FLAGS = HAZARD / "site_hazard_flags.json"
# Full-resolution Washington polygons as vector tiles for the map (PMTiles version 3; the .gz ending is part
# of the name only, as for the building archive: static hosts then serve byte ranges that browsers accept).
WA_TILES = HAZARD / "wa_hazard_zones.pmtiles.gz"
WA_TILE_LAYER = "wa_hazard_zones"
WA_TILE_ZOOM = 13                # one zoom level: a tile unit is about 1 m, finer than the 3 m and 10 m model grids
WA_TILE_EXTENT = 4096
WA_TILE_BUFFER = 64
WA_TILE_NAME = "Washington tsunami hazard areas (DS-22)"
WA_TILE_FIELDS = ("publisher", "zone", "scenario", "citation", "dataset_citation", "published", "edition",
                  "publication_url", "source_url", "retrieved_at", "state", "tier")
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
            "label": NOT_EXPECTED, "state": "OR", "tier": "T0", "tier_basis": TIER_BASIS["OR"]}})
    return feats, geoms


def _polygons_only(g):
    """Drop the stray lines and points that repairing a geometry can leave behind."""
    if g.geom_type in ("Polygon", "MultiPolygon"):
        return g
    parts = [p for p in getattr(g, "geoms", []) if p.geom_type in ("Polygon", "MultiPolygon")]
    return shapely.unary_union(parts) if parts else shapely.Polygon()


def _metadata_lines(text: str) -> list[str]:
    """The visible text of an ArcGIS metadata HTML page, one stripped line per text node."""
    text = re.sub(r"(?is)<(script|style)\b.*?</\1>", "\n", text)
    text = html.unescape(re.sub(r"<[^>]+>", "\n", text))
    return [ln for ln in (" ".join(part.split()) for part in text.splitlines()) if ln]


def _after(lines: list[str], label: str):
    """The text node that follows the first node equal to label, or None."""
    for k, ln in enumerate(lines[:-1]):
        if ln == label:
            return lines[k + 1]
    return None


def ds22_record(meta_path=None, zip_path=None) -> dict:
    """Dataset citation, publication date and edition of DS-22 TSU_HAZARD_AREAS, read from its metadata.

    Reads the extracted metadata page (UTF-16 HTML), or the same member inside the downloaded zip.
    A value not found is None (shown as not reported); nothing is guessed.
    """
    meta_path = WA_META if meta_path is None else meta_path
    zip_path = WA_ZIP if zip_path is None else zip_path
    out = {"credits": None, "published": None, "edition": None}
    raw = None
    if meta_path.exists():
        raw = meta_path.read_bytes()
    elif zip_path.exists():
        import zipfile
        try:
            with zipfile.ZipFile(zip_path) as z:
                raw = z.read(WA_META_MEMBER)
        except (KeyError, zipfile.BadZipFile):
            raw = None
    if not raw:
        return out
    text = raw.decode("utf-16") if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else raw.decode("utf-8", "replace")
    lines = _metadata_lines(text)
    credits = _after(lines, "Credits")
    if credits:
        credits = re.split(r"\s*https?://", credits, maxsplit=1)[0].strip()
        out["credits"] = credits or None
    published = _after(lines, "Publication date")
    m = re.match(r"(\d{4}-\d{2}-\d{2})", published or "")
    out["published"] = m.group(1) if m else None
    out["edition"] = _after(lines, "Edition") or None
    return out


def _reported(value):
    """A source value, or None where the source says it is not yet given ("TBD", "N/A") or leaves it empty."""
    if value is None:
        return None
    s = str(value).strip()
    return None if not s or s.upper() in NOT_REPORTED_CITATIONS else s


def wa_feature_props(row: dict, record: dict, retrieved_at=None) -> dict:
    """Properties of one DS-22 TSU_HAZARD_AREAS feature, in the source's own words. Pure function."""
    citation = str(row.get("CITATION") or "").strip()
    not_modelled = citation.lower().startswith("areas not modeled")
    return {
        "publisher": WA_PUBLISHER,
        "zone": WA_ZONE_NOT_MODELLED if not_modelled else WA_ZONE,
        "scenario": f"{row.get('TSUNAMI_SCENARIO_NAME') or WA_SCENARIO}: "
                    f"{str(row.get('TSUNAMI_SCENARIO_DESCRIPTION') or '').strip()}",
        "study_type": row.get("STUDY_TYPE"),
        "citation": _reported(row.get("CITATION")),
        "publication_url": _reported(row.get("HYPERLINK")),
        "dataset_citation": record.get("credits"),
        "published": record.get("published"),
        "edition": record.get("edition"),
        "source_url": WA_URL, "retrieved_at": retrieved_at,
        "label": NOT_EXPECTED, "state": "WA", "tier": "T0", "tier_basis": TIER_BASIS["WA"]}


def _wa_source() -> str | None:
    """The geodatabase to read: the extracted copy, or the same one inside the downloaded zip."""
    if WA_GDB.exists():
        return str(WA_GDB)
    if WA_ZIP.exists():
        return "/vsizip/" + WA_ZIP.as_posix() + "/WGS_TSUNAMI_HAZARD.gdb"
    return None


def _wa_rows(scenario: str):
    """(crs, [(row, geometry in the source CRS)]) of one scenario of TSU_HAZARD_AREAS, as published."""
    import pyogrio
    src = _wa_source()
    if src is None:
        raise FileNotFoundError(f"Washington hazard areas not found: neither {WA_GDB} nor {WA_ZIP} exists")
    meta, _fids, wkb, cols = pyogrio.raw.read(src, layer=WA_LAYER)
    names = list(meta["fields"])
    out = []
    for k, g in enumerate(shapely.from_wkb(wkb)):
        row = {n: cols[i][k] for i, n in enumerate(names)}
        if row.get("TSUNAMI_SCENARIO_NAME") == scenario and g is not None:
            out.append((row, g))
    return meta["crs"], out


def _wa_retrieved():
    return _mtime(WA_ZIP) if WA_ZIP.exists() else None


def washington_full(scenario: str = WA_SCENARIO) -> list[dict]:
    """The scenario's TSU_HAZARD_AREAS polygons at full resolution, as published (not simplified).

    Each item: {"geom_2927": the polygon in the source CRS (EPSG:2927, US feet; repaired when invalid),
    "geom_4326": the same reprojected to WGS84 (polygons only), "props": wa_feature_props}.
    Raises FileNotFoundError when neither the extracted geodatabase nor the zip exists.
    """
    from pyproj import Transformer
    crs, rows = _wa_rows(scenario)
    tf = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    record, retrieved = ds22_record(), _wa_retrieved()
    items = []
    for row, g in rows:
        g = _polygons_only(shapely.make_valid(g)) if not g.is_valid else g
        if g.is_empty:
            continue
        g4 = _polygons_only(shapely.make_valid(
            shapely.transform(g, lambda x, y: tf.transform(x, y), interleaved=False)))
        items.append({"geom_2927": g, "geom_4326": g4, "props": wa_feature_props(row, record, retrieved)})
    return items


def _sha256(path) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def pmtiles_writable() -> bool:
    """True when pyogrio is installed and its GDAL can write PMTiles."""
    try:
        import pyogrio
    except ImportError:
        return False
    return "PMTiles" in pyogrio.list_drivers(write=True)


def _tile_description(items: list[dict]) -> str:
    p = items[0]["props"]
    citation = str(p.get("dataset_citation") or "Dataset citation not reported").strip()
    if not citation.endswith("."):
        citation += "."
    scenarios = "; ".join(sorted({str(it["props"].get("scenario")) for it in items})).rstrip(" .")
    return (f"{citation} Hazard areas, scenario {scenarios}. Tier T0. Reprojected to WGS84 and quantized to "
            f"vector tiles at zoom {WA_TILE_ZOOM} (about 1 m) by the ATNI-SHIELD tsunami module; not otherwise "
            "altered.")


def write_wa_tiles(items: list[dict], path=None) -> dict:
    """The washington_full() polygons as vector tiles at zoom 13, written by GDAL's PMTiles driver (pyogrio).

    Each feature keeps the source's own fields (WA_TILE_FIELDS); a value the source does not give is left
    out of the tile, never filled. Default path WA_TILES (read at call time). Returns the metadata.tiles.WA
    entry of hazard_zones.geojson.
    """
    import numpy as np
    import pyogrio.raw
    if not items:
        raise ValueError("no Washington hazard-area polygons to tile")
    path = WA_TILES if path is None else path
    if any((it["props"].get("tier") != "T0") for it in items):
        raise ValueError("a Washington hazard-area feature is not stamped T0")
    data, masks = [], []
    for name in WA_TILE_FIELDS:
        values = [it["props"].get(name) for it in items]
        mask = np.array([v is None or str(v).strip() == "" for v in values], bool)
        data.append(np.array(["" if m else str(v) for v, m in zip(values, mask)], dtype=object))
        masks.append(mask)
    geoms = np.array([it["geom_4326"] for it in items], dtype=object)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.stem + ".build.pmtiles")
    for p in (tmp, path.with_name(tmp.name + ".tmp.mbtiles")):
        p.unlink(missing_ok=True)
    pyogrio.raw.write(
        str(tmp), geometry=shapely.to_wkb(geoms), field_data=data, fields=list(WA_TILE_FIELDS), field_mask=masks,
        geometry_type="MultiPolygon", promote_to_multi=True, crs="EPSG:4326",
        driver="PMTiles", layer=WA_TILE_LAYER, encoding="UTF-8",
        MINZOOM=WA_TILE_ZOOM, MAXZOOM=WA_TILE_ZOOM, EXTENT=WA_TILE_EXTENT, BUFFER=WA_TILE_BUFFER,
        # Limits far above what any tile here holds: the writer drops features when a tile exceeds them.
        MAX_SIZE=8_000_000, MAX_FEATURES=400_000,
        NAME=WA_TILE_NAME, TYPE="overlay", DESCRIPTION=_tile_description(items))
    tmp.replace(path)
    p0 = items[0]["props"]
    x0, y0, x1, y1 = shapely.total_bounds(geoms)
    return {"url": f"hazard/{path.name}", "format": "pmtiles", "source_layer": WA_TILE_LAYER,
            "minzoom": WA_TILE_ZOOM, "maxzoom": WA_TILE_ZOOM, "extent": WA_TILE_EXTENT,
            "bounds": [round(float(x0), 6), round(float(y0), 6), round(float(x1), 6), round(float(y1), 6)],
            "bytes": path.stat().st_size, "sha256": _sha256(path), "tier": "T0",
            "credit": p0.get("dataset_citation"), "source_url": p0.get("source_url"),
            "retrieved_at": p0.get("retrieved_at")}


def _wa_tiles():
    """(metadata.tiles.WA entry, None), or (None, why) when the full-resolution polygons or the driver are absent."""
    if not pmtiles_writable():
        return None, "pyogrio with GDAL's PMTiles driver is not available"
    try:
        items = washington_full()
    except (FileNotFoundError, ImportError) as exc:
        return None, str(exc)
    return write_wa_tiles(items), None


def _washington():
    """Alaska M9.2 distant-source hazard areas from the WGS geodatabase, simplified and reprojected to WGS84."""
    if _wa_source() is None:
        return [], [], "geodatabase not found"
    try:
        import pyogrio  # noqa: F401
        from pyproj import Transformer
    except ImportError:
        return [], [], "optional packages pyogrio and pyproj are not installed"
    crs, rows = _wa_rows(WA_SCENARIO)
    tf = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    record, retrieved = ds22_record(), _wa_retrieved()
    feats, geoms = [], []
    for row, g in rows:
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
        props = wa_feature_props(row, record, retrieved)
        props["generalized"] = "simplified by this module to about 30 m for display"
        feats.append({"type": "Feature", "geometry": json.loads(shapely.to_geojson(g)), "properties": props})
    return feats, geoms, None


def build() -> dict:
    or_feats, or_geoms = _oregon()
    wa_feats, wa_geoms, wa_note = _washington()
    coverage = {
        "OR": "DOGAMI distant (AKMax) tsunami evacuation zone" if or_feats else "not loaded",
        "WA": (f"Washington Geological Survey hazard areas, scenario '{WA_SCENARIO}' (maximal distant source)"
               if wa_feats else f"not loaded: {wa_note}"),
        "CA": "not loaded", "AK": "not loaded", "BC": "not loaded"}
    tier = {st: "T0" for st, feats in (("OR", or_feats), ("WA", wa_feats)) if feats}
    # Washington at full resolution as vector tiles, beside the simplified GeoJSON (the page draws the
    # tiles from zoom 13). Without them there is no "tiles" key and the page draws the GeoJSON at every zoom.
    wa_tiles, wa_tiles_note = _wa_tiles() if wa_feats else (None, "Washington not loaded")
    if wa_tiles is None:
        WA_TILES.unlink(missing_ok=True)    # an older archive is not left beside a payload that does not name it
    fc = {"type": "FeatureCollection",
          "metadata": {"note": NOT_EXPECTED, "coverage": coverage, "tier": tier,
                       "tier_basis": {st: TIER_BASIS[st] for st in tier}},
          "features": or_feats + wa_feats}
    if wa_tiles is not None:
        fc["metadata"]["tiles"] = {"WA": wa_tiles}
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
            "wa_tiles": ({k: wa_tiles[k] for k in ("url", "bytes", "sha256")} if wa_tiles
                         else f"not written: {wa_tiles_note}"),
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
