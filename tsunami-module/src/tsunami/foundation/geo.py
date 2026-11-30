"""Small spherical-geometry helpers shared by foundation and physics."""
from __future__ import annotations

import numpy as np

EARTH_RADIUS_M = 6_371_008.8  # mean Earth radius (IUGG)


def haversine_m(lat1, lon1, lat2, lon2):
    """Great-circle distance in metres. Inputs in degrees; arrays broadcast."""
    p1, p2 = np.radians(lat1), np.radians(lat2)
    dphi = p2 - p1
    dlmb = np.radians(np.asarray(lon2, dtype=float) - np.asarray(lon1, dtype=float))
    a = np.sin(dphi / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dlmb / 2) ** 2
    return 2 * EARTH_RADIUS_M * np.arcsin(np.minimum(1.0, np.sqrt(a)))


def unit_xyz(lat, lon):
    """Unit-sphere Cartesian coordinates, for nearest-neighbour searches."""
    la, lo = np.radians(lat), np.radians(lon)
    return np.column_stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)])


def chord_to_m(chord):
    """Convert a unit-sphere chord length to great-circle metres."""
    return 2 * EARTH_RADIUS_M * np.arcsin(np.minimum(1.0, np.asarray(chord) / 2.0))


def m_to_chord(metres):
    return 2 * np.sin(np.asarray(metres) / (2 * EARTH_RADIUS_M))


def destination(lat, lon, bearing_deg, dist_m):
    """Point reached from (lat, lon) along a great circle. Degrees in and out."""
    d = np.asarray(dist_m, dtype=float) / EARTH_RADIUS_M
    b = np.radians(bearing_deg)
    p1, l1 = np.radians(lat), np.radians(lon)
    p2 = np.arcsin(np.sin(p1) * np.cos(d) + np.cos(p1) * np.sin(d) * np.cos(b))
    l2 = l1 + np.arctan2(np.sin(b) * np.sin(d) * np.cos(p1), np.cos(d) - np.sin(p1) * np.sin(p2))
    return np.degrees(p2), ((np.degrees(l2) + 180.0) % 360.0) - 180.0
