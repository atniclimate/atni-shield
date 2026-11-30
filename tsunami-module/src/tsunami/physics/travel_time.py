"""First-arrival tsunami travel time (SPEC 4.1).

Method label: "long-wave travel time, Dijkstra 16-neighbour, ETOPO 2022".

Long-wave speed c = sqrt(g * h) with h = max(depth, 10 m); land is impassable.
Shortest travel time is solved with Dijkstra over a 16-neighbour graph (8 king
moves and 8 knight moves). Edge length is the great-circle distance between cell
centres. Edge time is that distance times the mean slowness (1 / c) of the cells
the edge crosses: the two end cells for king moves, and the two end cells plus
the two cells between them for knight moves. A knight move is allowed only when
both cells between its ends are wet, so the wave cannot jump a thin land barrier.
Diagonal moves are always allowed between wet cells, which matches the
8-connected definition of ocean-connected water in the grids: a harbour or bay
joined to the sea only through a diagonal gap is still reached.

This is a first-arrival kinematic estimate. It says when the leading edge of a
wave could arrive if a tsunami was generated. It says nothing about wave height.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy import sparse
from scipy.sparse.csgraph import dijkstra

from ..foundation.geo import haversine_m
from ..foundation.grids import Grid

G = 9.81
MIN_DEPTH_M = 10.0
METHOD_LABEL = "long-wave travel time, Dijkstra 16-neighbour, ETOPO 2022"

# (di, dj, cells that must be wet as (di, dj) offsets from the start cell, how many of them)
_KING = [((0, 1), (), 0), ((1, 0), (), 0), ((1, 1), (), 0), ((1, -1), (), 0)]
_KNIGHT = [((1, 2), ((0, 1), (1, 1)), 2), ((2, 1), ((1, 0), (1, 1)), 2),
           ((1, -2), ((0, -1), (1, -1)), 2), ((2, -1), ((1, 0), (1, -1)), 2)]


@dataclass
class Graph:
    grid: Grid
    matrix: sparse.csr_matrix   # (N + 1, N + 1); the last node is a virtual source with no edges
    node_id: np.ndarray         # (nlat, nlon) int32, -1 on cells outside the graph
    ii: np.ndarray              # node -> row
    jj: np.ndarray              # node -> column

    @property
    def n(self) -> int:
        return int(self.ii.size)


def slowness(depth: np.ndarray) -> np.ndarray:
    """Seconds per metre. NaN on land."""
    return 1.0 / np.sqrt(G * np.maximum(depth, MIN_DEPTH_M))


def build_graph(grid: Grid) -> Graph:
    wet = grid.ocean
    nlat, nlon = wet.shape
    ii, jj = np.nonzero(wet)
    n = ii.size
    node_id = np.full(wet.shape, -1, dtype=np.int32)
    node_id[ii, jj] = np.arange(n, dtype=np.int32)
    slow = np.where(wet, slowness(grid.depth), 0.0).astype(np.float64)

    def at(arr, i, j, ok):
        return arr[np.where(ok, i, 0), np.where(ok, j, 0)]

    rows, cols, wts = [], [], []
    for (di, dj), mids, need in _KING + _KNIGHT:
        ti, tj = ii + di, jj + dj
        ok = (ti < nlat) & (tj >= 0) & (tj < nlon)
        ok &= at(wet, ti, tj, ok)
        s_sum = slow[ii, jj] + at(slow, ti, tj, ok)
        count = 2.0
        if mids:
            mid_wet = np.zeros(n, dtype=np.int8)
            mid_slow = np.zeros(n)
            for mi, mj in mids:
                ai, aj = ii + mi, jj + mj
                inb = (ai < nlat) & (aj >= 0) & (aj < nlon)
                w = inb & at(wet, ai, aj, inb)
                mid_wet += w
                mid_slow += np.where(w, at(slow, ai, aj, inb), 0.0)
            ok &= mid_wet >= need
            if need == 2:            # knight move: average over all four crossed cells
                s_sum = s_sum + mid_slow
                count = 4.0
        sel = np.nonzero(ok)[0]
        dist = haversine_m(grid.lat[ii[sel]], 0.0, grid.lat[ti[sel]], dj * grid.dlon)
        rows.append(sel.astype(np.int32))
        cols.append(node_id[ti[sel], tj[sel]])
        wts.append(dist * s_sum[sel] / count)
    m = sparse.coo_matrix((np.concatenate(wts), (np.concatenate(rows), np.concatenate(cols))),
                          shape=(n + 1, n + 1)).tocsr()
    return Graph(grid, m, node_id, ii, jj)


def solve(graph: Graph, seed_i, seed_j, seed_t=None) -> np.ndarray:
    """Travel time in seconds on the grid. NaN where the wave cannot reach.

    seed_t gives the start time of each seed cell (default 0 for all of them).
    """
    seed_i = np.asarray(seed_i, dtype=int)
    seed_j = np.asarray(seed_j, dtype=int)
    nodes = graph.node_id[seed_i, seed_j]
    keep = nodes >= 0
    if not keep.any():
        raise ValueError("no seed cell lies on ocean-connected water")
    nodes = nodes[keep]
    t = np.zeros(nodes.size) if seed_t is None else np.asarray(seed_t, dtype=float)[keep]
    n = graph.n
    # One virtual source joined to every seed by an edge equal to its start time.
    # A tiny positive floor keeps the edge from being read as "no edge".
    src = sparse.coo_matrix((np.maximum(t, 1e-6), (np.full(nodes.size, n), nodes)),
                            shape=(n + 1, n + 1)).tocsr()
    dist = dijkstra(graph.matrix + src, directed=False, indices=n)
    out = np.full(graph.grid.ocean.shape, np.nan)
    d = dist[:n]
    out[graph.ii, graph.jj] = np.where(np.isfinite(d), d, np.nan)
    return out


def boundary_seeds(coarse: Grid, coarse_eta_s: np.ndarray, fine: Grid):
    """Seed the open boundary of a nested grid from the coarse solution.

    Each ocean cell on the outer ring of the fine grid takes the coarse-grid
    travel time by bilinear interpolation, or the nearest finite coarse value
    when a corner of the interpolation cell is land.
    """
    ring = np.zeros(fine.ocean.shape, dtype=bool)
    ring[0, :] = ring[-1, :] = ring[:, 0] = ring[:, -1] = True
    bi, bj = np.nonzero(ring & fine.ocean)
    lat = fine.lat[bi]
    lon = coarse.norm_lon(fine.lon[bj])
    fi = (lat - coarse.lat[0]) / coarse.dlat
    fj = (lon - coarse.lon[0]) / coarse.dlon
    i0 = np.clip(np.floor(fi).astype(int), 0, coarse.lat.size - 2)
    j0 = np.clip(np.floor(fj).astype(int), 0, coarse.lon.size - 2)
    wi, wj = fi - i0, fj - j0
    c00, c01 = coarse_eta_s[i0, j0], coarse_eta_s[i0, j0 + 1]
    c10, c11 = coarse_eta_s[i0 + 1, j0], coarse_eta_s[i0 + 1, j0 + 1]
    bil = (c00 * (1 - wi) * (1 - wj) + c01 * (1 - wi) * wj + c10 * wi * (1 - wj) + c11 * wi * wj)
    near = np.where(wi < 0.5, np.where(wj < 0.5, c00, c01), np.where(wj < 0.5, c10, c11))
    any_finite = np.fmin(np.fmin(c00, c01), np.fmin(c10, c11))
    t = np.where(np.isfinite(bil), bil, np.where(np.isfinite(near), near, any_finite))
    ok = np.isfinite(t)
    return bi[ok], bj[ok], t[ok]


def nearest_ocean_cell(grid: Grid, lat: float, lon: float, max_cells: int = 60):
    """Nearest ocean-connected cell to a point: (i, j, distance_m), or None."""
    glon = float(grid.norm_lon(lon))
    i = int(round((lat - grid.lat[0]) / grid.dlat))
    j = int(round((glon - grid.lon[0]) / grid.dlon))
    if not (-max_cells <= i < grid.lat.size + max_cells and -max_cells <= j < grid.lon.size + max_cells):
        return None
    i0, i1 = max(0, i - max_cells), min(grid.lat.size, i + max_cells + 1)
    j0, j1 = max(0, j - max_cells), min(grid.lon.size, j + max_cells + 1)
    sub = grid.ocean[i0:i1, j0:j1]
    if not sub.any():
        return None
    si, sj = np.nonzero(sub)
    d = haversine_m(lat, glon, grid.lat[i0 + si], grid.lon[j0 + sj])
    k = int(np.argmin(d))
    return int(i0 + si[k]), int(j0 + sj[k]), float(d[k])
