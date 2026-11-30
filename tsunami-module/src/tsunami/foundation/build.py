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


def write_manifest() -> dict:
    entries = []

    def add(path: Path, url, license_, role, derived_from=None, note=None):
        if not path.exists():
            return
        e = {"path": path.relative_to(paths.ROOT).as_posix() if path.is_relative_to(paths.ROOT) else str(path),
             "role": role, "source_url": url,
             "retrieved_at": None if derived_from else _mtime_utc(path),
             "built_at": _mtime_utc(path) if derived_from else None,
             "sha256": _sha256(path), "bytes": path.stat().st_size,
             "license": license_, "tier": "T0"}
        if derived_from:
            e["derived_from"] = derived_from
        if note:
            e["note"] = note
        entries.append(e)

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
        note="generalized by the service to about 40 m; context layer only")
    add(hz / "hazard_zones.geojson", None, "Oregon DOGAMI Open-File Report O-13-19, public",
        "official hazard-zone context layer", derived_from=["dogami_distant_raw.geojson"])
    for n in ("bathy_a_west.png", "bathy_a_east.png", "bathy_b_pnw.png"):
        add(paths.BASEMAP / n, None, grids.ETOPO_LICENSE, "offline basemap shaded depth image",
            derived_from=["grid_a_basin_2min.nc" if "_a_" in n else "grid_b_pnw_15s.nc"])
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
                        "role": "official hazard zones, Washington (not yet processed)",
                        "source_url": "https://fortress.wa.gov/dnr/geologydata/publications/data_download/ger_portal_tsunami_hazard.zip",
                        "retrieved_at": _mtime_utc(wa), "built_at": None, "sha256": _sha256(wa),
                        "bytes": wa.stat().st_size,
                        "license": "Washington Geological Survey, Digital Data Series 22, version 2.2 (public)",
                        "tier": "T0"})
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
    if args.grids or everything or not (paths.BASEMAP / "basemap.json").exists():
        print("basemap ->", len(basemap.build()["bathymetry"]), "shaded depth images")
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
