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


# Early-bound source (lane V revision, owner decision 2026-12-02 "3 A"): the rupture ENVELOPE.
# Sized by the subduction-interface relation of Thingbaijam, Mai and Goda (2017), Bulletin of the
# Seismological Society of America 107(5), 2225-2246, Table 1, "Subduction-interface" rows
# (general orthogonal regression, log10 X = a + b * Mw, km; data Mw 6.68 to 9.19). Coefficients
# read in the paper (author copy), docs/handoff/session-2026-12-03-frontend/research/v-src-scaling.md.
# Wells and Coppersmith (1994) exclude subduction earthquakes; this relation is meant for them.
ENVELOPE_CITATION = "Thingbaijam, Mai and Goda (2017), BSSA 107(5), Table 1, subduction interface"
_TH17_INTERFACE = ((-2.412, 0.583), (-0.880, 0.366))   # (a, b) for length, (a, b) for width
TH17_MAGNITUDE_RANGE = (6.68, 9.19)


def interface_dimensions_km(magnitude: float) -> tuple[float, float]:
    """Rupture length and width (km) from Thingbaijam et al. (2017), subduction interface."""
    (al, bl), (aw, bw) = _TH17_INTERFACE
    return 10 ** (al + bl * magnitude), 10 ** (aw + bw * magnitude)


def envelope_planes(event: dict) -> list[dict]:
    """Sources for the early bound: every place the rupture could plausibly cover.

    The epicentre need not sit in the middle of the rupture, so the rupture may run a full
    length L from the epicentre in any direction. The envelope is the union of
      (b) a disc of radius L around the epicentre, from the magnitude alone (always present);
      (c) for each nodal plane, when a moment tensor exists, a line of length 2 L along strike
          centred on the epicentre, with the cross-strike reach 0.5 W cos(dip).
    L and W come from the interface relation for every mechanism. Because (b) is always part of
    the union, for the SAME epicentre and magnitude an envelope arrival with nodal planes is never
    later than at the first run (nothing is stored between runs). It does not hold across runs
    whose magnitude or epicentre differ: a magnitude revised down shrinks L, and a moved epicentre
    moves the disc, so the envelope arrival can then be later.
    """
    mag = float(event["magnitude"])
    length, width = interface_dimensions_km(mag)
    out = [{"shape": "disc", "role": "first-run envelope (magnitude only)", "length_km": length,
            "width_km": width, "radius_km": length, "scaling": ENVELOPE_CITATION}]
    mt = event.get("moment_tensor") or {}
    for p in mt.get("nodal_planes") or []:
        dip = float(p.get("dip", 90.0))
        out.append({"shape": "rectangle", "role": "nodal-plane envelope", "strike": float(p["strike"]), "dip": dip,
                    "rake": p.get("rake"), "length_km": 2.0 * length, "width_km": width,
                    "surface_half_width_km": 0.5 * width * math.cos(math.radians(dip)),
                    "scaling": ENVELOPE_CITATION})
    return out


def envelope_cells(grid: Grid, event: dict, planes: list[dict]):
    """Ocean cells of the grid inside the envelope: (i, j, note).

    A disc takes every cell within max(radius, 0.75 cell) of the epicentre. A rectangle takes
    every cell within its reach, max(surface half-width, 0.75 cell), of the strike segment from
    -length/2 to +length/2 through the epicentre (a stadium, the shape patch_cells gives).
    Along and across strike are measured from the epicentre by great-circle distance and
    bearing, which costs one pass over the window instead of one per point of the line.
    Cells outside the grid cannot be seeded; share_outside() reports how much that was.
    """
    lat0, lon0 = float(event["latitude"]), float(event["longitude"])
    cell_m = float(haversine_m(lat0, 0.0, lat0 + grid.dlat, grid.dlon))
    floor_km = 0.75 * cell_m / 1000.0
    pad_km = max((p["radius_km"] if p["shape"] == "disc" else
                  p["length_km"] / 2.0 + max(p["surface_half_width_km"], floor_km)) for p in planes) + floor_km
    dlat = pad_km / 111.0 + 2 * grid.dlat
    coslat = max(0.2, math.cos(math.radians(lat0)))
    lo0 = float(grid.norm_lon(lon0))
    i0 = max(0, int((lat0 - dlat - grid.lat[0]) / grid.dlat))
    i1 = min(grid.lat.size, int((lat0 + dlat - grid.lat[0]) / grid.dlat) + 2)
    j0 = max(0, int((lo0 - dlat / coslat - grid.lon[0]) / grid.dlon))
    j1 = min(grid.lon.size, int((lo0 + dlat / coslat - grid.lon[0]) / grid.dlon) + 2)
    if i1 <= i0 or j1 <= j0:
        return np.array([], int), np.array([], int), "rupture patch lies outside the grid"
    si, sj = np.nonzero(grid.ocean[i0:i1, j0:j1])
    if si.size == 0:
        return np.array([], int), np.array([], int), "no ocean cell near the rupture patch"
    ii, jj = i0 + si, j0 + sj
    clat, clon = grid.lat[ii], grid.lon[jj]
    d_km = haversine_m(lat0, lo0, clat, clon) / 1000.0
    p1, p2 = math.radians(lat0), np.radians(clat)
    dl = np.radians(clon - lo0)
    bearing = np.degrees(np.arctan2(np.sin(dl) * np.cos(p2), math.cos(p1) * np.sin(p2) - math.sin(p1) * np.cos(p2) * np.cos(dl)))
    inside = np.zeros(ii.size, dtype=bool)
    for p in planes:
        if p["shape"] == "disc":
            inside |= d_km <= max(p["radius_km"], floor_km)
            continue
        ang = np.radians(bearing - p["strike"])
        along, across = d_km * np.cos(ang), d_km * np.sin(ang)
        half = p["length_km"] / 2.0
        beyond = np.clip(np.abs(along) - half, 0.0, None)     # distance past the segment's end, along strike
        inside |= np.hypot(beyond, across) <= max(p["surface_half_width_km"], floor_km)
    note = None
    if not inside.any():
        k = int(np.argmin(d_km))
        inside[k] = True
        note = (f"no ocean cell inside the rupture envelope; seeded from the nearest ocean cell, "
                f"{d_km[k]:.0f} km from the epicentre")
    return ii[inside], jj[inside], note


def share_outside(grid: Grid, event: dict, planes: list[dict], n: int = 41) -> float:
    """Share of a source's sample points that lie outside the grid (0.0 to 1.0).

    Rectangles are sampled along the strike line (n points from end to end); discs on a polar
    set (centre plus rings at 1/4, 1/2, 3/4 and 1 of the radius, 16 bearings). Used to report,
    never to hide, the part of a source that the grid cannot seed.
    """
    lat0, lon0 = float(event["latitude"]), float(event["longitude"])
    la_all, lo_all = [], []
    for p in planes:
        if p["shape"] == "disc":
            b = np.linspace(0.0, 360.0, 16, endpoint=False)
            la_all.append(np.array([lat0])); lo_all.append(np.array([lon0]))
            for f in (0.25, 0.5, 0.75, 1.0):
                la, lo = destination(lat0, lon0, b, f * p["radius_km"] * 1000.0)
                la_all.append(la); lo_all.append(lo)
        else:
            d = np.linspace(-p["length_km"] * 500.0, p["length_km"] * 500.0, n)
            la, lo = destination(lat0, lon0, np.where(d >= 0, p["strike"], p["strike"] + 180.0), np.abs(d))
            la_all.append(la); lo_all.append(lo)
    la, lo = np.concatenate(la_all), np.concatenate(lo_all)
    outside = [not grid.contains(float(a), float(o)) for a, o in zip(la, lo)]
    return float(np.mean(outside)) if outside else 0.0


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
