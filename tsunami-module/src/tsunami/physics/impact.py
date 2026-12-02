"""Bounded amplitude estimate and impact band per site (SPEC 4.2 to 4.5).

Everything this module returns is an UNOFFICIAL MODEL ESTIMATE. It is not a
forecast. It never issues, cancels or downgrades an alert: the official NTWC or
PTWC message always takes precedence, and that rule is applied elsewhere
(tsunami.api.precedence). This module only supplies the model side.

Source strength (SPEC 4.2)
    Fault length and width from Wells and Coppersmith (1994) Table 2A by slip
    type; mean slip from M0 = mu * L * W * D with the USGS scalar moment when
    present, else from Mw. Vertical seafloor displacement from Okada (1985) for
    each nodal plane; the larger is used.

Coastal amplitude (SPEC 4.3), two independent methods and their envelope
    E  Abe (1989, 1995) empirical relation between magnitude, distance and
       local-mean coastal tsunami height. Knows nothing about mechanism.
    P  Okada source amplitude, cylindrical spreading with Kajiura's dispersion
       criterion, a line-source directivity factor, Green's law shoaling to a
       reference nearshore depth.

Impact band (SPEC 4.4)
    Set by the HIGH end of the range, with the NTWC amplitude criteria.

Local sources (SPEC 4.5)
    A source within 200 km of a site switches on the local-earthquake message.

No single-value wave height leaves this module: every amplitude is a low,
central, high triple and the range is at least a factor of 3 either side of
central. No inundation extent is computed.
"""
from __future__ import annotations

import json
import math

import numpy as np

from ..foundation.geo import destination, haversine_m
from . import okada, rupture

LABEL = "UNOFFICIAL MODEL ESTIMATE - verify with tsunami.gov"
LOCAL_MESSAGE = ("Local earthquake: if you felt strong or long shaking near the coast, "
                 "go to high ground now. Do not wait for this tool.")
BAND_BASIS = "high end of the range"

# --- thresholds (SPEC 4.4), confirmed 2026-11-30 UTC ------------------------------------------
ADVISORY_M = 0.3
WARNING_M = 1.0
THRESHOLDS = {
    "advisory_m": ADVISORY_M,
    "warning_m": WARNING_M,
    "source": ("NWS Instruction 10-701, Tsunami Warning Center Operations: warnings where the forecast "
               "or observed tsunami height is over 1 meter or the impact is unknown; advisories where "
               "the maximum forecast height is between 0.3 and 1.0 meter (observed 0.5 to 1 meter); "
               "alerts are cancelled below 0.3 meter. The tsunami.gov FAQ (item 5.6) gives the same "
               "figures. This module puts a site in the higher band when the high end equals a "
               "threshold."),
    "source_url": "https://www.weather.gov/media/directives/010_pdfs/pd01007001curr.pdf",
    "confirmed": True,
    "also_seen_at": "https://www.tsunami.gov/?page=tsunamiFAQ",
}

# --- method E: Abe (1989, 1995), coefficients confirmed 2026-11-30 UTC ------------------------
# log10(Ht) = Mw - log10(R) - 5.55 + C          Ht local-mean height in m, R in km
# log10(Hr) = 0.5 * Mw - 3.30 + C               near-source limit, inside R0
# log10(R0) = 0.5 * Mw - 2.25                   the distance where the two meet
ABE_FAR_CONST = 5.55
ABE_NEAR_CONST = 3.30
ABE_C = 0.0   # 0 for Pacific-side (fore-arc) tsunamis, 0.2 for Japan Sea (back-arc) tsunamis
METHOD_E = {
    "label": "E: empirical magnitude and distance relation (Abe 1989, 1995)",
    "citation": ("Abe, K. (1995), Estimate of tsunami run-up heights from earthquake magnitudes, in "
                 "Tsuchiya and Shuto (eds), Tsunami: Progress in Prediction, Disaster Prevention and "
                 "Warning, Kluwer, pp. 21-35; same relations in Abe, K. (1989), Bulletin of the "
                 "Earthquake Research Institute, University of Tokyo, 64, 51-69. Coefficients checked "
                 "against the 1989 English abstract, GNS Science Consultancy Report 2013/131 "
                 "(Appendix 7), Leonard et al. (2012) A preliminary tsunami hazard assessment of the "
                 "Canadian coastline, and Geist (2002) J. Geophys. Res. 107, doi 10.1029/2000JB000139."),
    "validity": ("log10(Ht) = Mw - log10(R) - 5.55 + C, limited near the source by "
                 "log10(Hr) = 0.5 * Mw - 3.30 + C inside R0 = 10^(0.5 * Mw - 2.25) km. Ht is the "
                 "local-mean coastal tsunami height in metres and R the distance in km along the "
                 "shortest ocean path from the epicentre; the local maximum can reach 2 * Ht. C is 0 "
                 "for Pacific-side (fore-arc) tsunamis and 0.2 for Japan Sea (back-arc) tsunamis; "
                 "C = 0 is used here. Built from large tsunami-generating earthquakes around Japan "
                 "(subduction-zone and back-arc events), excluding tsunami earthquakes; the 1995 "
                 "local statistics rest on earthquakes of Mw 7.9 and larger (Geist 2002). Using it "
                 "for another mechanism, a smaller magnitude or a trans-Pacific distance is an "
                 "extrapolation. No distance limit could be confirmed from the sources read."),
    "notes": [
        "Uses magnitude and distance only. It does not know the fault mechanism, depth or direction.",
        "For a pure strike-slip earthquake it is expected to sit well above method P. Compare the two "
        "at each site; the mechanism efficiency in the source block says how far this event is from a "
        "thrust.",
        "R is the great-circle distance from the epicentre to the site's shoreline point. A longer "
        "ocean path would give a smaller height, so this choice does not lower the estimate.",
        "Range: a factor of 3 either side of the relation's value. That covers Abe's local maximum "
        "(2 * Ht) and the C = 0.2 case.",
    ],
    "confirmed": True,
}

# --- method P -----------------------------------------------------------------------------------
RIGIDITY_PA = 3.0e10            # crustal rigidity mu, an assumption
POISSON = 0.25
REFERENCE_DEPTH_M = 1.0         # Green's law target depth, an assumption
NOMINAL_OFFSHORE_DEPTH_M = 4000.0   # used only when no bathymetry is supplied
MIN_BAND_FACTOR = 3.0
RAKE_SPREAD_DEG = 15.0          # nodal-plane rake varied by this much for the range
DEPTH_FACTORS = (0.5, 1.0, 2.0)  # centroid depth varied by these factors for the range
REFERENCE_THRUST = {"dip": 20.0, "rake": 90.0}   # yardstick for mechanism efficiency
KAJIURA_LIMIT = 4.0             # p_a at or above this: non-dispersive long-wave theory holds
SHALLOW_PATH_M = 500.0          # path-mean depth below this gets a "likely too high" note
LOCAL_SOURCE_KM = 200.0
G = 9.81
METHOD_P_LABEL = ("P: Okada (1985) seafloor displacement, cylindrical spreading with Kajiura (1970) "
                  "dispersion criterion, line-source directivity, Green's law shoaling")

MOMENT_CITATION = "Hanks and Kanamori (1979): Mw = (2/3) * (log10(M0) - 9.1), M0 in N m"
METHOD_P_REFERENCES = [
    "Okada, Y. (1985), Surface deformation due to shear and tensile faults in a half-space, Bull. "
    "Seismol. Soc. Am. 75(4), 1135-1154. Code checked against the paper's Table 2 checklist.",
    "Wells, D. L. and Coppersmith, K. J. (1994), Bull. Seismol. Soc. Am. 84(4), 974-1002, Table 2A. "
    "Coefficients checked against the table.",
    "Kajiura, K. (1963), The leading wave of a tsunami, Bull. Earthq. Res. Inst. 41, 535-571.",
    "Kajiura, K. (1970), Tsunami source, energy and the directivity of wave radiation, Bull. Earthq. "
    "Res. Inst. 48, 835-869. Criterion p_a >= 4 as quoted by Shuto, Proc. Jpn. Acad. Ser. B.",
    "Glimsdal, S. et al. (2013), Dispersion of tsunamis: does it really matter?, Nat. Hazards Earth "
    "Syst. Sci. 13, 1507-1526.",
    "Wang, D. et al. (2012), Real-time forecasting of the April 11, 2012 Sumatra tsunami, Geophys. "
    "Res. Lett. 39, doi 10.1029/2012GL053081 (Green's law with a 1 m coastal depth).",
    MOMENT_CITATION + " (standard definition; not re-read in this session).",
]


# --- small helpers ------------------------------------------------------------------------------

def _num(v) -> float | None:
    """A finite float, or None. Booleans and text are not numbers here."""
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _round_sig(x: float, n: int = 3, mode: str = "nearest") -> float:
    if x == 0 or not math.isfinite(x):
        return 0.0
    e = math.floor(math.log10(abs(x))) - (n - 1)
    v = x / 10.0 ** e
    if mode == "down":
        v = math.floor(v + 1e-9)
    elif mode == "up":
        v = math.ceil(v - 1e-9)
    else:
        v = round(v)
    return float(f"{v * 10.0 ** e:.{max(0, -e)}f}")


def band_triple(low: float, central: float, high: float, factor: float = MIN_BAND_FACTOR) -> dict:
    """Low, central, high with the minimum band enforced on the rounded numbers.

    Central is rounded first; low is then rounded down and high rounded up, so
    the published range is never narrower than a factor of `factor` either side
    of the published central value.
    """
    c = _round_sig(central)
    lo = _round_sig(min(low, c / factor), mode="down")
    hi = _round_sig(max(high, c * factor), mode="up")
    return {"low": lo, "central": c, "high": hi}


def band_for(high_m: float | None) -> str | None:
    """Impact band from the HIGH end of a range. None when there is no estimate."""
    if high_m is None:
        return None
    if high_m >= WARNING_M:
        return "warning"
    if high_m >= ADVISORY_M:
        return "advisory"
    return "information"


def bearing_deg(lat1, lon1, lat2, lon2) -> float:
    """Initial great-circle bearing from point 1 to point 2, degrees clockwise from north."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return math.degrees(math.atan2(y, x)) % 360.0


# --- source strength (SPEC 4.2) -----------------------------------------------------------------

def moment_from_mw(mw: float) -> float:
    return 10.0 ** (1.5 * mw + 9.1)


def mw_from_moment(m0_nm: float) -> float:
    return (math.log10(m0_nm) - 9.1) / 1.5


def seismic_moment(event: dict) -> tuple[float | None, float | None, list[str]]:
    """(M0 in N m, Mw, notes). The USGS scalar moment is used when present."""
    notes = []
    mt = event.get("moment_tensor") or {}
    m0 = _num(mt.get("scalar_moment_nm"))
    if m0 is not None and m0 <= 0:
        m0 = None
    mw = _num(event.get("magnitude"))
    if m0 is None and mw is not None:
        m0 = moment_from_mw(mw)
        notes.append("Scalar moment not reported; seismic moment taken from the magnitude (" + MOMENT_CITATION + ").")
    if mw is None and m0 is not None:
        mw = mw_from_moment(m0)
        notes.append("Magnitude not reported; Mw taken from the scalar moment (" + MOMENT_CITATION + ").")
    return m0, mw, notes


def mean_slip_m(m0_nm: float, length_km: float, width_km: float, rigidity_pa: float = RIGIDITY_PA) -> float:
    """Mean slip from M0 = mu * L * W * D."""
    return m0_nm / (rigidity_pa * length_km * 1e3 * width_km * 1e3)


def _mechanism(planes: list[dict]) -> str:
    if not planes:
        return "unknown"
    s = [math.sin(math.radians(p["rake"])) for p in planes]
    if sum(abs(v) for v in s) / len(s) < math.sin(math.radians(45.0)):
        return "strike-slip"
    return "reverse" if sum(s) > 0 else "normal"


def _usable_planes(event: dict) -> list[dict]:
    mt = event.get("moment_tensor") or {}
    out = []
    for p in mt.get("nodal_planes") or []:
        strike, dip, rake = _num(p.get("strike")), _num(p.get("dip")), _num(p.get("rake"))
        if strike is None or dip is None or rake is None:
            continue
        out.append({"strike": strike, "dip": min(max(dip, 0.1), 90.0), "rake": rake})
    return out


def rake_variants(rake_deg: float, spread_deg: float = RAKE_SPREAD_DEG) -> dict:
    """The rake with less, the same and more dip-slip.

    "less" turns the rake toward pure strike-slip (0 or 180 degrees) and "more"
    turns it away, each by `spread_deg`. Both nodal planes of one mechanism are
    varied the same way, so a trial run is either a more or a less strike-slip
    version of the whole mechanism.
    """
    r = ((rake_deg + 180.0) % 360.0) - 180.0
    base = 0.0 if abs(r) <= 90.0 else (180.0 if r > 0 else -180.0)
    off = r - base
    sign = 1.0 if off >= 0 else -1.0
    return {"less": base + sign * max(abs(off) - spread_deg, 0.0), "same": r,
            "more": base + sign * min(abs(off) + spread_deg, 90.0)}


def _range(values: list[float], central: float, spread: float) -> dict:
    """Low, central, high of a source number: the spread of the trial runs, widened by the slip scatter."""
    return band_triple(min(values) / spread, central, max(values) * spread, factor=1.0)


def source_model(event: dict) -> dict:
    """Contract `source` block plus the internal numbers method P needs (under "_internal")."""
    notes: list[str] = []
    m0, mw, mnotes = seismic_moment(event)
    notes += mnotes
    depth = _num(event.get("depth_km"))
    planes_in = _usable_planes(event)
    mt = event.get("moment_tensor") or {}
    src = {"mechanism": _mechanism(planes_in), "mechanism_efficiency": None,
           "mechanism_efficiency_note": "", "scaling_citation": rupture.SCALING_CITATION,
           "planes": [], "source_amplitude_m": None,
           "method": "Okada (1985) rectangular dislocation in an elastic half-space, both nodal planes",
           "moment": {"scalar_moment_nm": m0,
                      "from": None if m0 is None else
                      ("USGS scalar moment" if _num(mt.get("scalar_moment_nm")) else "magnitude"),
                      "rigidity_pa": RIGIDITY_PA, "relation": "M0 = mu * L * W * D"},
           "notes": notes, "_internal": None}

    if mw is None or m0 is None:
        notes.append("Magnitude and scalar moment are not reported; no source estimate can be made.")
        src["mechanism_efficiency_note"] = ("Not available: the earthquake size is not reported, so the "
                                            "vertical seafloor movement cannot be computed.")
        return src
    if not planes_in:
        length, width = rupture.rupture_dimensions_km(mw, "all")
        notes.append(f"No moment tensor: the source is treated as a disc of equal area "
                     f"({length:.0f} km by {width:.0f} km from the all-slip-type relation) and the "
                     f"mechanism is unknown. Method P needs a mechanism and is not available.")
        src["mechanism_efficiency_note"] = (
            "Mechanism not reported: no moment tensor is available yet, so the vertical seafloor "
            "movement cannot be computed. The estimate rests on method E alone, which assumes a "
            "typical tsunami-generating earthquake.")
        return src
    if depth is None:
        notes.append("Depth not reported: the Okada displacement needs a depth, so method P is not available.")
        src["mechanism_efficiency_note"] = (
            "Not available: the earthquake depth is not reported, so the vertical seafloor movement "
            "cannot be computed. The estimate rests on method E alone, which does not know the mechanism.")
        for p in planes_in:
            kind = rupture.slip_type(p["rake"])
            length, width = rupture.rupture_dimensions_km(mw, kind)
            src["planes"].append({**p, "length_km": round(length, 1), "width_km": round(width, 1),
                                  "mean_slip_m": round(mean_slip_m(m0, length, width), 2),
                                  "max_uplift_m": None, "max_subsidence_m": None, "slip_type": kind})
        return src

    combos = [(dr, f) for dr in ("less", "same", "more") for f in DEPTH_FACTORS]
    peak_combo = {c: 0.0 for c in combos}     # larger plane, peak vertical movement (m)
    vol_combo = {c: 0.0 for c in combos}      # larger plane, displaced volume (m * km^2)
    internal_planes = []
    for p in planes_in:
        kind = rupture.slip_type(p["rake"])
        length, width = rupture.rupture_dimensions_km(mw, kind)
        slip = mean_slip_m(m0, length, width)
        sd_l, sd_w = rupture.WC94_LOG10_SD[kind]
        spread = 10.0 ** math.hypot(sd_l, sd_w)
        lo_m, hi_m = rupture.WC94_MAGNITUDE_RANGE[kind]
        if not lo_m <= mw <= hi_m:
            notes.append(f"Mw {mw:.1f} is outside the {kind} scaling relation's data range "
                         f"({lo_m} to {hi_m}); fault size is extrapolated.")
        fault = dict(dip_deg=p["dip"], slip=slip, length=length, width=width, nu=POISSON)
        c = okada.displacement_summary(rake_deg=p["rake"], centroid_depth=depth,
                                       dip_deg=p["dip"], slip=slip, length=length, width=width, nu=POISSON)
        ups, subs = [], []
        rakes = rake_variants(p["rake"])
        for dr, f in combos:
            t = okada.displacement_summary(rake_deg=rakes[dr], centroid_depth=depth * f, n=81, **fault)
            ups.append(t["uplift"]); subs.append(t["subsidence"])
            peak_combo[(dr, f)] = max(peak_combo[(dr, f)], t["uplift"], t["subsidence"])
            vol_combo[(dr, f)] = max(vol_combo[(dr, f)], t["uplift_volume"], t["subsidence_volume"])
        top, _c = okada.top_and_centroid_depth(depth, p["dip"], width)
        src["planes"].append({
            "strike": p["strike"], "dip": p["dip"], "rake": p["rake"],
            "length_km": round(length, 1), "width_km": round(width, 1),
            "mean_slip_m": round(slip, 2),
            "max_uplift_m": round(c["uplift"], 3), "max_subsidence_m": round(c["subsidence"], 3),
            "slip_type": kind, "top_depth_km": round(top, 1),
            "mean_slip_range_m": band_triple(slip / spread, slip, slip * spread, factor=1.0),
            "max_uplift_range_m": _range(ups, c["uplift"], spread),
            "max_subsidence_range_m": _range(subs, c["subsidence"], spread),
            "range_basis": (f"scaling-relation scatter (factor {spread:.1f} on slip), rake varied by "
                            f"{RAKE_SPREAD_DEG:.0f} degrees, centroid depth varied by factors "
                            f"{DEPTH_FACTORS[0]} to {DEPTH_FACTORS[-1]}"),
        })
        volume = max(c["uplift_volume"], c["subsidence_volume"])
        internal_planes.append({"strike": p["strike"], "length_km": length, "width_km": width,
                                "peak_m": max(c["uplift"], c["subsidence"]),
                                "mean_m": volume / (length * width), "volume": volume, "spread": spread})

    best = max(internal_planes, key=lambda q: q["volume"])
    peak_c = max(q["peak_m"] for q in internal_planes)
    spread = max(q["spread"] for q in internal_planes)
    if peak_c <= 0 or best["volume"] <= 0:
        notes.append("Okada displacement came out as zero; method P is not available.")
        src["mechanism_efficiency_note"] = "Not available: the computed vertical seafloor movement is zero."
        return src
    peak = band_triple(min(peak_combo.values()) / spread, peak_c, max(peak_combo.values()) * spread)
    area = best["length_km"] * best["width_km"]
    mean = band_triple(min(vol_combo.values()) / area / spread, best["mean_m"],
                       max(vol_combo.values()) / area * spread)
    src["source_amplitude_m"] = peak
    src["source_amplitude_definition"] = (
        "largest vertical seafloor movement, up or down, taken as the initial sea-surface amplitude "
        "(Okada 1985, larger of the two nodal planes)")
    src["propagation_amplitude_m"] = mean
    src["propagation_amplitude_definition"] = (
        "volume of water displaced upward or downward, whichever is larger, divided by the fault area: "
        "the mean amplitude method P carries away from the source")

    # Mechanism efficiency: displaced volume relative to a reference thrust of the same moment.
    r_len, r_wid = rupture.rupture_dimensions_km(mw, "reverse")
    r_slip = mean_slip_m(m0, r_len, r_wid)
    ref = {}
    for f in DEPTH_FACTORS:
        t = okada.displacement_summary(dip_deg=REFERENCE_THRUST["dip"], rake_deg=REFERENCE_THRUST["rake"],
                                       slip=r_slip, length=r_len, width=r_wid, centroid_depth=depth * f,
                                       nu=POISSON, n=81)
        ref[f] = max(t["uplift_volume"], t["subsidence_volume"])
    ratios = [vol_combo[(dr, f)] / ref[f] for dr, f in combos if ref[f] > 0]
    eff_c = vol_combo[("same", 1.0)] / ref[1.0]
    eff = {"low": _round_sig(min(ratios + [eff_c]), 2, "down"), "central": _round_sig(eff_c, 2),
           "high": _round_sig(max(ratios + [eff_c]), 2, "up")}
    src["mechanism_efficiency"] = eff
    src["mechanism_efficiency_definition"] = (
        f"volume of water displaced, divided by that of a reference thrust earthquake of the same seismic "
        f"moment (pure reverse slip on a plane dipping {REFERENCE_THRUST['dip']:.0f} degrees, same depth, "
        f"{rupture.SCALING_CITATION} reverse-slip dimensions). 1.0 means as effective as the reference "
        f"thrust. Range from turning the rake {RAKE_SPREAD_DEG:.0f} degrees toward and away from pure "
        f"strike-slip on both nodal planes together, and varying the depth by factors "
        f"{DEPTH_FACTORS[0]} to {DEPTH_FACTORS[-1]}.")
    src["mechanism_efficiency_note"] = _efficiency_note(src["mechanism"], eff, peak, mt)
    src["_internal"] = {"planes": internal_planes, "peak": peak, "mean": mean, "mw": mw}
    return src


def _efficiency_note(mechanism: str, eff: dict, peak: dict, mt: dict) -> str:
    pct = f"{eff['low'] * 100:.0f} to {eff['high'] * 100:.0f} percent (central {eff['central'] * 100:.0f} percent)"
    rng = f"{peak['low']} to {peak['high']} m (central {peak['central']} m)"
    if mechanism == "strike-slip":
        lead = ("Mostly strike-slip: the two sides of the fault slid past each other sideways, which "
                "moves the seafloor up or down less than a thrust earthquake of the same size.")
        if eff["central"] >= 0.25:
            lead += (" The reported mechanism is not pure strike-slip: it has an up-and-down (dip-slip) "
                     "part, and that part produces most of the vertical movement computed here.")
    elif mechanism == "normal":
        lead = "Normal faulting: one side of the fault dropped, which moves the seafloor vertically."
    else:
        lead = "Reverse (thrust) faulting: one side of the fault rode up, which moves the seafloor vertically."
    text = (f"{lead} Computed largest vertical seafloor movement is {rng}. The water it displaces is {pct} "
            f"of what a reference thrust earthquake of the same size would displace (Okada 1985, larger "
            f"of the two nodal planes).")
    if eff["central"] < 0.25:
        text += " This is a weak tsunami source for its magnitude."
    pdc = _num(mt.get("percent_double_couple"))
    if pdc is not None and pdc < 0.8:
        text += (f" The moment tensor is only {pdc * 100:.0f} percent double-couple, so describing it as "
                 f"slip on one flat fault is approximate.")
    if (mt.get("evaluation") or "").lower() == "preliminary":
        text += " The moment tensor is preliminary and may be revised."
    return text


# --- method E (SPEC 4.3) ------------------------------------------------------------------------

def abe_height_m(mw: float, distance_km: float, c: float = ABE_C) -> float:
    """Abe (1989, 1995) local-mean coastal tsunami height in metres (the relation's own value)."""
    near = 10.0 ** (0.5 * mw - ABE_NEAR_CONST + c)
    if distance_km <= 0:
        return near
    return min(10.0 ** (mw - math.log10(distance_km) - ABE_FAR_CONST + c), near)


def abe_near_source_distance_km(mw: float) -> float:
    return 10.0 ** (0.5 * mw - 2.25)


# --- method P (SPEC 4.3) ------------------------------------------------------------------------

def spreading_factor(distance_km: float, source_radius_km: float) -> float:
    """Amplitude left after the initial split and cylindrical spreading.

    The initial sea-surface hump splits into waves travelling in opposite
    directions, each about half as high; beyond the source the amplitude falls
    as the square root of distance. Capped at 1 (the full initial amplitude)
    close to the source.
    """
    if distance_km <= 0:
        return 1.0
    return min(1.0, 0.5 * math.sqrt(source_radius_km / distance_km))


def kajiura_pa(distance_km: float, source_size_km: float, source_depth_m: float,
               path_depth_m: float | None = None) -> float:
    """Kajiura (1970) parameter p_a, extended to a path of varying depth.

    Uniform depth: p_a = (6 h / R)^(1/3) * (a / h), with h the water depth, a
    the horizontal size of the source in the direction of travel and R the
    distance travelled. Long-wave (non-dispersive) theory holds for p_a of
    about 4 or more.

    Varying depth (Glimsdal et al. 2013, Nat. Hazards Earth Syst. Sci. 13,
    1507-1526): p_a^3 = 36 / tau with the dispersion time
    tau = 6 / (g T^3) * integral of sqrt(h / g) dx, and the wave period T fixed
    at the source, T = a / sqrt(g * h_source). The integral is not known here,
    only the modelled travel time; by the Cauchy-Schwarz inequality it is at
    least R * sqrt(h_path), where h_path is the depth whose long-wave speed
    equals the mean speed along the path. That gives
    tau >= 6 * R * sqrt(h_path) * h_source^(3/2) / a^3, so p_a is never
    understated and the correction is never overstated. With h_path = h_source
    this is Kajiura's own formula.
    """
    hs = source_depth_m / 1000.0
    hp = hs if path_depth_m is None else path_depth_m / 1000.0
    tau = 6.0 * max(distance_km, 1e-6) * math.sqrt(hp) * hs ** 1.5 / source_size_km ** 3
    return (36.0 / tau) ** (1.0 / 3.0)


def dispersion_factor(distance_km: float, source_size_km: float, source_depth_m: float,
                      path_depth_m: float | None = None) -> float:
    """Extra decay of the leading wave once dispersion matters.

    1 while p_a >= 4. Below that the leading wave of a two-dimensional source
    falls as 1 / distance instead of 1 / sqrt(distance) (Kajiura 1963), which is
    a further factor sqrt(R_d / R) = (p_a / 4)^(3/2), R_d being the distance at
    which p_a = 4.
    """
    pa = kajiura_pa(distance_km, source_size_km, source_depth_m, path_depth_m)
    return 1.0 if pa >= KAJIURA_LIMIT else (pa / KAJIURA_LIMIT) ** 1.5


def directivity_factor(bearing_to_site_deg: float, strike_deg: float, length_km: float, width_km: float) -> float:
    """Line-source directivity, strongest at right angles to strike, with unit mean-square over azimuth."""
    eps = min(1.0, width_km / length_km)
    a = math.radians(bearing_to_site_deg - strike_deg)
    across2 = math.sin(a) ** 2       # 1 when the site lies at right angles to strike
    return math.sqrt(2.0 * (across2 + eps * eps * (1.0 - across2)) / (1.0 + eps * eps))


def greens_law_factor(offshore_depth_m: float, nearshore_depth_m: float = REFERENCE_DEPTH_M) -> float:
    """A2 / A1 = (h1 / h2) ** (1/4). Never below 1: no reduction when the source water is shallower."""
    return max(1.0, offshore_depth_m / nearshore_depth_m) ** 0.25


def path_mean_depth_m(distance_km: float, eta_minutes: float | None) -> float | None:
    """Water depth whose long-wave speed matches the mean speed along the modelled path.

    From c = sqrt(g * h) with c = distance / modelled travel time. None when
    there is no usable travel time.
    """
    if eta_minutes is None or eta_minutes <= 0 or distance_km <= 0:
        return None
    c = distance_km * 1000.0 / (eta_minutes * 60.0)
    return min(max(c * c / G, 50.0), 8000.0)


def source_water_depth_m(event: dict, solution: dict | None) -> float | None:
    """Median water depth over the travel-time source patch on Grid A, or None."""
    if not solution:
        return None
    grid = solution.get("A")
    if grid is None:
        return None
    try:
        planes = solution.get("planes") or rupture.candidate_planes(event)
        i, j, _note = rupture.patch_cells(grid, event, planes)
    except (KeyError, TypeError, ValueError):
        return None
    if len(i) == 0:
        return None
    d = np.asarray(grid.depth)[i, j]
    d = d[np.isfinite(d)]
    return float(np.median(d)) if d.size else None


def physical_amplitude_m(plane: dict, distance_km: float, bearing: float, source_depth_m: float,
                         path_depth_m: float | None) -> float:
    """Method P central value for one candidate plane at one site (metres at the reference depth)."""
    length, width = plane["length_km"], plane["width_km"]
    r0 = math.sqrt(length * width / math.pi)
    d = directivity_factor(bearing, plane["strike"], length, width)
    if distance_km <= length:
        d = max(d, 1.0)
    theta = math.radians(bearing - plane["strike"])
    size = math.hypot(length * math.cos(theta), width * math.sin(theta))   # source size toward the site
    disp = dispersion_factor(distance_km, size, source_depth_m, path_depth_m)
    far = plane["mean_m"] * spreading_factor(distance_km, r0) * d * disp
    near = 0.5 * plane["peak_m"] * min(1.0, (0.5 * length / distance_km) ** 2)
    return max(far, near) * greens_law_factor(source_depth_m)


def _assumptions(solution, depth_m: float | None, depth_used: float) -> list[str]:
    out = [
        "Initial sea surface copies the vertical seafloor movement from Okada (1985), computed for each "
        "nodal plane; the larger is used. All of that movement is assumed to be under water and to pass "
        "unfiltered to the sea surface.",
        f"Fault size from {rupture.SCALING_CITATION} by slip type; mean slip from M0 = mu * L * W * D "
        f"with rigidity mu = {RIGIDITY_PA / 1e9:.0f} GPa and Poisson ratio {POISSON}. Uniform slip on one "
        f"rectangle centred on the epicentre at the reported depth; a fault that would stick out of the "
        f"seafloor is moved down until its top edge is at the surface.",
        "Amplitude carried away from the source: the volume of water displaced upward or downward, "
        "whichever is larger, divided by the fault area. Uplifted and subsided areas are not allowed to "
        "cancel each other.",
        f"Source range: scaling-relation scatter on slip, rake varied by {RAKE_SPREAD_DEG:.0f} degrees and "
        f"centroid depth varied by factors {DEPTH_FACTORS[0]} to {DEPTH_FACTORS[-1]}, never narrower "
        f"than a factor of {MIN_BAND_FACTOR:.0f} either side of central.",
        "Spreading: the initial hump splits into two waves of half height, then amplitude falls as the "
        "square root of distance (cylindrical spreading) from a source radius equal to that of a disc "
        "with the fault's area. No scattering by islands and no energy loss.",
        f"Dispersion: Kajiura (1970) parameter p_a = (6 h / R)^(1/3) * (a / h), with a the size of the "
        f"source in the direction of the site (fault length along strike, fault width across it) and R "
        f"the distance. For a path of varying depth the form of Glimsdal et al. (2013) is used, with the "
        f"wave period set at the source depth and the path represented by the depth implied by the "
        f"site's modelled travel time (h = c^2 / g, c = distance / travel time); this choice can only "
        f"understate the correction. While p_a is {KAJIURA_LIMIT:.0f} or more nothing is changed; below "
        f"that the leading wave is taken to fall as 1 / distance instead of 1 / sqrt(distance) (Kajiura "
        f"1963). A short, narrow source loses height this way; a great thrust does not.",
        "Near the source: within half a fault length of the epicentre a site is treated as lying beside "
        "the rupture and gets half the largest vertical movement, shoaled; that term falls with the "
        "square of distance farther out.",
    ]
    if solution:
        out.append("Path length: great-circle distance from the epicentre to the site's shoreline point. "
                   "The travel-time solution holds arrival times, not path lengths, so the solved path is "
                   "not used for distance; the true ocean path is longer behind islands and inside inland "
                   "waters, which makes this choice the higher one.")
    else:
        out.append("Path length: great-circle distance from the epicentre to the site's shoreline point, "
                   "because no travel-time solution was supplied.")
    out.append("Directivity: a line-source pattern, strongest at right angles to the fault strike and "
               "weakest along it, scaled so the average energy over all directions is unchanged; the "
               "larger of the two nodal planes is used at each site, and no reduction is applied within "
               "one fault length. A strike-slip rupture really radiates in four lobes; that is not modelled.")
    if depth_m is not None:
        out.append(f"Shoaling: Green's law A2 = A1 * (h1 / h2)^(1/4) from the water depth over the source "
                   f"(h1 = {depth_used:.0f} m, the median Grid A depth over the travel-time source patch) to "
                   f"a reference nearshore depth h2 = {REFERENCE_DEPTH_M:.0f} m. Depth changes along the way "
                   f"cancel out under Green's law, so only the two end depths matter. The 1 m coastal depth "
                   f"is the convention of the PTWC RIFT coastal forecast (Wang et al. 2012, Geophys. Res. "
                   f"Lett., doi 10.1029/2012GL053081), which applies it over short distances from an "
                   f"offshore grid point and calls it an order-of-magnitude estimate for open coasts; using "
                   f"it from the source depth is a stretch of that practice.")
    else:
        out.append(f"Shoaling: Green's law A2 = A1 * (h1 / h2)^(1/4) to a reference nearshore depth "
                   f"h2 = {REFERENCE_DEPTH_M:.0f} m. No bathymetry was available for the source area, so a "
                   f"nominal deep-water depth h1 = {NOMINAL_OFFSHORE_DEPTH_M:.0f} m is assumed.")
    out += [
        "Not modelled: harbour and bay resonance, reflections, edge waves, tide stage, run-up on land, "
        "and the water lifted by sideways movement of a sloping seafloor (which can matter for "
        "strike-slip earthquakes near steep island slopes).",
        "Sheltered inland waters use the same formula; their amplitudes are poorly constrained by it.",
        "This is a bounded estimate for comparison with official products. It is not a forecast and "
        "gives no inundation extent.",
    ]
    return out


# --- the estimate -------------------------------------------------------------------------------

def _rupture_points(event: dict, mw: float | None):
    """Sample points of every candidate rupture trace, and a disc radius when there is no mechanism."""
    lat0, lon0 = _num(event.get("latitude")), _num(event.get("longitude"))
    if lat0 is None or lon0 is None:
        return None, None, 0.0
    lats, lons, radius = [lat0], [lon0], 0.0
    if mw is not None:
        ev = {**event, "magnitude": mw}
        try:
            planes = rupture.candidate_planes(ev)
        except (KeyError, TypeError, ValueError):
            planes = []
        for p in planes:
            if p.get("shape") == "disc":
                radius = max(radius, float(p["radius_km"]))
                continue
            d = np.linspace(0.0, p["length_km"] * 500.0, 11)[1:]
            for b in (p["strike"], p["strike"] + 180.0):
                la, lo = destination(lat0, lon0, b, d)
                lats += list(np.atleast_1d(la)); lons += list(np.atleast_1d(lo))
    return np.asarray(lats, dtype=float), np.asarray(lons, dtype=float), radius


def estimate(event: dict, eta_sites: list[dict], solution: dict | None) -> dict:
    """CONTRACT section 5 `impact_estimate` payload. See the module docstring."""
    src = source_model(event)
    internal = src.pop("_internal")
    m0, mw, _ = seismic_moment(event)
    planes_in = _usable_planes(event)
    if internal:
        p_reason = None
    elif mw is None:
        p_reason = "the earthquake size is not reported."
    elif not planes_in:
        p_reason = "no moment tensor, so the fault mechanism is unknown."
    elif _num(event.get("depth_km")) is None:
        p_reason = "the earthquake depth is not reported."
    else:
        p_reason = "the computed vertical seafloor movement is zero."
    lat0, lon0 = _num(event.get("latitude")), _num(event.get("longitude"))
    have_origin = lat0 is not None and lon0 is not None

    depth_m = source_water_depth_m(event, solution) if internal else None
    depth_used = depth_m if depth_m is not None else NOMINAL_OFFSHORE_DEPTH_M
    pts_lat, pts_lon, disc_radius = _rupture_points(event, mw)

    top_notes = ["Unofficial model estimate, not a forecast. Official NTWC and PTWC messages take "
                 "precedence; this module never issues, cancels or downgrades an alert.",
                 "Every amplitude is a range (low, central, high). The impact band is set by the high end."]
    if not have_origin:
        top_notes.append("Epicentre not reported: no distance, amplitude or band can be computed.")
    if mw is None:
        top_notes.append("Earthquake size not reported: no amplitude or band can be computed.")

    sites_out, nearest = [], None
    for s in eta_sites:
        notes: list[str] = []
        slat, slon = _num(s.get("shore_lat")), _num(s.get("shore_lon"))
        sheltered = s.get("water_class") == "sheltered"
        row = {"site_id": s.get("site_id"), "distance_km": None, "amplitude_m": None,
               "by_method": {"E": None, "P": None}, "band": None, "band_basis": BAND_BASIS,
               "local_source": False, "sheltered_water": bool(sheltered), "notes": notes}
        sites_out.append(row)
        if sheltered:
            notes.append("Sheltered inland water: amplitudes here are poorly constrained by this method. "
                         "Narrow passages, reflections and resonance are not modelled.")
        if not have_origin:
            notes.append("No estimate: the epicentre is not reported.")
            continue
        if slat is None or slon is None:
            notes.append("No estimate: the site has no shoreline point.")
            continue
        dist = float(haversine_m(lat0, lon0, slat, slon)) / 1000.0
        row["distance_km"] = round(dist, 1)
        rup = max(0.0, float(np.min(haversine_m(slat, slon, pts_lat, pts_lon))) / 1000.0 - disc_radius)
        nearest = rup if nearest is None else min(nearest, rup)
        if rup <= LOCAL_SOURCE_KM:
            row["local_source"] = True
            notes.append(f"Local source: the rupture is about {rup:.0f} km away (within {LOCAL_SOURCE_KM:.0f} km). "
                         f"A wave could arrive minutes after the shaking. {LOCAL_MESSAGE}")
        eta = _num(s.get("eta_minutes"))
        if eta is None:
            notes.append("No estimate: the travel-time model has no arrival time for this site, so no "
                         "amplitude or band is given.")
            continue
        if mw is None:
            notes.append("No estimate: the earthquake size is not reported.")
            continue

        r = max(dist, 1.0)
        h_path = path_mean_depth_m(r, eta)
        if h_path is not None and h_path < SHALLOW_PATH_M and not row["local_source"]:
            notes.append(f"The modelled path is mostly shallow water (mean depth about {_round_sig(h_path, 2):.0f} m "
                         f"from the travel time). Friction and shelf effects there are not modelled, so the "
                         f"range is likely too high.")
        e_c = abe_height_m(mw, r)
        e = band_triple(e_c / MIN_BAND_FACTOR, e_c, e_c * MIN_BAND_FACTOR)
        row["by_method"]["E"] = e
        if r <= abe_near_source_distance_km(mw):
            notes.append("Method E: inside the near-source distance, so its near-source limit applies.")

        p = None
        if internal:
            brg = bearing_deg(lat0, lon0, slat, slon)
            vals = [physical_amplitude_m(pl, r, brg, depth_used, h_path) for pl in internal["planes"]]
            lo_ratio = min(internal[k]["low"] / internal[k]["central"] for k in ("peak", "mean"))
            hi_ratio = max(internal[k]["high"] / internal[k]["central"] for k in ("peak", "mean"))
            p_c = max(vals)
            p = band_triple(min(vals) * lo_ratio, p_c, p_c * hi_ratio)
            row["by_method"]["P"] = p
        else:
            assert p_reason is not None  # p_reason is None only when `internal` is truthy (set above)
            notes.append("Method P not available: " + p_reason)

        got = [m for m in (e, p) if m is not None]
        central = math.exp(sum(math.log(m["central"]) for m in got) / len(got))
        env = band_triple(min(m["low"] for m in got), central, max(m["high"] for m in got))
        row["amplitude_m"] = env
        row["band"] = band_for(env["high"])
        if p is not None:
            setter = "E" if e["high"] >= p["high"] else "P"
            other = p if setter == "E" else e
            notes.append(f"High end set by method {setter}"
                         + (" (empirical; does not know the fault mechanism)" if setter == "E" else " (physical)")
                         + f". Method {'P' if setter == 'E' else 'E'} gives {other['low']} to {other['high']} m.")
        else:
            notes.append("Range from method E alone (empirical; does not know the fault mechanism).")

    assumptions = _assumptions(solution, depth_m, depth_used)
    if p_reason:
        assumptions.insert(0, "Not available for this event: " + p_reason)
    local_active = bool(nearest is not None and nearest <= LOCAL_SOURCE_KM)
    return {
        "event_id": event.get("event_id"),
        "label": LABEL,
        "data_as_of": event.get("updated"),
        "methods": {"E": dict(METHOD_E),
                    "P": {"label": METHOD_P_LABEL, "assumptions": assumptions,
                          "references": list(METHOD_P_REFERENCES)}},
        "thresholds": dict(THRESHOLDS),
        "source": src,
        "sites": sites_out,
        "local_source": {"active": local_active,
                         "nearest_site_km": None if nearest is None else round(nearest, 1),
                         "message": LOCAL_MESSAGE},
        "notes": top_notes,
    }


def main() -> None:
    """Run the estimate for the recorded fixture event and write out/impact_estimate.json."""
    from .. import paths
    from ..pipeline import eta_run, events

    event = events.event_from_fixture()
    sites_file = paths.OUT / "eta_sites.geojson"
    sites = [f["properties"] for f in json.loads(sites_file.read_text(encoding="utf-8"))["features"]]
    sol = eta_run.solve_event(event)
    out = estimate(event, sites, sol)
    path = paths.OUT / "impact_estimate.json"
    path.write_text(json.dumps(out, indent=1), encoding="utf-8")
    bands = {}
    for r in out["sites"]:
        bands[r["band"]] = bands.get(r["band"], 0) + 1
    print(f"wrote {path}: {len(out['sites'])} sites, bands {bands}")
    print(f"  {LABEL}")
    print(f"  largest vertical seafloor movement, range (m): {out['source']['source_amplitude_m']}")
    print(f"  mechanism efficiency, range: {out['source']['mechanism_efficiency']}")


if __name__ == "__main__":
    main()
