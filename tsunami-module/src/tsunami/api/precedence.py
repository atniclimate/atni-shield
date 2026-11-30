"""The precedence rule (the module's first rule: official status wins), applied in one place.

Official status wins: NTWC or PTWC bulletin, then instrument observations, then
this module's model. The module never shows an alert level lower than the
current official one. When the model estimate is higher than official, both are
shown side by side and the model one is labeled unofficial. The model never
issues, cancels, or downgrades an alert.

Nothing outside this file decides which level a site is shown at.
"""
from __future__ import annotations

UNOFFICIAL_LABEL = "UNOFFICIAL MODEL ESTIMATE - verify with tsunami.gov"

# Ordered low to high. under_evaluation and not_reported carry no rank.
RANK = {"no_threat": 0, "information": 1, "watch": 2, "advisory": 3, "warning": 4}
UNRANKED = ("under_evaluation", "not_reported")
# For comparing the model with official status: "no_threat" and "information" both mean that
# no alert level is reached, so a model band of "information" (high end under the advisory
# threshold) beside an official "no tsunami threat" is agreement, not a disagreement.
ALERT_RANK = {"no_threat": 0, "information": 0, "watch": 1, "advisory": 2, "warning": 3}
MODEL_BANDS = ("information", "advisory", "warning")


def rank(level: str | None) -> int | None:
    return RANK.get(level) if level else None


def highest(levels) -> str | None:
    """Highest ranked level in an iterable, or None when none has a rank."""
    best = None
    for lv in levels:
        r = rank(lv)
        if r is not None and (best is None or r > RANK[best]):
            best = lv
    return best


def official_level_for_site(state: str | None, official: dict | None, zone: str | None = None):
    """Return (level, basis) for a site. Never lower than what the bulletin could mean.

    Order of evidence:
      1. The site's NWS forecast zone is under an alert in `official["zones"]`.
      2. The state-level reading of the bulletin's alert areas (`region_levels`),
         which is the highest level of any alert area naming that state. It can
         show a level that covers only part of a state; it cannot show a lower one.
      3. The bulletin's statement about everywhere else.
      4. Otherwise "not_reported".
    A zone that is NOT under an alert does not lower a site below the state-level
    reading: only the bulletin text can say that an area is clear.
    """
    if not official or official.get("status") == "unavailable":
        return "not_reported", "not_reported"
    candidates = []
    zones = official.get("zones") or {}
    if zone and zone in zones:
        candidates.append((zones[zone], "nws_zone"))
    region = (official.get("region_levels") or {}).get(state or "")
    if region:
        named = any((state or "") in (a.get("states") or []) for a in official.get("areas") or [])
        candidates.append((region, "state_text" if named else "elsewhere_statement"))
    if not candidates:
        elsewhere = official.get("elsewhere") or {}
        if elsewhere.get("level"):
            return elsewhere["level"], "elsewhere_statement"
        return "not_reported", "not_reported"
    ranked = [c for c in candidates if rank(c[0]) is not None]
    if ranked:
        return max(ranked, key=lambda c: RANK[c[0]])
    return candidates[0]


def relation(official_level: str | None, model_band: str | None) -> str:
    if model_band not in MODEL_BANDS:
        return "no_model"
    if rank(official_level) is None:
        return "no_official"
    ro, rm = ALERT_RANK[official_level], ALERT_RANK[model_band]
    return "model_higher" if rm > ro else "model_lower" if rm < ro else "same"


def display_level(official_level: str | None, model_band: str | None) -> str:
    """The level a site is coloured by.

    Always the official level when it has a rank. The model band only fills in
    when the official level is under_evaluation or not_reported, and the UI then
    labels it unofficial. A model band can never replace or lower an official level.
    """
    if rank(official_level) is not None:
        return official_level
    if model_band in MODEL_BANDS:
        return model_band
    return official_level or "not_reported"


def apply(site: dict, official: dict | None, impact_site: dict | None, zone: str | None = None) -> dict:
    """Fields added to a site view by the precedence rule."""
    level, basis = official_level_for_site(site.get("state"), official, zone)
    band = (impact_site or {}).get("band")
    if band not in MODEL_BANDS:
        band = None
    return {"official_level": level, "official_basis": basis, "model_band": band,
            "relation": relation(level, band), "display_level": display_level(level, band)}
