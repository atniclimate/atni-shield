"""Offline basemap: the shaded sea-floor depth tile pyramid (SPEC 2, G1 contract).

Display only. Nothing here is model input: Grid A, Grid B and the physics never read these tiles, and
this module never writes or changes a grid.

Two tile sets, one shade function, one tile writer, plain files in standard XYZ addressing
(512 px tiles, y counted from the north, WebP lossy quality 90, method 6):

    depth        tiles/depth/{z}/{x}/{y}.webp         zoom 0 to 5, the whole world, 1365 tiles
                 source: ETOPO 2022 60 arc-second global file
    depth-coast  tiles/depth-coast/{z}/{x}/{y}.webp   zoom 6 and 7, one tile-aligned rectangle, 1425 tiles
                 source: ETOPO 2022 15 arc-second tiles where one is on disk, the 60 arc-second file elsewhere,
                 decided per pixel

Tiles are opaque. A land cell, or a cell at or above 0 m, takes the land cell colour of the ramp (the
shallowest tone); the land polygons are drawn over it. A pixel is land when under half of its footprint is
sea. Sampling is the area average where a source cell is smaller than the pixel and bilinear where it is
larger; depth is averaged over sea cells only.

The bake has two stages so a colour change is a re-encode, not a re-sample:

    stage 1  sample depth per tile into data/cache/bathy/tilecache/  (raw data; never bundled)
    stage 2  colour and encode from that cache into data/cache/basemap/tiles/ (the bundled files)

Run (module root; stage 1 about 15 minutes, stage 2 about 5 minutes per ramp on 8 workers):

    python -m tsunami.foundation.basemap                        both stages, the built-in ramp
    python -m tsunami.foundation.basemap --stage 2 --ramps scratch/session-1202/depth/ramps_to_bake.json
    python -m tsunami.foundation.basemap --stage 2 --ramp-file one_ramp.json --out some/folder
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import sys
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from .. import paths

ATTRIBUTION = "NOAA NCEI ETOPO 2022; Natural Earth"
DEPTH_LABEL = "ETOPO 2022 shaded depth"
DEPTH_NOTE = "The shading is for display only; the wave model does not use these colours."
DEPTH_NOTE_NORTH = "On the globe, shading north of 85 N is stretched from the nearest data."
HOME = [[140, 15], [260, 75]]       # the box the land used to be clipped to, 0 to 360 longitude
VIEW = [[120, -20], [290, 72]]      # the box the centre of the view may move in
TILE = 512
WEBP_QUALITY = 90
WEBP_METHOD = 6

ETOPO60 = paths.BATHY / "ETOPO_2022_v1_60s_N90W180_surface.nc"
ETOPO15 = paths.BATHY / "etopo15s"
TILECACHE = paths.BATHY / "tilecache"
TILES_DIR = paths.BASEMAP / "tiles"
CACHE_VERSION = 2                   # layout of the stage 1 record and the stage 2 receipt
PRODUCT_CITE = ("NOAA National Centers for Environmental Information. 2022: ETOPO 2022 15 Arc-Second Global "
                "Relief Model. https://doi.org/10.25921/fd45-gt74")

# ------------------------------------------------------------------------------------------ tile sets

# The depth-coast rectangle is aligned to zoom 6 tiles: x 0 to 18, y 16 to 30 there (x 0 to 37, y 32 to 61 at
# zoom 7). Its edges in degrees are computed from these rows (set_bounds), never typed.
COAST_Z6 = (0, 16, 18, 30)          # x0, y0, x1, y1, inclusive, at zoom 6

SETS: dict[str, dict[str, Any]] = {
    "depth": {"minzoom": 0, "maxzoom": 5, "rect_z": 0, "rect": (0, 0, 0, 0), "source": "60s"},
    "depth-coast": {"minzoom": 6, "maxzoom": 7, "rect_z": 6, "rect": COAST_Z6, "source": "mosaic"},
}
SET_ORDER = ("depth", "depth-coast")


def set_rows(set_id: str, z: int) -> tuple[int, int, int, int]:
    """Inclusive tile rectangle (x0, y0, x1, y1) of a set at zoom z."""
    s = SETS[set_id]
    if not s["minzoom"] <= z <= s["maxzoom"]:
        raise ValueError(f"zoom {z} is outside set {set_id}")
    if set_id == "depth":
        n = 2 ** z
        return 0, 0, n - 1, n - 1
    x0, y0, x1, y1 = s["rect"]
    f = 2 ** (z - s["rect_z"])
    return x0 * f, y0 * f, (x1 + 1) * f - 1, (y1 + 1) * f - 1


def set_tiles(set_id: str) -> list[tuple[int, int, int]]:
    out = []
    s = SETS[set_id]
    for z in range(s["minzoom"], s["maxzoom"] + 1):
        x0, y0, x1, y1 = set_rows(set_id, z)
        out += [(z, x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
    return out


def set_count(set_id: str) -> int:
    s = SETS[set_id]
    total = 0
    for z in range(s["minzoom"], s["maxzoom"] + 1):
        x0, y0, x1, y1 = set_rows(set_id, z)
        total += (x1 - x0 + 1) * (y1 - y0 + 1)
    return total


def tile_edges(z: int, x: int, y: int, size: int = TILE):
    """Pixel edges of a tile: longitude ascending, latitude descending from the tile top."""
    n = 2 ** z
    lon = -180.0 + (x + np.arange(size + 1) / size) * 360.0 / n
    ym = math.pi * (1.0 - 2.0 * (y + np.arange(size + 1) / size) / n)
    lat = np.degrees(np.arctan(np.sinh(ym)))
    return lon, lat


def tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """(west, south, east, north) of a tile in degrees."""
    n = 2 ** z
    west = -180.0 + x * 360.0 / n
    east = -180.0 + (x + 1) * 360.0 / n
    north = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n))))
    south = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + 1) / n))))
    return west, south, east, north


def tile_for(lon: float, lat: float, z: int) -> tuple[int, int, int]:
    n = 2 ** z
    x = int(math.floor((lon + 180.0) / 360.0 * n))
    y = int(math.floor((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n))
    return z, min(max(x, 0), n - 1), min(max(y, 0), n - 1)


def set_bounds(set_id: str) -> list[float]:
    """[west, south, east, north] of a set, from its tile rows at its lowest zoom."""
    z = SETS[set_id]["minzoom"]
    x0, y0, x1, y1 = set_rows(set_id, z)
    west, _, _, north = tile_bounds(z, x0, y0)
    _, south, east, _ = tile_bounds(z, x1, y1)
    return [west, south, east, north]


def tile_path(root: Path, set_id: str, z: int, x: int, y: int, ext: str) -> Path:
    return Path(root) / set_id / str(z) / str(x) / f"{y}.{ext}"


# ------------------------------------------------------------------------------------------ ramp, shade

_SQRT = re.compile(r"^t\s*=\s*sqrt\(\s*min\(\s*depth\s*,\s*([0-9.]+)\s*\)\s*/\s*([0-9.]+)\s*\)\s*$")
_LOG = re.compile(r"^t\s*=\s*ln\(\s*1\s*\+\s*min\(\s*depth\s*,\s*([0-9.]+)\s*\)\s*/\s*([0-9.]+)\s*\)\s*/\s*"
                  r"ln\(\s*1\s*\+\s*([0-9.]+)\s*/\s*([0-9.]+)\s*\)\s*$")
LEVELS = 256


def _hex(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


@dataclass(frozen=True)
class Ramp:
    """A depth ramp: a transfer (depth in metres, positive down, to 0..1) and colour stops.

    The stops join linearly in sRGB (the sRGB values are interpolated, as scratch/session-1202/depth/
    render_ramps.py does through tile_sample.Ramp.lut), tabulated at 256 levels."""
    id: str
    kind: str                       # "sqrt" or "log"
    top: float                      # depth at which the transfer reaches 1 (metres)
    scale: float                    # log form only: the knee, in metres
    stops: tuple                    # ((t, (r, g, b)), ...)
    land: tuple                     # (r, g, b) of a land cell

    @staticmethod
    def from_dict(d: dict) -> "Ramp":
        text = str(d["transfer"]).strip()
        m = _SQRT.match(text)
        if m:
            top, den = float(m.group(1)), float(m.group(2))
            if top != den:
                raise ValueError(f"ramp {d.get('id')}: sqrt transfer caps at {top} but divides by {den}")
            kind, scale = "sqrt", 0.0
        else:
            m = _LOG.match(text)
            if not m:
                raise ValueError(f"ramp {d.get('id')}: unknown transfer form {text!r}")
            top, scale = float(m.group(1)), float(m.group(2))
            if (float(m.group(3)), float(m.group(4))) != (top, scale):
                raise ValueError(f"ramp {d.get('id')}: log transfer is not ln(1+d/s)/ln(1+top/s)")
            kind = "log"
        if d.get("max_depth_m") is not None and float(d["max_depth_m"]) != top:
            raise ValueError(f"ramp {d.get('id')}: max_depth_m {d['max_depth_m']} differs from the transfer cap {top}")
        stops = tuple((float(s["t"]), _hex(s["hex"])) for s in d["stops"])
        if stops[0][0] != 0.0 or stops[-1][0] != 1.0 or any(b[0] <= a[0] for a, b in zip(stops, stops[1:])):
            raise ValueError(f"ramp {d.get('id')}: stops must rise from t 0 to t 1")
        return Ramp(str(d["id"]), kind, top, scale, stops, _hex(d["land_cell_hex"]))

    def transfer(self, depth: np.ndarray) -> np.ndarray:
        d = np.minimum(np.clip(depth, 0.0, None), self.top)
        if self.kind == "sqrt":
            return np.sqrt(d / self.top)
        return np.log1p(d / self.scale) / math.log1p(self.top / self.scale)

    def lut(self) -> np.ndarray:
        pos = np.array([s[0] for s in self.stops], float)
        col = np.array([s[1] for s in self.stops], float)
        t = np.linspace(0.0, 1.0, LEVELS)
        out = np.stack([np.interp(t, pos, col[:, k]) for k in range(3)], axis=1)
        return np.rint(out).astype(np.uint8)


# The ramp a bake uses when no --ramps file is given (and the default argument of shade()). It does not label
# anything: the ramp id and swatch of tiles already on disk come from the receipt stage 2 wrote beside each set.
# It is provisional until the owner has seen page captures; scratch/session-1202/depth/ramps_to_bake.json lists
# the candidates, and a change is a stage 2 re-run (--ramps).
RAMP_DEFAULT = {
    "id": "E",
    "transfer": "t = sqrt(min(depth, 7000) / 7000)",
    "max_depth_m": 7000,
    "stops": [
        {"t": 0, "hex": "#26505E"}, {"t": 0.17, "hex": "#1F4D63"}, {"t": 0.38, "hex": "#18486B"},
        {"t": 0.535, "hex": "#18446F"}, {"t": 0.756, "hex": "#183B6B"}, {"t": 0.926, "hex": "#1A3464"},
        {"t": 1, "hex": "#1A3362"}],
    "land_cell_hex": "#26505E",
}
RAMP = Ramp.from_dict(RAMP_DEFAULT)


def shade_index(depth: np.ndarray, ramp: Ramp = RAMP) -> np.ndarray:
    """Depth (m, positive down) to a 0..255 level. Land, missing and non-positive depth are level 0."""
    d = np.where(np.isfinite(depth), depth, 0.0)
    t = np.clip(ramp.transfer(d), 0.0, 1.0)
    return np.rint(t * (LEVELS - 1)).astype(np.uint8)


def shade(depth: np.ndarray, ramp: Ramp = RAMP) -> np.ndarray:
    """THE shade function: depth in metres (positive down, NaN where land) to an opaque sRGB uint8 array.

    One function for every tile of both sets, whatever the source and whatever the zoom. A land cell,
    a missing cell and a cell at or above 0 m take the ramp's land cell colour."""
    depth = np.asarray(depth, dtype="float32")
    rgb = ramp.lut()[shade_index(depth, ramp)]
    land = ~(np.isfinite(depth) & (depth > 0.0))
    rgb[land] = np.array(ramp.land, np.uint8)
    return rgb


# ------------------------------------------------------------------------------------------ tile writer


def write_tile(path: Path, rgb: np.ndarray) -> int:
    """THE tile writer: an opaque RGB array to a lossy WebP file (quality 90, method 6). Returns the bytes."""
    if rgb.shape != (TILE, TILE, 3) or rgb.dtype != np.uint8:
        raise ValueError(f"a tile is {TILE} x {TILE} x 3 uint8, got {rgb.shape} {rgb.dtype}")
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    Image.fromarray(rgb, "RGB").save(tmp, "WEBP", quality=WEBP_QUALITY, method=WEBP_METHOD)
    size = tmp.stat().st_size
    os.replace(tmp, path)
    return size


# ------------------------------------------------------------------------------------------ sources


class GridSource:
    """A regular lat/lon cell grid held in memory (tests, and the base of the file sources).

    Cell centres ascend. read(i0, i1, j0, j1) returns (depth, have): depth positive down with NaN for land,
    have a bool array of cells that exist, or None when every cell does."""
    name = "grid"

    def __init__(self, lat0, dlat, nlat, lon0, dlon, nlon, depth=None, have=None):
        self.lat0, self.dlat, self.nlat = float(lat0), float(dlat), int(nlat)
        self.lon0, self.dlon, self.nlon = float(lon0), float(dlon), int(nlon)
        self._depth: Any = depth
        self._have: Any = have

    def read(self, i0, i1, j0, j1):
        h = None if self._have is None else self._have[i0:i1, j0:j1]
        return self._depth[i0:i1, j0:j1], h


class Etopo60(GridSource):
    name = "ETOPO 2022 60 arc-second ice surface"

    def __init__(self, path: Path = ETOPO60):
        import netCDF4
        self.ds = netCDF4.Dataset(path)
        self.ds.set_auto_mask(False)
        lat = np.asarray(self.ds["lat"][:], float)
        lon = np.asarray(self.ds["lon"][:], float)
        super().__init__(lat[0], lat[1] - lat[0], lat.size, lon[0], lon[1] - lon[0], lon.size)
        self.z = self.ds["z"]

    def read(self, i0, i1, j0, j1):
        z = np.asarray(self.z[i0:i1, j0:j1], dtype="float32")
        return np.where(z < 0.0, -z, np.nan).astype("float32"), None      # z metres up; sea is below zero


class Etopo15Mosaic(GridSource):
    """The 15 arc-second tiles on disk as one virtual grid (latitude 0 to 75, longitude -180 to -75).

    Every tile is 3600 x 3600 cells and named by its north edge and west edge (N45W135 is 30 to 45 N,
    135 to 120 W). A cell with no tile on disk does not exist (have False). Whole tiles are held in a
    small least-recently-used cache."""
    name = "ETOPO 2022 15 arc-second ice surface tiles"
    PER_DEG = 240
    CACHE = 6
    _NAME = re.compile(r"^ETOPO_2022_v1_15s_N(\d\d)W(\d\d\d)_surface\.nc$")

    @classmethod
    def list_files(cls, folder: Path) -> list[Path]:
        """The tile files the mosaic reads (named N<nn>W<nnn>, west longitudes only), sorted by name."""
        return [p for p in sorted(Path(folder).glob("ETOPO_2022_v1_15s_N*W*_surface.nc")) if cls._NAME.match(p.name)]

    def __init__(self, folder: Path = ETOPO15):
        self.folder = Path(folder)
        self.files: dict[tuple[int, int], Path] = {}
        for p in self.list_files(self.folder):
            m = self._NAME.match(p.name)
            assert m is not None        # list_files keeps only names that match _NAME
            north, west = int(m.group(1)), -int(m.group(2))
            self.files[(north - 15, west)] = p                      # key: (south edge, west edge)
        if not self.files:
            raise FileNotFoundError(f"no ETOPO 15 arc-second tiles under {self.folder}")
        s = self.PER_DEG
        south = min(k[0] for k in self.files)
        north = max(k[0] for k in self.files) + 15
        west = min(k[1] for k in self.files)
        east = max(k[1] for k in self.files) + 15
        super().__init__(south + 0.5 / s, 1.0 / s, (north - south) * s, west + 0.5 / s, 1.0 / s, (east - west) * s)
        self._south, self._west = south, west
        self._lru: OrderedDict = OrderedDict()

    def covers(self, west, south, east, north) -> bool:
        """True when any tile on disk overlaps the box (degrees)."""
        return any(k[1] < east and k[1] + 15 > west and k[0] < north and k[0] + 15 > south for k in self.files)

    def _tile(self, key):
        got = self._lru.get(key)
        if got is not None:
            self._lru.move_to_end(key)
            return got
        import netCDF4
        with netCDF4.Dataset(self.files[key]) as ds:
            ds.set_auto_mask(False)
            lat, lon = ds["lat"][:], ds["lon"][:]
            s = self.PER_DEG
            if (abs(float(lat[0]) - (key[0] + 0.5 / s)) > 1e-6 or abs(float(lon[0]) - (key[1] + 0.5 / s)) > 1e-6
                    or lat.size != 15 * s or lon.size != 15 * s):
                raise ValueError(f"{self.files[key].name} is not registered on the 15 arc-second grid it is named for")
            z = np.asarray(ds["z"][:], dtype="float32")
        d = np.where(z < 0.0, -z, np.nan).astype("float32")
        self._lru[key] = d
        while len(self._lru) > self.CACHE:
            self._lru.popitem(last=False)
        return d

    def read(self, i0, i1, j0, j1):
        s = self.PER_DEG
        depth = np.full((i1 - i0, j1 - j0), np.nan, "float32")
        have = np.zeros((i1 - i0, j1 - j0), bool)
        for (south, west), _ in self.files.items():
            r0, c0 = (south - self._south) * s, (west - self._west) * s
            a0, a1 = max(i0, r0), min(i1, r0 + 15 * s)
            b0, b1 = max(j0, c0), min(j1, c0 + 15 * s)
            if a0 >= a1 or b0 >= b1:
                continue
            tile = self._tile((south, west))
            depth[a0 - i0:a1 - i0, b0 - j0:b1 - j0] = tile[a0 - r0:a1 - r0, b0 - c0:b1 - c0]
            have[a0 - i0:a1 - i0, b0 - j0:b1 - j0] = True
        return depth, have


# ------------------------------------------------------------------------------------------ sampler


def _reduce(A: np.ndarray, e: np.ndarray) -> np.ndarray:
    """Reduce axis 1 of A (R, N) to len(e)-1 columns. e: pixel edges in cell-edge units (0..N).
    Footprint of one cell or more: exact area average (cumulative sum). Smaller: bilinear at the pixel centre."""
    R, N = A.shape
    c = np.concatenate([np.zeros((R, 1)), np.cumsum(A, axis=1, dtype="float64")], axis=1)

    def cum(pos):
        pos = np.clip(pos, 0.0, N)
        i = np.minimum(np.floor(pos).astype(int), N - 1)
        return c[:, i] + (pos - i) * A[:, i]

    lo, hi = e[:-1], e[1:]
    width = np.maximum(hi - lo, 1e-12)
    area = (cum(hi) - cum(lo)) / width
    p = np.clip((lo + hi) / 2.0 - 0.5, 0.0, N - 1.0)
    i0 = np.minimum(np.floor(p).astype(int), N - 2) if N > 1 else np.zeros_like(p, dtype=int)
    f = p - i0
    i1 = np.minimum(i0 + 1, N - 1)
    bil = A[:, i0] * (1 - f) + A[:, i1] * f
    return np.where((hi - lo) >= 1.0, area, bil)


def sample_tile(src: GridSource, z: int, x: int, y: int, size: int = TILE):
    """Sample one Web Mercator tile from a source.

    Returns (depth float32 (size, size), exist float64 (size, size)). Depth is positive down and NaN where
    land: the area average where the source is finer than the pixel, bilinear where it is coarser, averaged
    over sea cells only; a pixel is land when under half of the cells that exist in its footprint are sea.
    exist is the fraction of the pixel footprint that lies on cells that exist (1.0 for a complete source)."""
    lon_e, lat_e = tile_edges(z, x, y, size)
    u = (lon_e - src.lon0) / src.dlon + 0.5                          # cell-edge units, 0..nlon
    v = (lat_e - src.lat0) / src.dlat + 0.5                          # ascending latitude; tile edges descend
    j0 = int(max(math.floor(u.min()) - 1, 0))
    j1 = int(min(math.ceil(u.max()) + 1, src.nlon))
    i0 = int(max(math.floor(v.min()) - 1, 0))
    i1 = int(min(math.ceil(v.max()) + 1, src.nlat))
    if j1 <= j0 or i1 <= i0:
        return np.full((size, size), np.nan, "float32"), np.zeros((size, size))
    ue = u - j0
    ve = (v - i0)[::-1]                                              # ascending for the reduction
    parts_d, parts_m, parts_e = [], [], []
    for r in range(i0, i1, 512):                                     # row chunks keep zoom 0 within memory
        d, have = src.read(r, min(r + 512, i1), j0, j1)
        sea = np.isfinite(d)
        parts_d.append(_reduce(np.where(sea, d, 0.0).astype("float64"), ue))
        parts_m.append(_reduce(sea.astype("float64"), ue))
        parts_e.append(_reduce((np.ones_like(sea) if have is None else have).astype("float64"), ue))
    DM, M, E = (np.concatenate(p, axis=0) for p in (parts_d, parts_m, parts_e))
    dm = _reduce(DM.T, ve).T[::-1]                                   # back to top-down
    mm = _reduce(M.T, ve).T[::-1]
    ee = _reduce(E.T, ve).T[::-1]
    with np.errstate(invalid="ignore", divide="ignore"):
        seafrac = mm / np.maximum(ee, 1e-12)
        depth = np.where((ee > 0.0) & (seafrac >= 0.5) & (mm > 0.0), dm / np.maximum(mm, 1e-12), np.nan)
    return depth.astype("float32"), ee


def sample_mosaic(fine: GridSource, coarse: GridSource, z: int, x: int, y: int, size: int = TILE) -> np.ndarray:
    """Depth of a tile from a fine source where it covers the pixel and a coarse one elsewhere.

    Decided per pixel: a pixel takes the fine value when at least half of its footprint lies on fine cells
    that exist, else the coarse value, so a tile that straddles the edge of the fine cover is sharp on its
    covered side. Where the fine source covers the whole tile the coarse one is not read."""
    d_f, e_f = sample_tile(fine, z, x, y, size)
    use = e_f >= 0.5
    if bool(use.all()):
        return d_f
    d_c, _ = sample_tile(coarse, z, x, y, size)
    return np.where(use, d_f, d_c).astype("float32")


class Samplers:
    """The sources of one bake process, opened on first use."""

    def __init__(self, etopo60: Path = ETOPO60, etopo15: Path = ETOPO15):
        self._p60, self._p15 = etopo60, etopo15
        self._s60 = self._s15 = None

    @property
    def s60(self):
        if self._s60 is None:
            self._s60 = Etopo60(self._p60)
        return self._s60

    @property
    def s15(self):
        if self._s15 is None:
            self._s15 = Etopo15Mosaic(self._p15)
        return self._s15

    def depth(self, set_id: str, z: int, x: int, y: int) -> np.ndarray:
        if SETS[set_id]["source"] == "60s":
            return sample_tile(self.s60, z, x, y)[0]
        w, s, e, n = tile_bounds(z, x, y)
        if not self.s15.covers(w, s, e, n):
            return sample_tile(self.s60, z, x, y)[0]
        return sample_mosaic(self.s15, self.s60, z, x, y)


# ------------------------------------------------------------------------------------------ stage 1


def cache_path(cache: Path, set_id: str, z: int, x: int, y: int) -> Path:
    return tile_path(cache, set_id, z, x, y, "npz")


_W: Samplers | None = None


def _init_worker(p60, p15):
    global _W
    _W = Samplers(Path(p60), Path(p15))


def _stage1_task(task):
    set_id, z, x, y, cache = task
    out = cache_path(Path(cache), set_id, z, x, y)
    assert _W is not None       # _init_worker runs in every pool worker before any task
    depth = _W.depth(set_id, z, x, y)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".part.npz")
    np.savez_compressed(tmp, depth=depth)
    os.replace(tmp, out)
    return set_id, z, x, y


def _pool(workers: int, initializer=None, initargs=()):
    import multiprocessing as mp
    return mp.get_context("spawn").Pool(workers, initializer=initializer, initargs=initargs)


_FP_MEMO: dict = {}


def _sha256_memo(path: Path) -> str:
    """sha256 of a big source file, computed once per process for a given path, size and modification time."""
    st = Path(path).stat()
    key = (str(path), st.st_size, st.st_mtime_ns)
    if key not in _FP_MEMO:
        _FP_MEMO[key] = _sha256(Path(path))
    return _FP_MEMO[key]


def source_fingerprint(set_id: str, p60: Path = ETOPO60, d15: Path = ETOPO15) -> dict:
    """What the samples of a set are made from, read off the files on disk: the 60 arc-second file (name, bytes,
    sha256) and, for a set that mosaics, every 15 arc-second tile the mosaic reads (name and bytes, sorted)."""
    p60 = Path(p60)
    fp = {"60s": {"name": p60.name, "bytes": p60.stat().st_size, "sha256": _sha256_memo(p60)}}
    if SETS[set_id]["source"] == "mosaic":
        fp["15s"] = [{"name": p.name, "bytes": p.stat().st_size} for p in Etopo15Mosaic.list_files(d15)]
    return fp


def read_cache_record(cache: Path) -> dict:
    """The stage 1 record in the tile cache: {set id: {"fingerprint", "complete", "sampled_at"}}."""
    try:
        doc = json.loads((Path(cache) / "stage1.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    sets = doc.get("sets") if isinstance(doc, dict) and doc.get("version") == CACHE_VERSION else None
    return {k: v for k, v in (sets or {}).items() if isinstance(v, dict)}


def _write_cache_record(cache: Path, record: dict, extra: dict | None = None) -> None:
    doc = {"version": CACHE_VERSION, "written_at": _now(), "sets": record}
    doc.update(extra or {})
    Path(cache).mkdir(parents=True, exist_ok=True)
    (Path(cache) / "stage1.json").write_text(json.dumps(doc, indent=1), encoding="utf-8")


def _cached_tiles(cache: Path, set_id: str) -> int:
    folder = Path(cache) / set_id
    return sum(1 for _ in folder.rglob("*.npz")) if folder.is_dir() else 0


def stage1(sets=SET_ORDER, cache: Path = TILECACHE, workers: int = 8, force: bool = False, log=print,
           p60: Path = ETOPO60, d15: Path = ETOPO15) -> dict:
    """Sample depth for every tile of the named sets into the tile cache. Returns the receipt.

    The cache records what it was sampled from (source_fingerprint per set). A cache whose record is
    missing or differs from the sources on disk is refused, with the reason, unless force is set: the
    tiles in it would otherwise be kept without anyone knowing what they were made from."""
    t0 = time.time()
    cache = Path(cache)
    record = read_cache_record(cache)
    now_fp, resample = {}, set()
    for s in sets:
        now_fp[s] = source_fingerprint(s, p60, d15)
        have = _cached_tiles(cache, s)
        old = (record.get(s) or {}).get("fingerprint")
        if have and old != now_fp[s] and not force:
            why = ("it has no record of its sources" if old is None else "the sources on disk differ from the ones it "
                   "was sampled from")
            raise RuntimeError(f"the tile cache for {s} holds {have} tiles but {why}; rerun with --force to "
                               f"resample every tile of {s}")
        if force or old != now_fp[s]:
            resample.add(s)
        record[s] = {"fingerprint": now_fp[s], "complete": False, "sampled_at": None}
    # A set that is resampled starts from an empty cache folder: its old samples were made from other sources,
    # and left in place they would pass for current if this run were interrupted and rerun without --force.
    for s in sorted(resample):
        shutil.rmtree(cache / s, ignore_errors=True)
    _write_cache_record(cache, record)                    # before sampling, so an interrupted run resumes cleanly
    tasks = []
    for s in sets:
        for z, x, y in set_tiles(s):
            if s in resample or not cache_path(cache, s, z, x, y).exists():
                tasks.append((s, z, x, y, str(cache)))
    total = sum(set_count(s) for s in sets)
    log(f"stage 1: {len(tasks)} of {total} tiles to sample ({total - len(tasks)} already in {cache})")
    done = 0
    if workers <= 1:
        _init_worker(p60, d15)
        for t in tasks:
            _stage1_task(t)
            done += 1
            if done % 100 == 0:
                log(f"  {done}/{len(tasks)}")
    elif tasks:
        with _pool(workers, _init_worker, (str(p60), str(d15))) as pool:
            for _ in pool.imap_unordered(_stage1_task, tasks, chunksize=8):
                done += 1
                if done % 100 == 0:
                    log(f"  {done}/{len(tasks)}")
    missing = [(s, z, x, y) for s in sets for z, x, y in set_tiles(s) if not cache_path(cache, s, z, x, y).exists()]
    if missing:
        raise RuntimeError(f"stage 1 left {len(missing)} tiles unsampled, first {missing[0]}")
    for s in sets:
        record[s]["complete"], record[s]["sampled_at"] = True, _now()
    receipt = {"finished_at": _now(), "seconds": round(time.time() - t0, 1), "sampled": len(tasks), "workers": workers}
    _write_cache_record(cache, record, receipt)
    log(f"stage 1 done in {receipt['seconds']} s")
    return receipt


# ------------------------------------------------------------------------------------------ stage 2


def _stage2_task(task):
    set_id, z, x, y, cache, out, ramp_d = task
    ramp = Ramp.from_dict(ramp_d)
    with np.load(cache_path(Path(cache), set_id, z, x, y)) as f:
        depth = f["depth"]
    return write_tile(tile_path(Path(out), set_id, z, x, y, "webp"), shade(depth, ramp))


def receipt_path(tiles_root: Path, set_id: str) -> Path:
    """Where stage 2 records what a tile set was made from: beside the set, not inside it (a set folder holds
    only .webp tiles, which the export, the publish check and the bundle all count)."""
    return Path(tiles_root) / f"{set_id}.receipt.json"


def stage2(ramp_d: dict, out: Path, sets=SET_ORDER, cache: Path = TILECACHE, workers: int = 8, log=print) -> dict:
    """Colour and encode every tile of the named sets from the cache into out/, and write a receipt beside each
    set (the ramp, the sources the cache was sampled from, count, bytes, sha256). Returns the report."""
    Ramp.from_dict(ramp_d)                                           # fail on a bad ramp before any work
    t0 = time.time()
    out, cache = Path(out), Path(cache)
    record = read_cache_record(cache)
    report = {"stage": 2, "ramp": ramp_d["id"], "out": str(out), "sets": {}}
    for s in sets:
        gaps = [(z, x, y) for z, x, y in set_tiles(s) if not cache_path(cache, s, z, x, y).exists()]
        if gaps:
            raise RuntimeError(f"tile cache is short in {s}: {len(gaps)} tiles missing, first {gaps[0]}; run stage 1")
        rec = record.get(s) or {}
        if not rec.get("complete") or not rec.get("fingerprint"):
            raise RuntimeError(f"the tile cache for {s} has no complete stage 1 record; run stage 1 (with --force "
                               "if it was sampled before records were kept)")
        tasks = [(s, z, x, y, str(cache), str(out), ramp_d) for z, x, y in set_tiles(s)]
        t1 = time.time()
        if workers <= 1:
            sizes = [_stage2_task(t) for t in tasks]
        else:
            with _pool(workers) as pool:
                sizes = list(pool.imap(_stage2_task, tasks, chunksize=8))
        bpp = sum(sizes) / (len(sizes) * TILE * TILE)
        report["sets"][s] = {"count": len(sizes), "bytes": int(sum(sizes)), "bytes_per_pixel": round(bpp, 4),
                             "smallest": int(min(sizes)), "largest": int(max(sizes)),
                             "seconds": round(time.time() - t1, 1)}
        receipt = {"receipt_version": CACHE_VERSION, "set": s, "baked_at": _now(),
                   "ramp": {k: ramp_d[k] for k in ("id", "transfer", "max_depth_m", "stops", "land_cell_hex")},
                   "format": {"codec": "webp", "quality": WEBP_QUALITY, "method": WEBP_METHOD, "tile": TILE},
                   "sources": rec["fingerprint"], "sampled_at": rec.get("sampled_at"),
                   "tiles": len(sizes), "bytes": int(sum(sizes)), "sha256": set_sha256(s, out)}
        receipt_path(out, s).write_text(json.dumps(receipt, indent=1), encoding="utf-8")
        log(f"stage 2 ramp {ramp_d['id']} {s}: {len(sizes)} tiles, {sum(sizes):,} bytes, {bpp:.4f} bytes/pixel, "
            f"smallest {min(sizes):,}, largest {max(sizes):,}, {report['sets'][s]['seconds']} s")
    report["seconds"] = round(time.time() - t0, 1)
    report["total_bytes"] = sum(v["bytes"] for v in report["sets"].values())
    return report


# ------------------------------------------------------------------------------------------ basemap.json


def _files(folder: Path) -> list[Path]:
    return sorted(p for p in Path(folder).rglob("*.webp") if p.is_file())


def describe_set(set_id: str, tiles_root: Path = TILES_DIR) -> dict:
    """The basemap.json entry of a set, counted from the files on disk. Raises when any tile is absent."""
    s = SETS[set_id]
    folder = Path(tiles_root) / set_id
    expected = [tile_path(tiles_root, set_id, *t, "webp") for t in set_tiles(set_id)]
    missing = [p for p in expected if not p.is_file()]
    if missing:
        raise RuntimeError(f"set {set_id} is short of {len(missing)} tiles under {folder}, first {missing[0]}")
    extra = len(_files(folder)) - len(expected)
    if extra:
        raise RuntimeError(f"set {set_id} holds {extra} files outside its extent under {folder}")
    entry = {"id": set_id, "tiles": f"basemap/tiles/{set_id}/{{z}}/{{x}}/{{y}}.webp", "tileSize": TILE,
             "minzoom": s["minzoom"], "maxzoom": s["maxzoom"]}
    if set_id != "depth":
        entry["bounds"] = [round(v, 5) for v in set_bounds(set_id)]
    entry["count"] = len(expected)
    entry["bytes"] = int(sum(p.stat().st_size for p in expected))
    return entry


def swatch(ramp: Ramp) -> list[str]:
    """The shallowest (t = 0) and deepest (t = 1) colour of a ramp as sRGB hex, taken from its own stops, so
    the Key on the page cannot drift from the tiles when the ramp changes."""
    return ["#%02X%02X%02X" % ramp.stops[0][1], "#%02X%02X%02X" % ramp.stops[-1][1]]


def basemap_meta(tiles_root: Path = TILES_DIR, ramp: Ramp | None = None) -> dict:
    """The contents of basemap.json (G1 contract section 3). The swatch is the first and last stop of the ramp the
    tiles were baked with: the ramp given, else the one in the receipts beside the sets (they must agree)."""
    if ramp is None:
        ramps = {json.dumps(read_receipt(tiles_root, s)["ramp"], sort_keys=True) for s in SET_ORDER}
        if len(ramps) != 1:
            raise RuntimeError("the two tile sets were baked with different ramps; run stage 2")
        ramp = Ramp.from_dict(json.loads(ramps.pop()))
    return {"land": "land", "bathymetry": [],
            "depth": [describe_set(s, tiles_root) for s in SET_ORDER],
            "depth_label": DEPTH_LABEL, "depth_note": DEPTH_NOTE, "depth_note_north": DEPTH_NOTE_NORTH,
            "depth_swatch": swatch(ramp), "home": HOME, "view": VIEW, "attribution": ATTRIBUTION}


def write_basemap_json(tiles_root: Path = TILES_DIR, out: Path | None = None, ramp: Ramp | None = None) -> dict:
    meta = basemap_meta(tiles_root, ramp)
    (out or paths.BASEMAP / "basemap.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
    return meta


# ------------------------------------------------------------------------------------------ manifest rows


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def set_sha256(set_id: str, tiles_root: Path = TILES_DIR) -> str:
    """sha256 over the sorted lines "<path under the set>\\t<file sha256>\\n", the whole set in one number."""
    folder = Path(tiles_root) / set_id
    h = hashlib.sha256()
    for p in sorted(folder.rglob("*.webp"), key=lambda q: q.relative_to(folder).as_posix()):
        h.update(f"{p.relative_to(folder).as_posix()}\t{_sha256(p)}\n".encode("ascii"))
    return h.hexdigest()


def read_receipt(tiles_root: Path, set_id: str) -> dict:
    """The stage 2 receipt of a tile set on disk. Raises RuntimeError when it is absent or when the tiles on disk
    are not the ones it describes (count, bytes, sha256 over the set), so nothing labels tiles it did not bake."""
    p = receipt_path(tiles_root, set_id)
    try:
        rc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"tile set {set_id} has no readable receipt at {p} ({exc}); run stage 2") from None
    d = describe_set(set_id, tiles_root)
    if rc.get("tiles") != d["count"] or rc.get("bytes") != d["bytes"] or rc.get("sha256") != set_sha256(set_id, tiles_root):
        raise RuntimeError(f"the tiles of {set_id} on disk are not the ones their receipt describes ({p}); run stage 2")
    return rc


def manifest_rows(tiles_root: Path = TILES_DIR, source_rows: dict | None = None) -> list[dict]:
    """One MANIFEST.json row per tile set, written from the set's receipt and the manifest rows of its sources:
    ramp id, source list, tile count, bytes, a sha256 over the set, and the citation (with its accessed date)
    as the source rows give it. Nothing is typed here. source_rows maps a manifest path to its row; a source
    the receipt names must be there, with the same sha256 (60s file) or bytes (15s tiles)."""
    from . import grids
    source_rows = source_rows or {}
    rows = []
    for s in SET_ORDER:
        rc = read_receipt(tiles_root, s)
        d = describe_set(s, tiles_root)
        src = rc["sources"]
        derived, cites = [], set()
        p60 = "data/cache/bathy/" + src["60s"]["name"]
        row60 = source_rows.get(p60)
        if row60 is None or row60.get("sha256") != src["60s"]["sha256"]:
            raise RuntimeError(f"tile set {s} was sampled from {p60}, which has no manifest row with that sha256")
        derived.append(p60)
        cites.add(row60.get("citation") or PRODUCT_CITE)
        for t in src.get("15s") or []:
            pt = "data/cache/bathy/etopo15s/" + t["name"]
            rowt = source_rows.get(pt)
            if rowt is None or rowt.get("bytes") != t["bytes"]:
                raise RuntimeError(f"tile set {s} was sampled from {pt}, which has no manifest row with those bytes")
            derived.append(pt)
            cites.add(rowt.get("citation") or PRODUCT_CITE)
        folder = Path(tiles_root) / s
        built = datetime.fromtimestamp(max(p.stat().st_mtime for p in _files(folder)), tz=timezone.utc)
        rel = folder.relative_to(paths.ROOT).as_posix() if folder.is_relative_to(paths.ROOT) else str(folder)
        rows.append({
            "path": rel + "/",
            "role": (f"offline basemap shaded depth tiles, set {s}, zoom {d['minzoom']} to {d['maxzoom']}, WebP "
                     f"quality {WEBP_QUALITY}, {TILE} px, ramp {rc['ramp']['id']} (display only; never model input)"),
            "source_url": None, "retrieved_at": None,
            "built_at": built.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "files": d["count"], "bytes": d["bytes"], "sha256": set_sha256(s, tiles_root),
            "sha256_of": "sorted lines of <path under the set> TAB <file sha256>",
            "license": grids.ETOPO_LICENSE, "tier": "T0",
            "ramp": rc["ramp"]["id"], "derived_from": derived, "citation": " | ".join(sorted(cites)),
            "note": "tile files are derived, not fetched; the sources carry their own source_url and retrieved_at; "
                    "the receipt beside the set (" + receipt_path(tiles_root, s).name + ") records the ramp and sources"})
    return rows


def update_manifest(tiles_root: Path = TILES_DIR) -> int:
    """Replace the tile-set rows (and drop the rows of the three retired images) in data/cache/MANIFEST.json.

    Every other row, including the ETOPO source rows, stays as it is. Returns the entry count."""
    man = json.loads(paths.MANIFEST.read_text(encoding="utf-8"))
    retired = {f"data/cache/basemap/{n}" for n in ("bathy_a_west.png", "bathy_a_east.png", "bathy_b_pnw.png")}
    keep = [e for e in man["entries"] if e["path"] not in retired and not e["path"].startswith("data/cache/basemap/tiles/")]
    man["entries"] = keep + manifest_rows(tiles_root, {e["path"]: e for e in keep})
    man["written_at"] = _now()
    paths.MANIFEST.write_text(json.dumps(man, indent=1), encoding="utf-8")
    return len(man["entries"])


# ------------------------------------------------------------------------------------------ command line


def load_ramps(path: Path) -> list[dict]:
    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    ramps = doc["ramps"]
    ids = [r["id"] for r in ramps]
    if len(set(ids)) != len(ids):
        raise ValueError(f"duplicate ramp ids in {path}: {ids}")
    for r in ramps:
        Ramp.from_dict(r)                                            # parse every one before any work
    if sum(1 for r in ramps if r.get("default")) != 1:
        raise ValueError(f"{path} must mark exactly one ramp as the default")
    return ramps


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--stage", choices=("1", "2", "all"), default="all", help="which stage to run (default all)")
    ap.add_argument("--set", dest="sets", action="append", choices=SET_ORDER, help="a set to build (default both)")
    ap.add_argument("--ramps", type=Path, help="a ramps file (id, transfer, stops, default): encode every ramp in it; "
                    "the default goes to --out, each other to tiles-<id> beside the file")
    ap.add_argument("--ramp-file", type=Path, help="a ramps file with one ramp to encode (with --out); "
                    "use --ramp to pick one id from a file with several")
    ap.add_argument("--ramp", help="encode only this id from the ramps file")
    ap.add_argument("--out", type=Path, default=TILES_DIR, help="tile folder for the default ramp (default data/cache/basemap/tiles)")
    ap.add_argument("--cache", type=Path, default=TILECACHE, help="stage 1 cache (default data/cache/bathy/tilecache)")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--force", action="store_true", help="resample tiles that are already in the cache")
    a = ap.parse_args(argv)
    sets = tuple(a.sets) if a.sets else SET_ORDER
    paths.ensure_dirs()
    if a.stage in ("1", "all"):
        stage1(sets, a.cache, a.workers, a.force)
    if a.stage in ("2", "all"):
        src = a.ramps or a.ramp_file
        if src:
            ramps = load_ramps(src)
            if a.ramp:
                ramps = [r for r in ramps if r["id"] == a.ramp]
                if not ramps:
                    raise SystemExit(f"no ramp {a.ramp} in {src}")
        else:
            ramps = [dict(RAMP_DEFAULT, default=True)]
        reports = []
        for r in ramps:
            is_default = bool(r.get("default")) or bool(a.ramp_file) or bool(a.ramp)
            out = a.out if is_default else Path(src).parent / f"tiles-{r['id']}"
            rep = stage2(r, out, sets, a.cache, a.workers)
            reports.append(rep)
            (a.cache / f"stage2_{r['id']}.json").write_text(json.dumps(rep, indent=1), encoding="utf-8")
            if set(sets) != set(SET_ORDER):
                continue                                              # a partial bake writes no description
            ramp = Ramp.from_dict(r)
            if Path(out).resolve() == TILES_DIR.resolve():
                meta = write_basemap_json(TILES_DIR, None, ramp)
                n = update_manifest(TILES_DIR)
                print(f"basemap.json written ({sum(e['count'] for e in meta['depth'])} tiles, "
                      f"{sum(e['bytes'] for e in meta['depth']):,} bytes, swatch {meta['depth_swatch']}); "
                      f"manifest {n} entries")
            else:
                # A trial folder gets basemap-<id>.json beside it: a capture worker swaps a trial set into
                # an export by copying the folder and this file.
                side = Path(out).parent / f"basemap-{r['id']}.json"
                meta = write_basemap_json(Path(out), side, ramp)
                print(f"{side} written (swatch {meta['depth_swatch']})")
        print(json.dumps({"ramps": [r["ramp"] for r in reports],
                          "total_bytes": {r["ramp"]: r["total_bytes"] for r in reports}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
