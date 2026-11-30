"""Local HTTP API and UI server (docs/CONTRACT.md section 7).

One process: a background poller keeps the event, the official status and the
observations fresh, reruns the model when the earthquake record changes, and
the HTTP side serves the assembled payloads and the files in web/.

Binds to 127.0.0.1 only. Nothing is sent anywhere; the only outbound traffic is
the ingest adapters' GET requests to the public sources.
"""
from __future__ import annotations

import json
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

from .. import paths
from . import assemble, precedence

BULLETIN_POLL_S = 60
GAUGE_POLL_S = 120
EVENT_POLL_S = 300
EMPTY_FC = {"type": "FeatureCollection", "features": []}

# model_status (docs/CONTRACT.md section 7c). The wording matches web/lib/status.js.
MODEL_OK = "ok"
MODEL_OUT_OF_DOMAIN = "out_of_domain"
MODEL_FAILED = "failed"
OUT_OF_DOMAIN_REASON = "No model for this earthquake: it is outside the modelled area (160E-115W, 30N-66N)."
ETA_NOTE_OUT_OF_DOMAIN = "no model for this earthquake: outside the modelled area"
ETA_NOTE_FAILED = "no model for this earthquake: the model run failed"


def _now() -> datetime:
    return datetime.now(timezone.utc)


class Hub:
    """Holds the current payloads. All writes go through the lock."""

    def __init__(self, *, mode: str = "live", fixture: str = "2026-11-30_rat_islands",
                 event_id: str | None = None, log=print):
        from ..ingest.cache import Cache
        self.mode = mode
        self.fixture = fixture
        self.pinned_event_id = event_id
        self.log = log
        self.lock = threading.RLock()
        self.cache = Cache(paths.LIVE, replay=(mode == "replay"))
        self.event: dict | None = None
        self.official: dict | None = None
        self.observations: dict | None = None
        self.coastal: dict | None = None        # official NWS coastal flood / high surf / storm surge alerts
        self.coastal_zones: dict | None = None  # NWS zone outlines of those alerts (geometry only)
        self.impact: dict | None = None
        self.eta: dict | None = None            # result of pipeline.eta_run.run
        self.site_zones: dict = {}
        self.official_by_code: dict = {}        # newest status seen for each warning-centre event code
        self.quake_by_code: dict = {}           # earthquake parameters last stated in each message series
        self.model_key: str | None = None
        self.model_error: str | None = None
        # A failed run's full "Type: message". Never served or exported (the message can name a
        # file path): only the log and the publish build summary carry it.
        self.model_error_detail: str | None = None
        # "ok", "out_of_domain" or "failed" for the open earthquake; None while no model has run.
        self.model_status: str | None = None
        self.isochrones = EMPTY_FC
        self.source = EMPTY_FC
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ---- model -------------------------------------------------------------

    @staticmethod
    def _model_key(event: dict | None) -> str | None:
        if not event:
            return None
        keys = ("event_id", "origin_time", "latitude", "longitude", "depth_km", "magnitude", "moment_tensor")
        return json.dumps({k: event.get(k) for k in keys}, sort_keys=True, default=str)

    def recompute_model(self, force: bool = False) -> None:
        """Rerun travel time and impact when the earthquake record has changed."""
        event = self.event
        key = self._model_key(event)
        if event is None or (key == self.model_key and not force):
            return
        from ..pipeline import eta_run
        try:
            eta = eta_run.run(event, log=self.log)
            impact = None
            try:
                from ..physics import impact as impact_mod
                impact = impact_mod.estimate(event, eta["rows"], eta["solution"])
                (paths.OUT / "impact_estimate.json").write_text(json.dumps(impact, indent=1), encoding="utf-8")
            except Exception as exc:   # the ETA table must survive an impact failure
                self.log(f"impact estimate failed: {exc!r}")
                self.model_error = f"impact estimate failed: {exc}"
            eta.pop("solution", None)  # free the grids
            iso = assemble.read_json(paths.OUT / "isochrones.geojson", EMPTY_FC)
            src = assemble.read_json(paths.OUT / "source.geojson", EMPTY_FC)
            with self.lock:
                self.eta, self.impact, self.isochrones, self.source = eta, impact, iso, src
                self.model_key = key
                self.model_status = MODEL_OK     # an impact-only failure stays "ok" with its model_error
                self.model_error_detail = None
                if impact is not None:
                    self.model_error = None
        except eta_run.ModelDomainError as exc:
            # Not a fault: the earthquake is outside the grids. Publish official status with no model
            # (owner decision D01). Remember the key so the same record is not rerun every poll.
            self.log(f"no model for this earthquake: outside the model grids ({exc})")
            with self.lock:
                self._clear_model()
                self.model_key = key
                self.model_status = MODEL_OUT_OF_DOMAIN
                self.model_error = OUT_OF_DOMAIN_REASON
                self.model_error_detail = None
        except Exception as exc:
            # Unexpected failure (owner decision D03): publish marked "model run failed" and never
            # reuse an earlier result. The traceback stays in the log. model_key is cleared (the Hub now
            # holds no result that key could describe), so the next poll retries even for a reverted record.
            self.log("model run failed:\n" + traceback.format_exc())
            with self.lock:
                self._clear_model()
                self.model_key = None
                self.model_status = MODEL_FAILED
                # Public: the exception type only; the page itself says "The model run failed".
                self.model_error = type(exc).__name__
                self.model_error_detail = f"{type(exc).__name__}: {exc}"

    def _clear_model(self) -> None:
        """Drop every model payload, so no earlier run or other earthquake can be served. Caller holds the lock."""
        self.eta = None
        self.impact = None
        self.isochrones = EMPTY_FC
        self.source = EMPTY_FC

    # ---- ingest ------------------------------------------------------------

    def load_replay(self) -> None:
        from ..ingest import replay
        self._seed_official_history()
        bundle = replay.load_fixture_bundle(self.fixture)
        with self.lock:
            self.event = bundle.get("event")
            self.official = bundle.get("official_status")
            self.observations = bundle.get("observations")
            self._remember(self.official)
        self._load_site_zones()
        self.recompute_model()

    def _load_site_zones(self) -> None:
        try:
            from ..ingest import nws
            fc = assemble.read_json(paths.SITES_GEOJSON, EMPTY_FC)
            sites = [{"site_id": f["properties"]["site_id"], "shore_lat": f["geometry"]["coordinates"][1],
                      "shore_lon": f["geometry"]["coordinates"][0],
                      "country": f["properties"].get("country")} for f in fc["features"]]
            zones = nws.site_zones(sites, cache=self.cache)
            with self.lock:
                self.site_zones = zones or {}
        except Exception as exc:
            self.log(f"site zone lookup unavailable: {exc!r}")

    def poll_event(self) -> None:
        from ..ingest import usgs
        try:
            event_id = self.pinned_event_id or (self.event or {}).get("event_id")
            if event_id is None:
                found = usgs.detect_events(cache=self.cache)
                if found:
                    found.sort(key=lambda e: e.get("origin_time") or "", reverse=True)
                    event_id = found[0].get("event_id")
            if event_id is None:
                return
            ev = usgs.fetch_event(event_id, cache=self.cache)
            if ev and ev.get("latitude") is not None and ev.get("magnitude") is not None:
                with self.lock:
                    self.event = ev
            self.recompute_model()
        except Exception as exc:
            self.log(f"event poll failed: {exc!r}")

    def poll_official(self) -> None:
        from ..ingest import ntwc
        try:
            st = ntwc.fetch_official_status(cache=self.cache)
            with self.lock:
                self.official = st
                self._remember(st)
        except Exception as exc:
            self.log(f"bulletin poll failed: {exc!r}")
        self.poll_coastal()

    def poll_coastal(self) -> None:
        """Other official coastal hazards, on the bulletin's schedule. Shown beside, never merged into, the tsunami status."""
        from ..ingest import nws
        try:
            got = nws.fetch_active_coastal_alerts(cache=self.cache)
            with self.lock:
                self.coastal = got
        except Exception as exc:
            self.log(f"coastal alert poll failed: {exc!r}")
        # The official outline of every NWS zone those alerts name, for the map.
        try:
            shapes = nws.coastal_zone_shapes(self.coastal, cache=self.cache)
            with self.lock:
                self.coastal_zones = shapes
        except Exception as exc:
            self.log(f"coastal zone outlines failed: {exc!r}")

    def _remember(self, st: dict | None) -> None:
        code = (st or {}).get("event_code")
        if not code or st.get("status") == "unavailable":
            return
        quake = st.get("earthquake") or {}
        if quake.get("latitude") is not None and quake.get("longitude") is not None:
            self.quake_by_code[code] = quake      # later messages of a series may omit the parameters
        self.official_by_code[code] = st

    def _official_series(self) -> dict:
        """Newest status per event code, each carrying the earthquake its series last stated."""
        out = {}
        for code, st in self.official_by_code.items():
            quake = st.get("earthquake") or {}
            if quake.get("latitude") is None and code in self.quake_by_code:
                st = {**st, "earthquake": self.quake_by_code[code]}
            out[code] = st
        return out

    def _seed_official_history(self) -> None:
        """Read the recorded message series so an earlier event's last message is known at start."""
        try:
            from ..ingest import replay
            from ..ingest import ntwc
            numbers = replay.recorded_messages(self.fixture)
            for path in sorted(replay.bundle_dir(self.fixture).glob("ntwc_msg_*_*.txt")):
                parsed = ntwc.parse_bulletin(path.read_text(encoding="utf-8", errors="replace"))
                code = parsed.get("event_code") or path.stem.split("_")[2]   # ntwc_msg_<code>_<number>
                with self.lock:           # learn which earthquake each recorded series is about
                    self._remember({**parsed, "event_code": code, "status": parsed.get("status") or "ok"})
            if numbers:      # then keep the full record of the last message in the series
                st = replay.load_fixture_bundle(self.fixture, message_number=max(numbers)).get("official_status")
                with self.lock:
                    self._remember(st)
        except Exception as exc:
            self.log(f"recorded bulletin history unavailable: {exc!r}")

    def poll_observations(self) -> None:
        from ..ingest import observations
        try:
            origin = (self.event or {}).get("origin_time")
            obs = observations.fetch_observations(origin, cache=self.cache)
            with self.lock:
                self.observations = obs
        except Exception as exc:
            self.log(f"observation poll failed: {exc!r}")

    def _run(self) -> None:
        last = {"event": 0.0, "official": 0.0, "obs": 0.0}
        zones_done = False
        while not self._stop.is_set():
            t = time.monotonic()
            if t - last["official"] >= BULLETIN_POLL_S:
                last["official"] = t
                self.poll_official()
            if t - last["event"] >= EVENT_POLL_S:
                last["event"] = t
                self.poll_event()
            if t - last["obs"] >= GAUGE_POLL_S:
                last["obs"] = t
                self.poll_observations()
            if not zones_done:
                zones_done = True
                self._load_site_zones()
            self._stop.wait(5.0)

    def start(self) -> None:
        if self.mode == "replay":
            self.load_replay()
            return
        self._seed_official_history()
        self.poll_official()          # the official status is on screen before anything else
        self._thread = threading.Thread(target=self._run, name="tsunami-poller", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    # ---- payloads ----------------------------------------------------------

    def sites_payload(self) -> dict:
        with self.lock:
            eta, official, impact, zones = self.eta, self.official, self.impact, dict(self.site_zones)
            event, status = self.event, self.model_status
        if eta is not None:
            eta_fc = eta["sites_fc"]
        else:   # no event yet, or no model for this one: show the site layer with no ETA
            if event is None:
                note = "no open event"
            elif status == MODEL_OUT_OF_DOMAIN:
                note = ETA_NOTE_OUT_OF_DOMAIN
            elif status == MODEL_FAILED:
                note = ETA_NOTE_FAILED
            else:
                note = "no open event"   # unchanged wording while the first run is pending
            base = assemble.read_json(paths.SITES_GEOJSON, EMPTY_FC)
            feats = []
            for f in base["features"]:
                lon, lat = f["geometry"]["coordinates"]
                p = {**f["properties"], "eta_minutes": None, "eta_uncertainty_minutes": None, "eta_utc": None,
                     "eta_earliest_utc": None, "eta_latest_utc": None, "eta_local": None,
                     "eta_note": note, "shore_lat": lat, "shore_lon": lon,
                     "label": precedence.UNOFFICIAL_LABEL}
                feats.append({"type": "Feature", "id": p["site_id"], "properties": p, "geometry": f["geometry"]})
            eta_fc = {"type": "FeatureCollection", "metadata": {}, "features": feats}
        return assemble.build_sites(eta_fc, official, impact, zones)

    def state_payload(self) -> dict:
        sites_fc = self.sites_payload()
        with self.lock:
            st = assemble.build_state(mode=self.mode, event=self.event, official=self.official,
                                      observations=self.observations, impact=self.impact, sites_fc=sites_fc,
                                      validation=(self.eta or {}).get("validation"), now=_now(),
                                      official_by_code=self._official_series())
            st["model_error"] = self.model_error
            st["model_status"] = self.model_status   # export_static writes this same payload
            st["coastal_alerts"] = self.coastal
        return st

    def observations_payload(self) -> dict:
        with self.lock:
            return self.observations or {"stations": []}

    def coastal_zones_payload(self) -> dict:
        with self.lock:
            return self.coastal_zones or {"type": "FeatureCollection", "tier": "T0", "missing": [], "features": []}


def create_app(hub: Hub):
    from fastapi import FastAPI, HTTPException
    from fastapi.responses import FileResponse, JSONResponse
    from fastapi.staticfiles import StaticFiles

    app = FastAPI(title="ATNI-SHIELD tsunami module", docs_url=None, redoc_url=None)

    @app.middleware("http")
    async def revalidate(request, call_next):
        # Page files change between versions; a browser must check before reusing a copy,
        # so nobody watching an event keeps running yesterday's page code.
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "no-cache")
        return response
    static_cache: dict[str, dict] = {}
    headers = {"Cache-Control": "no-store"}

    def cached(name: str, build):
        if name not in static_cache:
            static_cache[name] = build()
        return static_cache[name]

    @app.get("/api/health")
    def health():
        return {"ok": True, "mode": hub.mode}

    @app.get("/api/state")
    def state():
        return JSONResponse(hub.state_payload(), headers=headers)

    @app.get("/api/sites")
    def sites():
        return JSONResponse(hub.sites_payload(), headers=headers)

    @app.get("/api/isochrones")
    def isochrones():
        return JSONResponse(hub.isochrones, headers=headers)

    @app.get("/api/source")
    def source():
        return JSONResponse(hub.source, headers=headers)

    @app.get("/api/observations")
    def observations():
        return JSONResponse(hub.observations_payload(), headers=headers)

    @app.get("/api/coastal_zones")
    def coastal_zones():
        return JSONResponse(hub.coastal_zones_payload(), headers=headers)

    @app.get("/api/site_areas")
    def site_areas():
        return cached("site_areas", lambda: assemble.read_json(paths.SITES / "tribal_site_areas.geojson", EMPTY_FC))

    @app.get("/api/land")
    def land():
        return cached("land", lambda: assemble.land_geojson("10m", digits=3))

    @app.get("/api/hazard_zones")
    def hazard_zones():
        return cached("hazard", lambda: assemble.read_json(paths.CACHE / "hazard" / "hazard_zones.geojson", EMPTY_FC))

    @app.get("/api/basemap")
    def basemap():
        return cached("basemap", lambda: assemble.read_json(
            paths.BASEMAP / "basemap.json",
            {"land": "land", "bathymetry": [], "attribution": "NOAA NCEI ETOPO 2022; Natural Earth"}))

    @app.get("/api/basemap/{name}")
    def basemap_file(name: str):
        path = (paths.BASEMAP / name).resolve()
        if path.parent != paths.BASEMAP.resolve() or path.suffix != ".png" or not path.exists():
            raise HTTPException(status_code=404)
        return FileResponse(path, media_type="image/png")

    if paths.WEB.exists():
        app.mount("/", StaticFiles(directory=str(paths.WEB), html=True), name="web")
    return app


def export_static(hub: Hub, out_dir: Path) -> list[Path]:
    """Write every API payload as <name>.json, for the UI's static mode and for tests."""
    out_dir.mkdir(parents=True, exist_ok=True)
    payloads = {
        "state": hub.state_payload(), "sites": hub.sites_payload(), "isochrones": hub.isochrones,
        "source": hub.source, "observations": hub.observations_payload(),
        "coastal_zones": hub.coastal_zones_payload(),
        "site_areas": assemble.read_json(paths.SITES / "tribal_site_areas.geojson", EMPTY_FC),
        "land": assemble.land_geojson("50m"),
        "hazard_zones": assemble.read_json(paths.CACHE / "hazard" / "hazard_zones.geojson", EMPTY_FC),
        "basemap": {"land": "land", "bathymetry": [], "attribution": "NOAA NCEI ETOPO 2022; Natural Earth"},
    }
    # Shaded-depth images travel with the payloads; their urls are relative to the data folder.
    meta = assemble.read_json(paths.BASEMAP / "basemap.json", None)
    if meta and meta.get("bathymetry"):
        import shutil
        (out_dir / "basemap").mkdir(parents=True, exist_ok=True)
        for im in meta["bathymetry"]:
            name = Path(im["url"]).name
            shutil.copyfile(paths.BASEMAP / name, out_dir / "basemap" / name)
        payloads["basemap"] = meta
    written = []
    for name, obj in payloads.items():
        path = out_dir / f"{name}.json"
        path.write_text(json.dumps(obj), encoding="utf-8")
        written.append(path)
    return written


def serve(*, mode: str = "live", fixture: str = "2026-11-30_rat_islands", event_id: str | None = None,
          host: str = "127.0.0.1", port: int = 8787) -> None:
    import uvicorn
    hub = Hub(mode=mode, fixture=fixture, event_id=event_id)
    print(f"starting in {mode} mode; the model run takes about 30 seconds"
          + (" and finishes before the map address is printed" if mode == "replay"
             else "; arrival times appear on the map when it finishes"))
    hub.start()
    print(f"map: http://{host}:{port}/   (Ctrl+C to stop)")
    try:
        uvicorn.run(create_app(hub), host=host, port=port, log_level="warning")
    finally:
        hub.stop()
