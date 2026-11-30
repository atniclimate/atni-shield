"""Offline basemap images: the local bathymetry grids as shaded depth rasters (SPEC 2).

Each image is warped to Web Mercator row spacing so a map library can pin it by
its four corners, and none crosses the antimeridian (the basin is split at 180).
Land is transparent; the land polygons are drawn over it.

Run:  python -m tsunami.foundation.basemap
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
from matplotlib import colormaps
from matplotlib.image import imsave

from .. import paths
from .grids import Grid, load_grid

ATTRIBUTION = "NOAA NCEI ETOPO 2022; Natural Earth"


def _merc(lat):
    return np.log(np.tan(np.pi / 4 + np.radians(lat) / 2))


def _render(grid: Grid, j0: int, j1: int, step: int, out: Path, lon_shift: float = 0.0) -> dict:
    lat, lon = grid.lat, grid.lon[j0:j1:step]
    depth = grid.depth[:, j0:j1:step]
    north, south = lat[-1] + grid.dlat / 2, lat[0] - grid.dlat / 2
    y_top, y_bot = _merc(north), _merc(south)
    n_rows = int(round((y_top - y_bot) / math.radians(grid.dlat * step)))
    ys = y_top - (np.arange(n_rows) + 0.5) * (y_top - y_bot) / n_rows
    lats = np.degrees(2 * np.arctan(np.exp(ys)) - np.pi / 2)
    rows = np.clip(np.rint((lats - lat[0]) / grid.dlat).astype(int), 0, lat.size - 1)
    d = depth[rows, :]
    shade = np.clip(np.sqrt(np.where(np.isfinite(d), d, 0.0) / 6500.0), 0.0, 1.0)
    rgba = colormaps["Blues"](0.18 + 0.72 * shade)
    rgba[..., 3] = np.where(np.isfinite(d), 1.0, 0.0)
    imsave(out, rgba)
    half = grid.dlon * step / 2
    west, east = float(lon[0] - half + lon_shift), float(lon[-1] + half + lon_shift)
    return {"url": f"basemap/{out.name}",
            "coordinates": [[west, float(north)], [east, float(north)], [east, float(south)], [west, float(south)]],
            "label": "ETOPO 2022 shaded depth"}


def build(out_dir: Path = paths.BASEMAP) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    ga, gb = load_grid("A"), load_grid("B")
    split = int(np.searchsorted(ga.lon, 180.0))
    images = [
        _render(ga, 0, split, 1, out_dir / "bathy_a_west.png"),
        _render(ga, split, ga.lon.size, 1, out_dir / "bathy_a_east.png", lon_shift=-360.0),
        _render(gb, 0, gb.lon.size, 2, out_dir / "bathy_b_pnw.png"),
    ]
    meta = {"land": "land", "bathymetry": images, "attribution": ATTRIBUTION}
    (out_dir / "basemap.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
    return meta


if __name__ == "__main__":
    for im in build()["bathymetry"]:
        print(im["url"], im["coordinates"])
