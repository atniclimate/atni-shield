"""Build display-only Terrarium tiles from NOAA ETOPO 2022 global 60s surface NetCDF.

Usage: python terrain.py path/to/ETOPO_2022_v1_60s_N90W180_surface.nc
Requires netCDF4, NumPy and Pillow only when regenerating the reference tiles.
"""
import sys
from pathlib import Path

import numpy as np
from netCDF4 import Dataset
from PIL import Image

def surface(dataset):
    height = dataset.variables["z"]
    if height.dimensions != ("lat", "lon") or height.shape != (10800, 21600) or height.units != "meters":
        raise ValueError("Expected a global 60 arc-second ETOPO surface (lat, lon) in meters")
    for name, count, origin, units in (("lat", 10800, -90, "degrees_north"), ("lon", 21600, -180, "degrees_east")):
        axis = dataset.variables[name]
        expected = origin + (np.arange(count) + 0.5) / 60
        if axis.dimensions != (name,) or axis.units != units or not np.allclose(axis[:], expected, rtol=0, atol=1e-5):
            raise ValueError(f"Expected ascending cell-centered {name} coordinates in {units}")
    return height


if __name__ == "__main__":
    out = Path(__file__).resolve().parents[1] / "assets" / "terrain"
    tile = 256
    with Dataset(sys.argv[1]) as dataset:
        height = surface(dataset)
        rows, cols = height.shape
        for z in range(4):
            size = tile * 2**z
            lng_index = ((np.arange(size) + 0.5) * cols / size).astype(int)
            lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * (np.arange(size) + 0.5) / size))))
            lat_index = ((lat + 90) * rows / 180).astype(int)
            for y in range(2**z):
                indices = lat_index[y * tile:(y + 1) * tile]
                values = np.empty((tile, size), dtype=height.dtype)
                # Align reads to the published ETOPO chunks (about 14 MiB each).
                for row in np.unique(indices // 1350) * 1350:
                    dest_rows = np.flatnonzero((indices >= row) & (indices < row + 1350))
                    for col in range(0, cols, 2700):
                        dest_cols = np.flatnonzero((lng_index >= col) & (lng_index < col + 2700))
                        block = np.asarray(height[row:row + 1350, col:col + 2700])
                        values[np.ix_(dest_rows, dest_cols)] = block[np.ix_(indices[dest_rows] - row, lng_index[dest_cols] - col)]
                        del block
                # Use the coastline layer for land at/below sea level. Suppress bathymetry.
                encoded = np.maximum(values, 0).round().astype('uint16') + 32768
                rgb = np.stack((encoded >> 8, encoded % 256, np.zeros_like(encoded)), axis=2).astype('uint8')
                for x in range(2**z):
                    dest = out / str(z) / str(x)
                    dest.mkdir(parents=True, exist_ok=True)
                    Image.fromarray(rgb[:, x * tile:(x + 1) * tile]).save(dest / f"{y}.png", optimize=True)
