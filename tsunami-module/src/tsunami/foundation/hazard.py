"""Official hazard-zone context layer (SPEC 3.3).

Only official published polygons are shown, each labeled with its publisher and
scenario. They are a context layer and are never presented as the expected
inundation for a live event. This module computes no inundation extents.

Loaded so far:
  Oregon: DOGAMI tsunami evacuation zones (Open-File Report O-13-19), the
          DISTANT zone (AKMax scenario), which is the relevant one for a distant
          Alaska source. Polygons are generalized by the server for display.
Not loaded:
  Washington: the Washington Geological Survey map service asks for a token and
          the bulk download is about 2.2 GB. Waiting on the operator.

Run:  python -m tsunami.foundation.hazard [--download]
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import shapely
from shapely.geometry import shape

from .. import paths

HAZARD = paths.CACHE / "hazard"
RAW_DOGAMI = HAZARD / "dogami_distant_raw.geojson"
ZONES = HAZARD / "hazard_zones.geojson"
SITE_FLAGS = HAZARD / "site_hazard_flags.json"
DOGAMI_QUERY = ("https://services8.arcgis.com/8PAo5HGmvRMlF2eU/arcgis/rest/services/"
                "DOGAMI_Tsunami_Evacuation_Zones_2013/FeatureServer/0/query")
DOGAMI_PARAMS = {"where": "Type='Distant Tsunami Evacuation Zone'", "outFields": "Id,Location,Type",
                 "outSR": "4326", "maxAllowableOffset": "0.0004", "geometryPrecision": "5", "f": "geojson"}
NOT_EXPECTED = "Official published hazard zone for a scenario. Not the expected inundation for this event."
TOUCH_TOLERANCE_DEG = 0.0015   # about 150 m: both layers are generalized, so lean towards "intersects"


def download() -> None:
    import httpx
    HAZARD.mkdir(parents=True, exist_ok=True)
    r = httpx.get(DOGAMI_QUERY, params=DOGAMI_PARAMS, timeout=120,
                  headers={"User-Agent": "ATNI-SHIELD-tsunami-module/0.1"})
    r.raise_for_status()
    RAW_DOGAMI.write_bytes(r.content)


def build() -> dict:
    raw = json.loads(RAW_DOGAMI.read_text(encoding="utf-8"))
    retrieved = datetime.fromtimestamp(RAW_DOGAMI.stat().st_mtime, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    feats, geoms = [], []
    for f in raw["features"]:
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        geoms.append(g)
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
            "publisher": "Oregon Department of Geology and Mineral Industries (DOGAMI)",
            "zone": "Distant tsunami evacuation zone",
            "scenario": "AKMax: maximum-considered distant tsunami from an Alaska source",
            "model_area": f["properties"].get("Location"),
            "citation": "DOGAMI Open-File Report O-13-19, tsunami evacuation zones",
            "source_url": DOGAMI_QUERY, "retrieved_at": retrieved,
            "generalized": "simplified by the map service to about 40 m for display",
            "label": NOT_EXPECTED, "state": "OR"}})
    fc = {"type": "FeatureCollection",
          "metadata": {"note": NOT_EXPECTED,
                       "coverage": {"OR": "DOGAMI distant (AKMax) evacuation zone",
                                    "WA": "not loaded: map service needs a token; bulk download is about 2.2 GB",
                                    "CA": "not loaded", "AK": "not loaded", "BC": "not loaded"}},
          "features": feats}
    ZONES.write_text(json.dumps(fc), encoding="utf-8")

    union = shapely.unary_union(geoms).buffer(TOUCH_TOLERANCE_DEG)
    areas = json.loads((paths.SITES / "tribal_site_areas.geojson").read_text(encoding="utf-8"))
    sites = json.loads(paths.SITES_GEOJSON.read_text(encoding="utf-8"))
    state_of = {f["properties"]["site_id"]: f["properties"].get("state") for f in sites["features"]}
    flags = {}
    for f in areas["features"]:
        sid = f["properties"]["site_id"]
        if state_of.get(sid) != "OR":
            continue   # no official zone layer loaded for this state: the flag stays null
        g = shape(f["geometry"])
        if not g.is_valid:
            g = shapely.make_valid(g)
        hit = bool(g.intersects(union))
        flags[sid] = {"low_lying": hit,
                      "low_lying_note": ("intersects" if hit else "does not intersect")
                      + " the DOGAMI distant-tsunami evacuation zone (AKMax scenario; generalized polygons)"}
    SITE_FLAGS.write_text(json.dumps(flags, indent=1), encoding="utf-8")
    return {"zones": len(feats), "sites_flagged": sum(v["low_lying"] for v in flags.values()),
            "sites_evaluated": len(flags)}


def load_site_flags() -> dict:
    try:
        return json.loads(SITE_FLAGS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--download", action="store_true")
    a = ap.parse_args()
    if a.download or not RAW_DOGAMI.exists():
        download()
    print(build())
