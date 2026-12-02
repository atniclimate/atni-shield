"""Step 1 data foundation: fetch public inputs, build grids and the site layer, write the manifest.

Run:  python -m tsunami.foundation.build [--download] [--grids] [--sites]
With no flags it does everything that is missing.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

from .. import paths
from . import grids, sites

USER_AGENT = "ATNI-SHIELD-tsunami-module/0.1 (research client)"
NE_BASE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
NE_FILES = {"ne_50m_land.geojson": NE_BASE + "ne_50m_land.geojson",
            "ne_10m_land.geojson": NE_BASE + "ne_10m_land.geojson"}


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _mtime_utc(path: Path) -> str:
    return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def download(force: bool = False) -> None:
    import httpx
    jobs = [(paths.BATHY / n, u) for n, u in grids.RAW_FILES.items()]
    jobs += [(paths.BASEMAP / n, u) for n, u in NE_FILES.items()]
    with httpx.Client(headers={"User-Agent": USER_AGENT}, timeout=900, follow_redirects=True) as c:
        for dest, url in jobs:
            if dest.exists() and not force:
                print(f"have  {dest.name}")
                continue
            print(f"fetch {dest.name}")
            tmp = dest.with_suffix(dest.suffix + ".part")
            with c.stream("GET", url) as r:
                r.raise_for_status()
                with open(tmp, "wb") as f:
                    for chunk in r.iter_bytes(1 << 20):
                        f.write(chunk)
            tmp.replace(dest)


ETOPO_DISPLAY_PREFIXES = ("data/cache/bathy/ETOPO_2022_v1_60s_", "data/cache/bathy/etopo15s/")


def _etopo_files_on_disk() -> list[Path]:
    """The ETOPO 2022 files the depth tiles are sampled from that are on disk: the 60 arc-second file and
    the 15 arc-second tiles."""
    found = sorted(paths.BATHY.glob("ETOPO_2022_v1_60s_*")) + sorted((paths.BATHY / "etopo15s").glob("*.nc"))
    return [p for p in found if p.is_file()]


def _etopo_display_rows() -> list[dict]:
    """The rows of the ETOPO 2022 files the depth tiles are sampled from (the 60 arc-second file and the
    15 arc-second tiles), carried over from the manifest on disk.

    They are fetched by hand, not by download(), so write_manifest cannot rebuild them: the manifest holds
    the only record of their source_url, retrieved_at, product and citation. A row is kept as it is; a file
    that is on disk with a different sha256 than its row stops the run (the row would no longer be true).

    Losing the manifest is an error, never an empty list: a missing manifest, or a file on disk with no row,
    stops the run with the reason. With no manifest and no ETOPO file on disk (a fresh machine) there is
    nothing to carry and the list is empty."""
    files = _etopo_files_on_disk()
    if not paths.MANIFEST.exists():
        if files:
            raise RuntimeError(f"{paths.MANIFEST} is missing, and it holds the only record of where the "
                               f"{len(files)} ETOPO files on disk came from (source_url, retrieved_at, citation); "
                               "restore it before building the manifest")
        return []
    old = json.loads(paths.MANIFEST.read_text(encoding="utf-8")).get("entries") or []
    rows = [e for e in old if str(e.get("path", "")).startswith(ETOPO_DISPLAY_PREFIXES)]
    have = {e["path"] for e in rows}
    unrowed = [p.relative_to(paths.ROOT).as_posix() for p in files if p.relative_to(paths.ROOT).as_posix() not in have]
    if unrowed:
        raise RuntimeError(f"{len(unrowed)} ETOPO files on disk have no manifest row (first: {unrowed[0]}); "
                           "add their source_url, retrieved_at and citation before building the manifest")
    for e in rows:
        f = paths.ROOT / e["path"]
        if f.is_file() and _sha256(f) != e["sha256"]:
            raise RuntimeError(f"{e['path']} differs from its manifest row (sha256); refusing to carry a false row")
    return rows


def _depth_tile_rows(source_rows: dict) -> list[dict]:
    """One row per depth tile set, written from the set's receipt and the source rows (count, bytes, sha256
    over the set, ramp, sources). A set that is short or has no receipt gets no row, with a warning."""
    import sys
    from . import basemap
    try:
        return basemap.manifest_rows(paths.BASEMAP / "tiles", source_rows)
    except RuntimeError as exc:
        print("WARNING: the manifest is written WITHOUT its depth tile-set rows because a receipt or source row "
              f"is bad: {exc}. Rerun stage 2 (python -m tsunami.foundation.basemap --stage 2) or call "
              "basemap.update_manifest() to restore the rows.", file=sys.stderr)
        return []


def write_manifest() -> dict:
    entries = []

    def add(path: Path, url, license_, role, derived_from=None, note=None, tier_basis=None):
        if not path.exists():
            return
        e = {"path": path.relative_to(paths.ROOT).as_posix() if path.is_relative_to(paths.ROOT) else str(path),
             "role": role, "source_url": url,
             "retrieved_at": None if derived_from else _mtime_utc(path),
             "built_at": _mtime_utc(path) if derived_from else None,
             "sha256": _sha256(path), "bytes": path.stat().st_size,
             "license": license_, "tier": "T0"}
        if tier_basis:
            e["tier_basis"] = tier_basis
        if derived_from:
            e["derived_from"] = derived_from
        if note:
            e["note"] = note
        entries.append(e)

    from . import hazard
    ds22 = hazard.ds22_record()
    ds22_edition = ds22.get("edition") or "edition not reported"
    ds22_licence = (f"Washington Geological Survey DS-22 {ds22_edition}: free to use with citation "
                    "(WGS use guideline, read 2026-12-01)")
    ds22_input = "ger_portal_tsunami_hazard.zip (TSU_HAZARD_AREAS)"

    for n, u in grids.RAW_FILES.items():
        add(paths.BATHY / n, u, grids.ETOPO_LICENSE, "raw bathymetry subset",
            note="retrieved_at is the file modification time recorded when the download finished")
    for n, u in NE_FILES.items():
        add(paths.BASEMAP / n, u, "Natural Earth, public domain", "offline basemap land polygons")
    add(paths.GRID_A, None, grids.ETOPO_LICENSE, "Grid A basin 2 arc-minute, 0-360 longitude",
        derived_from=["etopo15s_stride8_160E_180.nc", "etopo15s_stride8_180_115W.nc"])
    add(paths.GRID_B, None, grids.ETOPO_LICENSE, "Grid B Pacific Northwest 15 arc-second",
        derived_from=["etopo15s_pnw_134W_121W_to_55p5N.nc"])
    for p in (paths.SITES_GEOJSON, paths.SITES / "tribal_site_areas.geojson", paths.SITES_CANDIDATES):
        add(p, None, sites.SOURCE["license"] + "; " + sites.SOURCE_BC["license"],
            "Tribal location layer (T0: Census AIANNH; BC First Nations from the Cascadia Nation registry)",
            derived_from=[str(paths.RAW_AIANNH), str(paths.RAW_COUNTIES), str(paths.RAW_CASCADIA)],
            note=sites.SOURCE_BC["attribution"] + ". BC tier: " + sites.SOURCE_BC["tier_basis"])
    hz = paths.CACHE / "hazard"
    add(hz / "dogami_distant_raw.geojson",
        "https://services8.arcgis.com/8PAo5HGmvRMlF2eU/arcgis/rest/services/DOGAMI_Tsunami_Evacuation_Zones_2013/FeatureServer/0",
        "Oregon DOGAMI Open-File Report O-13-19, public", "official hazard zones, Oregon distant (AKMax) evacuation zone",
        note="generalized by the service to about 40 m; context layer only", tier_basis=hazard.TIER_BASIS["OR"])
    add(hz / "hazard_zones.geojson", None, "Oregon DOGAMI Open-File Report O-13-19, public; " + ds22_licence,
        "official hazard-zone context layer", derived_from=["dogami_distant_raw.geojson", ds22_input],
        tier_basis=f"OR {hazard.TIER_BASIS['OR']}; WA {hazard.TIER_BASIS['WA']}")
    add(hz / hazard.WA_TILES.name, None, ds22_licence,
        "official hazard zones, Washington at full resolution as vector tiles for the map (PMTiles version 3, "
        "zoom 13; the .gz ending is part of the name only)", derived_from=[ds22_input],
        tier_basis=hazard.TIER_BASIS["WA"] + "; TSU_HAZARD_AREAS polygons only")
    etopo_rows = _etopo_display_rows()
    entries.extend(etopo_rows)
    entries.extend(_depth_tile_rows({e["path"]: e for e in etopo_rows}))
    from . import buildings as bld
    bidx = bld.load_index()      # "ok" only when every file the index names is present
    if bidx.get("status") == "ok":
        src = bidx["source"]
        lic = (f"Open Database License 1.0 (database; {src['name']}, release {src['release']}). "
               f"Attribution: {src['attribution']}; credits in README.txt")
        names = bld.file_names(bidx)
        assert names is not None    # load_index answers "ok" only when file_names names all four files
        archive, readme, licence, copy = names
        add(paths.BUILDINGS / copy, None, lic,
            "building outlines near Tribal locations (context layer; the whole database as one table)",
            derived_from=[src["source_url"], "sites/tribal_sites.geojson", "sites/tribal_site_areas.geojson",
                          "hazard/hazard_zones.geojson", "hazard/" + ds22_input,
                          "bathy/grid_a_basin_2min.nc", "bathy/grid_b_pnw_15s.nc"],
            note=f"source retrieved_at {src['retrieved_at_earliest']} to {src['retrieved_at']}; heights as "
                 "reported by the source, none estimated; no inundation computed")
        add(paths.BUILDINGS / archive, None, lic,
            "building outlines, vector tiles for the map (PMTiles version 3; the .gz ending is part of the name only)",
            derived_from=[copy])
        add(paths.BUILDINGS / "buildings.json", None, lic, "building layer index (the /api/buildings payload)",
            derived_from=[copy])
        add(paths.BUILDINGS / readme, None, lic, "readme of the building database (sources, credits, changes)",
            derived_from=["buildings.json"])
        add(paths.BUILDINGS / licence, None, "Open Database License 1.0",
            "licence text of the building database", derived_from=["src/tsunami/foundation/licenses/ODbL-1.0.txt"],
            note=f"the ODbL 1.0 text ({bidx['package']['license']['uri']}), sha256 checked by the build")
        raw_dir = paths.BUILDINGS / src["key"] / str(src["release"])
        cells = list(raw_dir.glob("cell_*.parquet")) if raw_dir.exists() else []
        if cells:
            entries.append({"path": raw_dir.relative_to(paths.ROOT).as_posix() + "/",
                            "role": "raw building cells as fetched (one file per 0.1 degree cell)",
                            "source_url": src["source_url"], "retrieved_at": src["retrieved_at"],
                            "built_at": None, "files": len(cells), "bytes": sum(p.stat().st_size for p in cells),
                            "license": lic, "tier": "T0",
                            "note": "each file carries its own source_url and retrieved_at in its metadata"})
    upstream = []
    for p, url in ((paths.RAW_AIANNH, sites.SOURCE["url"]),
                   (paths.RAW_COUNTIES, "https://www2.census.gov/geo/tiger/GENZ2024/shp/cb_2024_us_county_500k.zip")):
        if p.exists():
            upstream.append({"path": str(p), "read_only": True, "source_url": url,
                             "sha256": _sha256(p), "bytes": p.stat().st_size,
                             "license": "US Government work, public domain", "tier": "T0",
                             "note": "read in place from the operator's raw-data library; not copied"})
    reg = paths.RAW_CASCADIA / "MANIFEST.tsv"
    if reg.exists():
        upstream.append({"path": str(paths.RAW_CASCADIA), "read_only": True,
                         "source_url": "https://open.canada.ca/ (ISC First Nation Locations; NRCan Aboriginal Lands of Canada)",
                         "manifest_tsv_sha256": _sha256(reg),
                         "source_commit": "pnw-tribal-dashboard 94dd21be42a12046431abdd073be62a89622a5b3",
                         "license": sites.SOURCE_BC["license"], "tier": "T0",
                         "tier_basis": sites.SOURCE_BC["tier_basis"],
                         "note": "registry index and boundary files read in place; contacts not read; not copied"})
    wa = paths.CACHE / "hazard" / "ger_portal_tsunami_hazard.zip"
    if wa.exists():
        entries.append({"path": wa.relative_to(paths.ROOT).as_posix(),
                        "role": ("official hazard zones, Washington (DS-22; only TSU_HAZARD_AREAS is read, "
                                 "the rest of the download is not used)"),
                        "source_url": "https://fortress.wa.gov/dnr/geologydata/publications/data_download/ger_portal_tsunami_hazard.zip",
                        "retrieved_at": _mtime_utc(wa), "built_at": None, "sha256": _sha256(wa),
                        "bytes": wa.stat().st_size,
                        # Rule 4: the owner ruling covers the hazard-zone polygons only, so the
                        # download as a whole is not stamped T0. It is never bundled or drawn.
                        "license": ds22_licence, "tier": "mixed",
                        "tier_detail": ("TSU_HAZARD_AREAS polygons T0 (" + hazard.TIER_BASIS["WA"] + "); "
                                        "all other DS-22 layers (TSU_RASTERS, routes, arrival time, facilities, "
                                        "min depth, publications) not ruled; the zip is never bundled or drawn"),
                        "note": ds22.get("credits") or "dataset citation not reported"})
    manifest = {"manifest_version": 1,
                "written_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "note": "data/cache is git-ignored; this manifest records what it should contain",
                "entries": entries, "upstream_read_only": upstream}
    paths.MANIFEST.write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    return manifest


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--download", action="store_true", help="fetch missing public inputs")
    ap.add_argument("--grids", action="store_true", help="rebuild Grid A and Grid B")
    ap.add_argument("--sites", action="store_true", help="rebuild the Tribal site layer")
    args = ap.parse_args(argv)
    everything = not (args.download or args.grids or args.sites)
    paths.ensure_dirs()
    if args.download or everything:
        download()
    if args.grids or everything or not paths.GRID_A.exists():
        print("grid A ->", grids.build_grid_a())
        print("grid B ->", grids.build_grid_b())
    if args.sites or everything or not paths.SITES_GEOJSON.exists():
        meta = sites.build_sites()
        print(f"sites  -> {meta['feature_count']} coastal features "
              f"(of {meta['features_in_region_before_coastal_filter']} in the region)")
    from . import basemap, hazard
    bm_json = paths.BASEMAP / "basemap.json"
    if not bm_json.exists() or not (json.loads(bm_json.read_text(encoding="utf-8")).get("depth")):
        # The depth tiles are baked from the ETOPO 2022 files (data/cache/bathy), which this build does not
        # fetch: run the bake on its own (python -m tsunami.foundation.basemap).
        print("basemap -> no depth tile sets yet; run: python -m tsunami.foundation.basemap")
    try:
        if not hazard.RAW_DOGAMI.exists():
            hazard.download()
        hazard.extract_washington()
        print("hazard zones ->", hazard.build())
    except Exception as exc:   # context layer only: the module works without it
        print(f"hazard zones skipped: {exc}")
    m = write_manifest()
    print(f"manifest -> {paths.MANIFEST} ({len(m['entries'])} entries)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
