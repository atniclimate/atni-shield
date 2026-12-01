"""Filesystem locations used by the module. Everything stays under the module root."""
from __future__ import annotations

import os
from pathlib import Path

# src/tsunami/paths.py -> module root is three levels up.
ROOT = Path(os.environ.get("TSUNAMI_MODULE_ROOT", Path(__file__).resolve().parents[2]))

CACHE = ROOT / "data" / "cache"
BATHY = CACHE / "bathy"
BASEMAP = CACHE / "basemap"
SITES = CACHE / "sites"
LIVE = CACHE / "live"
BUILDINGS = CACHE / "buildings"
MANIFEST = CACHE / "MANIFEST.json"
OUT = ROOT / "out"
FIXTURES = ROOT / "fixtures"
WEB = ROOT / "web"

GRID_A = BATHY / "grid_a_basin_2min.nc"
GRID_B = BATHY / "grid_b_pnw_15s.nc"
SITES_GEOJSON = SITES / "tribal_sites.geojson"
SITES_CANDIDATES = SITES / "tribal_site_shore_points.json"

# Read-only upstream inputs (public Census files already held by the operator).
# Environment variables allow the files to move without a code change.
RAW_AIANNH = Path(os.environ.get(
    "TSUNAMI_AIANNH_ZIP", r"H:\raw-data\census-tiger\TIGER2024-AIANNH\tl_2024_us_aiannh.zip"))
RAW_COUNTIES = Path(os.environ.get(
    "TSUNAMI_COUNTY_ZIP", r"H:\raw-data\census-cartographic\GENZ2024\cb_2024_us_county_500k.zip"))


# Shared governed Tribal data pool. Only the Cascadia Nation registry (T0) is read from it.
TRIBAL_DATA = Path(os.environ.get("ATNI_TRIBAL_DATA", r"I:\Tribal-data"))
RAW_CASCADIA = Path(os.environ.get("TSUNAMI_CASCADIA_REGISTRY", TRIBAL_DATA / "cascadia-registry"))


def ensure_dirs() -> None:
    for p in (BATHY, BASEMAP, SITES, LIVE, OUT):
        p.mkdir(parents=True, exist_ok=True)
