"""Bathymetry grids (SPEC 3.1).

Grid A, basin: 160E to 115W, 30N to 66N at 2 arc-minutes, on a continuous
0 to 360 longitude axis so the antimeridian is an ordinary column.
Grid B, Pacific Northwest nest: 134W to 121W, 41.5N to 55.5N at 15 arc-seconds. The
SPEC box (130W to 121W, 41.5N to 51.5N) was widened so the British Columbia coast,
Haida Gwaii and the mainland fjords are resolved for the BC First Nations layer.

Source for both: NOAA NCEI ETOPO 2022 15 arc-second, served by NOAA CoastWatch
ERDDAP. Grid A is the 15 arc-second grid decimated by 8 (point sample), because
the ERDDAP server carries only the 15 arc-second product; see docs/RECON.md.

Stored as compressed NetCDF, depth in metres positive down, land masked (NaN).
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import netCDF4
import numpy as np
from scipy import ndimage

from .. import paths

ERDDAP = "https://coastwatch.pfeg.noaa.gov/erddap/griddap/ETOPO_2022_v1_15s.nc"
ETOPO_LICENSE = ("NOAA NCEI ETOPO 2022 (DOI 10.25921/fd45-gt74). Free to use and "
                 "redistribute; not for legal use; no warranty.")

RAW_FILES = {
    "etopo15s_stride8_160E_180.nc": ERDDAP + "?z[(30):8:(66)][(160):8:(180)]",
    "etopo15s_stride8_180_115W.nc": ERDDAP + "?z[(30):8:(66)][(-180):8:(-115)]",
    "etopo15s_pnw_134W_121W_to_55p5N.nc": ERDDAP + "?z[(41.5):1:(55.5)][(-134):1:(-121)]",
}


@dataclass
class Grid:
    name: str
    lat: np.ndarray      # (nlat,) ascending cell centres, degrees north
    lon: np.ndarray      # (nlon,) ascending cell centres; Grid A uses 0..360
    depth: np.ndarray    # (nlat, nlon) float32 metres positive down, NaN = land
    ocean: np.ndarray    # (nlat, nlon) bool, wet cells connected to the open ocean
    lon_360: bool

    @property
    def dlat(self) -> float:
        return float(self.lat[1] - self.lat[0])

    @property
    def dlon(self) -> float:
        return float(self.lon[1] - self.lon[0])

    def norm_lon(self, lon):
        """Map a longitude (or array) onto this grid's longitude axis."""
        lon = np.asarray(lon, dtype=float)
        return np.mod(lon, 360.0) if self.lon_360 else ((lon + 180.0) % 360.0) - 180.0

    def contains(self, lat: float, lon: float, margin_deg: float = 0.0) -> bool:
        lo = float(self.norm_lon(lon))
        return (self.lat[0] + margin_deg <= lat <= self.lat[-1] - margin_deg
                and self.lon[0] + margin_deg <= lo <= self.lon[-1] - margin_deg)

    def bbox(self):
        return (float(self.lon[0]), float(self.lat[0]), float(self.lon[-1]), float(self.lat[-1]))


def _read_raw(path: Path):
    with netCDF4.Dataset(path) as ds:
        lat = np.asarray(ds["latitude"][:], dtype=float)
        lon = np.asarray(ds["longitude"][:], dtype=float)
        z = np.ma.filled(ds["z"][:].astype("float32"), np.nan)
    if lat[0] > lat[-1]:
        lat, z = lat[::-1], z[::-1, :]
    return lat, lon, z


def _ocean_mask(depth: np.ndarray) -> np.ndarray:
    """Largest 8-connected body of wet cells: the open ocean and waters joined to it."""
    wet = np.isfinite(depth)
    lab, n = ndimage.label(wet, structure=np.ones((3, 3), dtype=int))
    if n == 0:
        return wet
    counts = np.bincount(lab.ravel())
    counts[0] = 0
    return lab == int(np.argmax(counts))


def _write(path: Path, name: str, lat, lon, depth, ocean, lon_360: bool, source: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with netCDF4.Dataset(path, "w", format="NETCDF4") as ds:
        ds.title = f"tsunami-module {name}"
        ds.source = source
        ds.license = ETOPO_LICENSE
        ds.lon_axis = "0_360" if lon_360 else "-180_180"
        ds.conventions_note = "depth positive down in metres; land is the fill value"
        ds.createDimension("lat", lat.size)
        ds.createDimension("lon", lon.size)
        vlat = ds.createVariable("lat", "f8", ("lat",)); vlat[:] = lat; vlat.units = "degrees_north"
        vlon = ds.createVariable("lon", "f8", ("lon",)); vlon[:] = lon; vlon.units = "degrees_east"
        vd = ds.createVariable("depth", "f4", ("lat", "lon"), zlib=True, complevel=4,
                               least_significant_digit=1, fill_value=np.float32(-9999.0))
        vd.units = "m"; vd.positive = "down"
        vd[:] = np.where(np.isfinite(depth), depth, -9999.0).astype("float32")
        vo = ds.createVariable("ocean", "i1", ("lat", "lon"), zlib=True, complevel=4)
        vo.long_name = "1 where the wet cell is connected to the open ocean"
        vo[:] = ocean.astype("i1")


def build_grid_a(raw_dir: Path = paths.BATHY, out: Path = paths.GRID_A) -> Path:
    lat_w, lon_w, z_w = _read_raw(raw_dir / "etopo15s_stride8_160E_180.nc")
    lat_e, lon_e, z_e = _read_raw(raw_dir / "etopo15s_stride8_180_115W.nc")
    if not np.allclose(lat_w, lat_e):
        raise ValueError("Grid A halves do not share a latitude axis")
    lon = np.concatenate([lon_w, lon_e + 360.0])
    z = np.concatenate([z_w, z_e], axis=1)
    keep = np.concatenate([[True], np.diff(lon) > 1e-9])   # drop a duplicated seam column
    lon, z = lon[keep], z[:, keep]
    steps = np.diff(lon)
    if not np.allclose(steps, steps[0], rtol=0, atol=1e-6):
        raise ValueError(f"Grid A longitude axis is not uniform across the seam: {steps.min()}..{steps.max()}")
    depth = np.where(z < 0, -z, np.nan).astype("float32")
    _write(out, "grid A basin 2 arc-minute", lat_w, lon, depth, _ocean_mask(depth), True,
           "ETOPO 2022 15 arc-second decimated by 8; " + ERDDAP)
    return out


def build_grid_b(raw_dir: Path = paths.BATHY, out: Path = paths.GRID_B) -> Path:
    lat, lon, z = _read_raw(raw_dir / "etopo15s_pnw_134W_121W_to_55p5N.nc")
    depth = np.where(z < 0, -z, np.nan).astype("float32")
    _write(out, "grid B Pacific Northwest 15 arc-second", lat, lon, depth, _ocean_mask(depth), False,
           "ETOPO 2022 15 arc-second; " + ERDDAP)
    return out


def load_grid(which: str) -> Grid:
    path = {"A": paths.GRID_A, "B": paths.GRID_B}[which.upper()]
    with netCDF4.Dataset(path) as ds:
        ds.set_auto_mask(False)
        lat = np.asarray(ds["lat"][:], dtype=float)
        lon = np.asarray(ds["lon"][:], dtype=float)
        d = np.asarray(ds["depth"][:], dtype="float32")
        ocean = np.asarray(ds["ocean"][:]).astype(bool)
        lon_360 = ds.lon_axis == "0_360"
    d = np.where(d <= -9998.0, np.nan, d).astype("float32")
    return Grid(which.upper(), lat, lon, d, ocean, lon_360)
