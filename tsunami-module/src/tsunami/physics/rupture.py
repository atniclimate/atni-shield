"""Rupture patch used as the travel-time source (SPEC 4.1).

The source is a patch, not a point: its length comes from a magnitude scaling
relation, it is oriented along the strike of the moment tensor when one is
available, it is centred on the epicentre, and t = 0 over the whole patch.

Scaling relation: Wells and Coppersmith (1994), Bulletin of the Seismological
Society of America 84(4), 974-1002, Table 2A, subsurface rupture length (RLD)
and downdip rupture width (RW) as log10(X km) = a + b * M, by slip type.

A moment tensor has two nodal planes and does not say which one ruptured. Until
a finite-fault solution says otherwise, the patch is the union of both candidate
planes. That can only make the modelled first arrival earlier, never later.
"""
from __future__ import annotations

import math

import numpy as np

from ..foundation.geo import destination, haversine_m
from ..foundation.grids import Grid

SCALING_CITATION = "Wells and Coppersmith (1994), BSSA 84(4), Table 2A"

# slip type -> ((a, b) for subsurface rupture length, (a, b) for downdip width)
_WC94 = {
    "strike-slip": ((-2.57, 0.62), (-0.76, 0.27)),
    "reverse":     ((-2.42, 0.58), (-1.61, 0.41)),
    "normal":      ((-1.88, 0.50), (-1.14, 0.35)),
    "all":         ((-2.44, 0.59), (-1.01, 0.32)),
}
# The coefficients above were checked on 2026-11-30 UTC against Table 2A of the paper
# (rows log(RLD) = a + b * M and log(RW) = a + b * M) and match it.

# Same table: standard deviation of log10(RLD) and of log10(RW), by slip type.
WC94_LOG10_SD = {
    "strike-slip": (0.15, 0.14),
    "reverse":     (0.16, 0.15),
    "normal":      (0.17, 0.12),
    "all":         (0.16, 0.15),
}
# Same table: moment-magnitude range of the data behind each regression.
WC94_MAGNITUDE_RANGE = {
    "strike-slip": (4.8, 8.1),
    "reverse":     (4.8, 7.6),
    "normal":      (5.2, 7.3),
    "all":         (4.8, 8.1),
}


def slip_type(rake_deg: float | None) -> str:
    if rake_deg is None:
        return "all"
    r = ((rake_deg + 180.0) % 360.0) - 180.0
    if 45.0 <= r <= 135.0:
        return "reverse"
    if -135.0 <= r <= -45.0:
        return "normal"
    return "strike-slip"


def rupture_dimensions_km(magnitude: float, kind: str = "all") -> tuple[float, float]:
    (al, bl), (aw, bw) = _WC94[kind]
    return 10 ** (al + bl * magnitude), 10 ** (aw + bw * magnitude)


def candidate_planes(event: dict) -> list[dict]:
    """One entry per candidate fault plane, or a single disc when no mechanism exists."""
    mag = float(event["magnitude"])
    mt = event.get("moment_tensor") or {}
    planes = mt.get("nodal_planes") or []
    out = []
    for p in planes:
        kind = slip_type(p.get("rake"))
        length, width = rupture_dimensions_km(mag, kind)
        dip = float(p.get("dip", 90.0))
        out.append({"shape": "rectangle", "strike": float(p["strike"]), "dip": dip, "rake": p.get("rake"),
                    "slip_type": kind, "length_km": length, "width_km": width,
                    "surface_half_width_km": 0.5 * width * math.cos(math.radians(dip))})
    if not out:
        length, width = rupture_dimensions_km(mag, "all")
        radius = math.sqrt(length * width / math.pi)   # disc of equal area
        out.append({"shape": "disc", "slip_type": "all", "length_km": length, "width_km": width,
                    "radius_km": radius})
    return out


def patch_outline(event: dict, plane: dict, n: int = 48) -> list[list[float]]:
    """Closed lon/lat ring for drawing the patch."""
    lat0, lon0 = float(event["latitude"]), float(event["longitude"])
    if plane["shape"] == "disc":
        b = np.linspace(0, 360, n, endpoint=False)
        la, lo = destination(lat0, lon0, b, plane["radius_km"] * 1000.0)
        ring = [[float(x), float(y)] for x, y in zip(lo, la)]
    else:
        half_l = plane["length_km"] * 500.0
        half_w = max(plane["surface_half_width_km"], 1.0) * 1000.0
        s = plane["strike"]
        ring = []
        for along, across in ((1, 1), (1, -1), (-1, -1), (-1, 1)):
            la, lo = destination(lat0, lon0, s if along > 0 else s + 180.0, half_l)
            la, lo = destination(la, lo, s + 90.0 * across, half_w)
            ring.append([float(lo), float(la)])
    return ring + [ring[0]]


def patch_cells(grid: Grid, event: dict, planes: list[dict]):
    """Ocean cells of the grid inside the rupture patch: (i, j, note)."""
    lat0, lon0 = float(event["latitude"]), float(event["longitude"])
    cell_m = float(haversine_m(lat0, 0.0, lat0 + grid.dlat, grid.dlon))
    pts_lat, pts_lon, reach = [], [], []
    for p in planes:
        if p["shape"] == "disc":
            pts_lat.append(np.array([lat0])); pts_lon.append(np.array([lon0]))
            reach.append(np.array([max(p["radius_km"] * 1000.0, 0.75 * cell_m)]))
        else:
            d = np.linspace(-p["length_km"] * 500.0, p["length_km"] * 500.0,
                            max(3, int(p["length_km"]) + 1))
            la, lo = destination(lat0, lon0, np.where(d >= 0, p["strike"], p["strike"] + 180.0), np.abs(d))
            pts_lat.append(la); pts_lon.append(lo)
            reach.append(np.full(la.size, max(p["surface_half_width_km"] * 1000.0, 0.75 * cell_m)))
    pla, plo, pr = np.concatenate(pts_lat), grid.norm_lon(np.concatenate(pts_lon)), np.concatenate(reach)
    pad = float(pr.max()) / 111_000.0 + 2 * grid.dlat
    coslat = max(0.2, math.cos(math.radians(lat0)))
    i0 = max(0, int((pla.min() - pad - grid.lat[0]) / grid.dlat))
    i1 = min(grid.lat.size, int((pla.max() + pad - grid.lat[0]) / grid.dlat) + 2)
    j0 = max(0, int((plo.min() - pad / coslat - grid.lon[0]) / grid.dlon))
    j1 = min(grid.lon.size, int((plo.max() + pad / coslat - grid.lon[0]) / grid.dlon) + 2)
    if i1 <= i0 or j1 <= j0:
        return np.array([], int), np.array([], int), "rupture patch lies outside the grid"
    si, sj = np.nonzero(grid.ocean[i0:i1, j0:j1])
    if si.size == 0:
        return np.array([], int), np.array([], int), "no ocean cell near the rupture patch"
    clat, clon = grid.lat[i0 + si], grid.lon[j0 + sj]
    d = haversine_m(clat[:, None], clon[:, None], pla[None, :], plo[None, :])
    inside = (d <= pr[None, :]).any(axis=1)
    note = None
    if not inside.any():
        k = int(np.argmin(d.min(axis=1)))
        inside[k] = True
        note = (f"no ocean cell inside the rupture patch; seeded from the nearest ocean cell, "
                f"{d.min(axis=1)[k] / 1000.0:.0f} km from the patch")
    return i0 + si[inside], j0 + sj[inside], note
