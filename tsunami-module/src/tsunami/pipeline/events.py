"""Event records in the docs/CONTRACT.md `event` shape."""
from __future__ import annotations

import json
from pathlib import Path

from .. import paths

DEFAULT_FIXTURE = paths.FIXTURES / "event_2026-11-30_rat_islands.json"


def event_from_fixture(path: Path = DEFAULT_FIXTURE) -> dict:
    """Build a contract `event` from a recorded fixture. Nothing is filled in that the record lacks."""
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    u = raw["usgs"]
    mt = u.get("moment_tensor")
    planes = []
    if mt:
        for key in ("nodal_plane_1", "nodal_plane_2"):
            if mt.get(key):
                planes.append({k: mt[key].get(k) for k in ("strike", "dip", "rake")})
    return {
        "event_id": u["event_id"],
        "source": "usgs",
        "source_url": u.get("source_url"),
        "retrieved_at": u.get("retrieved_at_utc"),
        "origin_time": u.get("origin_time_utc"),
        "updated": u.get("updated_utc"),
        "latitude": u["latitude"],
        "longitude": u["longitude"],
        "depth_km": u.get("depth_km"),
        "magnitude": u["magnitude"],
        "magnitude_type": u.get("magnitude_type"),
        "place": u.get("place"),
        "tsunami_flag": u.get("tsunami_flag"),
        "review_status": u.get("status"),
        "moment_tensor": None if not mt else {
            "scalar_moment_nm": mt.get("scalar_moment_nm"),
            "percent_double_couple": mt.get("percent_double_couple"),
            "nodal_planes": planes,
            "evaluation": mt.get("evaluation"),
        },
        "replay": True,
        "fixture": Path(path).name,
    }
