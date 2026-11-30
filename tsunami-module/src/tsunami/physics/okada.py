"""Vertical surface displacement of a rectangular fault in an elastic half-space.

Reference: Okada, Y. (1985), Surface deformation due to shear and tensile faults
in a half-space, Bulletin of the Seismological Society of America 75(4),
1135-1154, equations 25 and 26 (strike-slip and dip-slip, vertical component)
with the I4 and I5 terms of equations 28 and 29.

Only the vertical component is coded, for strike-slip and dip-slip. That is all
the tsunami source estimate needs (SPEC 4.2). Tensile faults and horizontal
displacement are not coded.

Okada's own frame: x along strike, y horizontal and pointing up-dip, z up, the
medium fills z <= 0. The lower edge of the fault lies along the x axis from
x = 0 to x = L at depth d, and the fault rises toward +y at the dip angle.
U1 is strike-slip (left-lateral positive) and U2 is dip-slip (reverse positive),
which matches the Aki and Richards rake convention used by USGS moment tensors:
U1 = slip * cos(rake), U2 = slip * sin(rake).

The result has the units of the slip. All lengths must share one unit.
"""
from __future__ import annotations

import numpy as np

_EPS = 1e-9          # relative tolerance for the removable singularities
_COS_VERTICAL = 1e-6  # below this cos(dip) the vertical-fault forms are used


def _terms(xi, eta, q, sd: float, cd: float, alpha: float, scale: float):
    """Bracketed vertical terms of Okada (1985) eq. 25 (strike) and eq. 26 (dip) at one corner.

    alpha is mu / (lambda + mu). scale is a length used to make the singularity
    tolerances relative.
    """
    tol = _EPS * scale
    r = np.sqrt(xi * xi + eta * eta + q * q)
    big_x = np.sqrt(xi * xi + q * q)
    d_t = eta * sd - q * cd
    rpe = r + eta
    rpx = r + xi
    ok_e = rpe > tol
    ok_x = rpx > tol
    safe_r = np.where(r > tol, r, 1.0)
    inv_rpe = np.where(ok_e, 1.0 / np.where(ok_e, rpe, 1.0), 0.0)
    inv_r_rpe = inv_rpe / safe_r
    inv_r_rpx = np.where(ok_x, 1.0 / np.where(ok_x, rpx, 1.0), 0.0) / safe_r
    # ln(R + eta) -> -ln(R - eta) where R + eta vanishes (Okada 1985, text after eq. 29)
    ln_rpe = np.where(ok_e, np.log(np.where(ok_e, rpe, 1.0)), -np.log(np.maximum(r - eta, tol)))
    q_ok = np.abs(q) > tol
    atn = np.where(q_ok, np.arctan(xi * eta / np.where(q_ok, q * safe_r, 1.0)), 0.0)
    rpd = np.maximum(r + d_t, tol)
    if cd > _COS_VERTICAL:
        xi_ok = np.abs(xi) > tol
        num = eta * (big_x + q * cd) + big_x * (r + big_x) * sd
        den = np.where(xi_ok, xi * (r + big_x) * cd, 1.0)
        i5 = np.where(xi_ok, alpha * 2.0 / cd * np.arctan(num / den), 0.0)
        i4 = alpha / cd * (np.log(rpd) - sd * ln_rpe)
    else:
        i5 = -alpha * xi * sd / rpd
        i4 = -alpha * q / rpd
    strike = d_t * q * inv_r_rpe + q * sd * inv_rpe + i4 * sd
    dip = d_t * q * inv_r_rpx + sd * atn - i5 * sd * cd
    return strike, dip


def okada85_uz(x, y, d: float, dip_deg: float, length: float, width: float,
               u1: float, u2: float, nu: float = 0.25):
    """Vertical displacement at the surface point (x, y) in Okada's own frame.

    d is the depth of the lower edge. u1 is strike-slip (left-lateral positive),
    u2 is dip-slip (reverse positive). nu is Poisson's ratio (0.25 gives the
    lambda = mu solid of Okada's Table 2 checklist).
    """
    x = np.asarray(x, dtype=float)
    y = np.asarray(y, dtype=float)
    delta = np.radians(dip_deg)
    sd, cd = float(np.sin(delta)), float(np.cos(delta))
    if abs(cd) < _COS_VERTICAL:
        cd = 0.0
    alpha = 1.0 - 2.0 * nu           # mu / (lambda + mu)
    p = y * cd + d * sd
    q = y * sd - d * cd
    scale = max(float(length), float(width), float(d), 1e-12)
    ss = np.zeros(np.broadcast(x, y).shape)
    ds = np.zeros_like(ss)
    # Chinnery's notation: f(x, p) - f(x, p - W) - f(x - L, p) + f(x - L, p - W)
    for xi, eta, sign in ((x, p, 1.0), (x, p - width, -1.0),
                          (x - length, p, -1.0), (x - length, p - width, 1.0)):
        a, b = _terms(xi, eta, q, sd, cd, alpha, scale)
        ss = ss + sign * a
        ds = ds + sign * b
    return -(u1 * ss + u2 * ds) / (2.0 * np.pi)


def top_and_centroid_depth(centroid_depth: float, dip_deg: float, width: float) -> tuple[float, float]:
    """Depth of the upper edge and the centroid depth actually used.

    A fault cannot stick out of the ground: when the reported centroid depth
    would put the upper edge above the surface, the fault is moved down until
    the upper edge is at the surface.
    """
    half = 0.5 * width * float(np.sin(np.radians(dip_deg)))
    centroid = max(float(centroid_depth), half)
    return centroid - half, centroid


def vertical_displacement(along, across_right, *, dip_deg: float, rake_deg: float, slip: float,
                          length: float, width: float, centroid_depth: float, nu: float = 0.25):
    """Vertical displacement in a frame centred on the point above the fault centroid.

    along is the distance along strike. across_right is the horizontal distance
    to the right of the strike direction, which is the side the fault dips
    toward (Aki and Richards convention). Up is positive.
    """
    _top, centroid = top_and_centroid_depth(centroid_depth, dip_deg, width)
    delta = np.radians(dip_deg)
    d_bottom = centroid + 0.5 * width * float(np.sin(delta))
    x = np.asarray(along, dtype=float) + 0.5 * length
    y = -np.asarray(across_right, dtype=float) + 0.5 * width * float(np.cos(delta))
    rake = np.radians(rake_deg)
    return okada85_uz(x, y, d_bottom, dip_deg, length, width,
                      slip * float(np.cos(rake)), slip * float(np.sin(rake)), nu)


def vertical_displacement_en(east, north, *, strike_deg: float, **fault):
    """Vertical displacement at points given as east and north offsets from the epicentre."""
    s = np.radians(strike_deg)
    east = np.asarray(east, dtype=float)
    north = np.asarray(north, dtype=float)
    along = east * np.sin(s) + north * np.cos(s)
    right = east * np.cos(s) - north * np.sin(s)
    return vertical_displacement(along, right, **fault)


def displacement_summary(*, dip_deg: float, rake_deg: float, slip: float, length: float, width: float,
                         centroid_depth: float, nu: float = 0.25, n: int = 161) -> dict:
    """Peak and volume of the vertical displacement field.

    Evaluated on an n by n grid in the fault frame that covers the fault and a
    margin of one fault width (at least 20 percent of the length) around it.
    Returns positive numbers: `uplift` and `subsidence` are the largest upward
    and downward movement (slip units); `uplift_volume` and `subsidence_volume`
    are the integrals of the upward and downward parts over the grid (slip
    units times length units squared).
    """
    pad = max(width, 0.2 * length)
    along = np.linspace(-0.5 * length - pad, 0.5 * length + pad, n)
    across = np.linspace(-(width + pad), width + pad, n)
    aa, cc = np.meshgrid(along, across)
    uz = vertical_displacement(aa, cc, dip_deg=dip_deg, rake_deg=rake_deg, slip=slip, length=length,
                               width=width, centroid_depth=centroid_depth, nu=nu)
    uz = np.where(np.isfinite(uz), uz, 0.0)
    cell = float((along[1] - along[0]) * (across[1] - across[0]))
    return {"uplift": float(max(uz.max(), 0.0)), "subsidence": float(max(-uz.min(), 0.0)),
            "uplift_volume": float(np.clip(uz, 0.0, None).sum() * cell),
            "subsidence_volume": float(np.clip(-uz, 0.0, None).sum() * cell)}


def peak_vertical(*, dip_deg: float, rake_deg: float, slip: float, length: float, width: float,
                  centroid_depth: float, nu: float = 0.25, n: int = 161) -> tuple[float, float]:
    """Largest uplift and largest subsidence (both returned as positive numbers)."""
    s = displacement_summary(dip_deg=dip_deg, rake_deg=rake_deg, slip=slip, length=length, width=width,
                             centroid_depth=centroid_depth, nu=nu, n=n)
    return s["uplift"], s["subsidence"]
