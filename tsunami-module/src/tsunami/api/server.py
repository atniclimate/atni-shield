"""Local HTTP API and UI server (docs/CONTRACT.md section 7).

One process: a background poller keeps the event, the official status and the
observations fresh, reruns the model when the earthquake record changes, and
the HTTP side serves the assembled payloads and the files in web/.

Binds to 127.0.0.1 only. Nothing is sent anywhere; the only outbound traffic is
the ingest adapters' GET requests to the public sources.
"""
from __future__ import annotations

import json
import re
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
                 event_id: str | None = None, log=print, previous_data_url: str | None = None):
        from ..ingest.cache import Cache
        self.mode = mode
        self.fixture = fixture
        self.pinned_event_id = event_id
        self.log = log
        # Where the previous published copy's data folder lives (publish build), or None on a
        # local server, where the ledger held in memory is the previous one.
        self.previous_data_url = previous_data_url
        # The official ledger (api/series.py): every NTWC message series still in force, carried
        # from one build to the next. None until the first official poll (or replay load).
        self.ledger: dict | None = None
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
        self._replay_ledger(self.official)
        self._load_site_zones()
        self.recompute_model()

    def _replay_ledger(self, official: dict | None) -> None:
        """The official ledger from the bundle's recorded message files. No network.

        The bundle records message texts (ntwc_msg_<code>_<n>.txt with source_url and
        retrieved_at) and no CAP document, so nothing in it is an identified series: the texts
        up to the message being replayed are list readings of this load, one group per recorded
        tsunami.gov folder code, built from scratch every time. The history state is
        "rebuilt": no previous copy, every recorded message read.
        """
        from ..ingest import ntwc_history, replay
        from ..ingest.cache import Cache
        from . import series
        try:
            folder = replay.bundle_dir(self.fixture)
            cache = Cache(folder, replay=True, replay_dirs=[])
            code_now = (official or {}).get("event_code")
            number_now = (official or {}).get("message_number")
            groups = {}
            for path in sorted(folder.glob("ntwc_msg_*_*.txt")):
                parts = path.stem.split("_")          # ntwc_msg_<code>_<number>
                if len(parts) != 4 or not parts[3].isdigit():
                    continue
                code, number = parts[2].lower(), int(parts[3])
                if isinstance(number_now, int) and code == (code_now or "").lower() and number > number_now:
                    continue                          # not yet issued at the message replayed
                entry = cache.load(path.name)
                if entry is None:
                    continue
                rec = ntwc_history.record_from_text(entry.text, source_url=entry.source_url,
                                                    retrieved_at=entry.retrieved_at, route="replay")
                if rec is not None:
                    groups.setdefault(code, []).append(rec)
            read = {"status": "read", "error": None}
            sources = {"previous_ledger": {"status": "missing", "error": None},
                       "previous_state": {"status": "not_needed", "error": None},
                       "nws_tsu": read, "nws_tib": read, "newest": read}
            ledger = series.build(previous_ledger=None, previous_state=None, records=[], sources=sources,
                                  zones=(official or {}).get("zones"), built_at=assemble._iso(_now()),
                                  list_groups=[groups[code] for code in sorted(groups)])
            ledger["history"]["reason"] = ("Replay: rebuilt from the %d recorded message files of bundle %s."
                                           % (sum(len(g) for g in groups.values()), self.fixture))
        except Exception:
            self.log("replay ledger unavailable:\n" + traceback.format_exc())
            return
        with self.lock:
            self.ledger = ledger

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
        st = None
        try:
            st = ntwc.fetch_official_status(cache=self.cache)
            with self.lock:
                self.official = st
                self._remember(st)
        except Exception as exc:
            self.log(f"bulletin poll failed: {exc!r}")
        self.update_ledger(st)
        self.poll_coastal()

    def update_ledger(self, official: dict | None) -> None:
        """Read the message history and rebuild the official ledger (S1; api/series.py).

        The previous ledger is the published copy's (previous_data_url) or, on a local server,
        the one held in memory. A series ends only by its own cancellation or final message,
        never by the clock or the model, and a level falls only when every basis it stood on is
        explained at this build. A failure here is logged and the ledger is still built, from
        what is held, with every source "failed": missing history never stops a build.
        """
        from ..ingest import ntwc_history
        from . import series
        with self.lock:
            held = self.ledger
        zones = (official or {}).get("zones")
        built_at = assemble._iso(_now())
        try:
            got = ntwc_history.fetch_history(cache=self.cache, previous_url=self.previous_data_url,
                                             held=held, official=official)
            ledger = series.build(previous_ledger=got.get("previous_ledger"),
                                  previous_state=got.get("previous_state"), records=got.get("records") or [],
                                  sources=got.get("sources"), zones=zones, built_at=built_at,
                                  list_groups=got.get("list_groups"), series_read=got.get("series_read"),
                                  products=got.get("products"))
        except Exception as exc:
            self.log("official ledger: history step failed:\n" + traceback.format_exc())
            error = "ledger step stopped: %s" % type(exc).__name__
            failed = {k: {"status": "failed", "error": error} for k in ntwc_history.SOURCE_KEYS}
            try:
                ledger = series.build(previous_ledger=held, previous_state=None, records=[], sources=failed,
                                      zones=zones, built_at=built_at,
                                      products=held.get("products") if isinstance(held, dict) else None)
            except Exception:
                self.log("official ledger not rebuilt; the one held is kept:\n" + traceback.format_exc())
                return
        with self.lock:
            self.ledger = ledger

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
        if st is None or not code or st.get("status") == "unavailable":   # st None gave code None: same return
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

    def _official_view(self):
        """(official, ledger levels) as served: the newest message raised to the official ledger.

        With no ledger yet: the newest message as it is and None. With one: series.raise_official
        (the newest message, every field as issued, its region levels and max_level raised to the
        ledger's, the message's own values under "as_issued") and the ledger's READING per region.
        Caller holds the lock.
        """
        if self.ledger is None:
            return self.official, None
        from . import series
        blank = None
        if self.official is None:
            from ..ingest import ntwc
            blank = ntwc._blank_status()
        raised = series.raise_official(self.official, self.ledger, blank=blank)
        own = self.official.get("region_levels") if isinstance(self.official, dict) else None
        if isinstance(raised, dict) and isinstance(own, dict) and isinstance(raised.get("region_levels"), dict):
            # A region the message did not list and the ledger did not raise stays unlisted, as issued.
            for region in [r for r, lv in raised["region_levels"].items() if r not in own and lv == "not_reported"]:
                del raised["region_levels"][region]
        return raised, self.ledger.get("levels")

    def sites_payload(self) -> dict:
        with self.lock:
            official, ledger_levels = self._official_view()
            eta, impact, zones = self.eta, self.impact, dict(self.site_zones)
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
            from ..pipeline import eta_run   # lazy, as in recompute_model: heavy imports
            feats = []
            for f in base["features"]:
                lon, lat = f["geometry"]["coordinates"]
                p = {**f["properties"], "eta_minutes": None, "eta_uncertainty_minutes": None, "eta_utc": None,
                     "eta_earliest_utc": None, "eta_latest_utc": None, "eta_local": None,
                     **{k: None for k in eta_run.RANGE_KEYS},
                     "eta_note": note, "shore_lat": lat, "shore_lon": lon,
                     "label": precedence.UNOFFICIAL_LABEL}
                feats.append({"type": "Feature", "id": p["site_id"], "properties": p, "geometry": f["geometry"]})
            eta_fc = {"type": "FeatureCollection", "metadata": {}, "features": feats}
        return assemble.build_sites(eta_fc, official, impact, zones, ledger_levels)

    def state_payload(self) -> dict:
        sites_fc = self.sites_payload()
        with self.lock:
            official, ledger_levels = self._official_view()
            st = assemble.build_state(mode=self.mode, event=self.event, official=official,
                                      observations=self.observations, impact=self.impact, sites_fc=sites_fc,
                                      validation=(self.eta or {}).get("validation"), now=_now(),
                                      official_by_code=self._official_series(), ledger_levels=ledger_levels)
            st["model_error"] = self.model_error
            st["model_status"] = self.model_status   # export_static writes this same payload
            # How much of the rupture source lay outside grid A in this run (lane V revision): null with no
            # model run. The run still seeds every in-grid cell; this says what it could not seed.
            st["model_source_outside_grid"] = ((self.eta or {}).get("meta") or {}).get("source_outside_grid")
            st["coastal_alerts"] = self.coastal
            if self.ledger is not None:
                from . import series
                st["official_ledger"] = series.summary(self.ledger)
        return st

    def ledger_payload(self) -> dict | None:
        """The whole official ledger (ledger.json, tier T0), or None before the first official poll."""
        with self.lock:
            return None if self.ledger is None else json.loads(json.dumps(self.ledger))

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

    @app.get("/api/ledger")
    def ledger():
        got = hub.ledger_payload()
        if got is None:
            return JSONResponse({"status": "unavailable", "error": "no official ledger has been built yet"},
                                status_code=503, headers=headers)
        return JSONResponse(got, headers=headers)

    @app.get("/api/site_areas")
    def site_areas():
        return cached("site_areas", lambda: assemble.read_json(paths.SITES / "tribal_site_areas.geojson", EMPTY_FC))

    @app.get("/api/land")
    def land():
        # The whole world: the page's view box is wide (basemap.view), so land outside the home windows is
        # needed here too. 10m inside the windows as before, 50m outside.
        return cached("land", lambda: assemble.land_world_geojson(digits=3))

    @app.get("/api/hazard_zones")
    def hazard_zones():
        return cached("hazard", lambda: assemble.read_json(paths.CACHE / "hazard" / "hazard_zones.geojson", EMPTY_FC))

    @app.get("/api/hazard/{name}")
    def hazard_file(name: str):
        # Only the tile archives the hazard_zones payload names in metadata.tiles (the map reads them with
        # HTTP range requests, which FileResponse answers). Same payload object as /api/hazard_zones.
        names = hazard_tile_names(cached("hazard", lambda: assemble.read_json(
            paths.CACHE / "hazard" / "hazard_zones.geojson", EMPTY_FC)))
        folder = (paths.CACHE / "hazard").resolve()
        path = (folder / name).resolve()
        if name not in names or path.parent != folder or not path.is_file():
            raise HTTPException(status_code=404)
        return FileResponse(path, media_type="application/vnd.pmtiles")

    @app.get("/api/buildings")
    def buildings():
        # Read each time: the layer can be rebuilt while the server runs. "unavailable" when not built.
        from ..foundation import buildings as bld
        return JSONResponse(bld.load_index())

    @app.get("/api/buildings/{name}")
    def buildings_file(name: str):
        # Only the files the built index names: the tile archive (the map reads it with HTTP range
        # requests, which FileResponse answers), README.txt, the licence and the Parquet copy.
        from ..foundation import buildings as bld
        names = bld.file_names(bld.load_index()) or []
        types = dict(zip(names, ("application/vnd.pmtiles", "text/plain; charset=utf-8",
                                 "text/plain; charset=utf-8", "application/vnd.apache.parquet")))
        path = (paths.BUILDINGS / name).resolve()
        if name not in types or path.parent != paths.BUILDINGS.resolve() or not path.is_file():
            raise HTTPException(status_code=404)
        return FileResponse(path, media_type=types[name])

    @app.get("/api/basemap")
    def basemap():
        return cached("basemap", lambda: assemble.read_json(
            paths.BASEMAP / "basemap.json",
            {"land": "land", "bathymetry": [], "attribution": "NOAA NCEI ETOPO 2022; Natural Earth"}))

    @app.get("/api/basemap/{name:path}")
    def basemap_file(name: str):
        path = basemap_file_path(name)
        if path is None:
            raise HTTPException(status_code=404)
        return FileResponse(path, media_type=BASEMAP_TYPES[path.suffix])

    if paths.WEB.exists():
        app.mount("/", StaticFiles(directory=str(paths.WEB), html=True), name="web")
    return app


BASEMAP_TYPES = {".png": "image/png", ".webp": "image/webp"}


def basemap_file_path(name: str) -> Path | None:
    """The file a /api/basemap/<name> request may read, or None. Nothing outside data/cache/basemap is
    ever served: a .png directly in that folder (the older images), or a .webp under its tiles/ folder
    (the depth tile sets; the page asks for tiles/<set>/<z>/<x>/<y>.webp)."""
    folder = paths.BASEMAP.resolve()
    try:
        path = (folder / name).resolve()
    except (OSError, ValueError):
        return None
    if not path.is_relative_to(folder) or not path.is_file():
        return None
    if path.suffix == ".png" and path.parent == folder:
        return path
    if path.suffix == ".webp" and path.is_relative_to(folder / "tiles"):
        return path
    return None


class BasemapError(RuntimeError):
    """A depth tile set is short of its files: nothing built from it may be published."""


_DEPTH_ID = re.compile(r"^[a-z][a-z0-9-]*$")


def depth_set_folder(entry: dict) -> Path:
    """The folder under data/cache/basemap that a basemap.json "depth" entry names, checked against its
    id and tile template (basemap/tiles/<id>/{z}/{x}/{y}.webp). Raises BasemapError for any other form."""
    sid = str(entry.get("id") or "")
    if not _DEPTH_ID.match(sid) or entry.get("tiles") != f"basemap/tiles/{sid}/{{z}}/{{x}}/{{y}}.webp":
        raise BasemapError(f"depth tile set {sid!r} names a tile template that is not "
                           "basemap/tiles/<id>/{z}/{x}/{y}.webp")
    return paths.BASEMAP / "tiles" / sid


def copy_depth_sets(meta: dict, out_dir: Path) -> dict:
    """Copy each tile set named in meta["depth"] to out_dir/basemap/tiles/<id>/, then check the copy against
    the set's "count" and "bytes". Returns {id: files copied}.

    Every tile file is copied every time, whatever the times and sizes of an older copy: a tile of another
    ramp can have the same size (a uniform tile is 546 bytes in every ramp) and an older time, so a copy
    that skipped it would leave a stale tile behind. The set is 4 MB. Raises BasemapError for a set that is
    short at the source or in the copy, or whose bytes differ from basemap.json; a partial set never ships."""
    import shutil
    copied = {}
    for entry in meta.get("depth") or []:
        src_dir = depth_set_folder(entry)
        want, want_bytes = entry.get("count"), entry.get("bytes")
        src_files = sorted(p for p in src_dir.rglob("*.webp") if p.is_file()) if src_dir.is_dir() else []
        if not isinstance(want, int) or len(src_files) != want:
            raise BasemapError(f"depth tile set {entry['id']} holds {len(src_files)} tiles, basemap.json says {want}")
        if not isinstance(want_bytes, int) or sum(p.stat().st_size for p in src_files) != want_bytes:
            raise BasemapError(f"depth tile set {entry['id']} holds {sum(p.stat().st_size for p in src_files)} bytes, "
                               f"basemap.json says {want_bytes}")
        dest_dir = out_dir / "basemap" / "tiles" / entry["id"]
        for src in src_files:
            dest = dest_dir / src.relative_to(src_dir)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
        got_files = [p for p in dest_dir.rglob("*.webp") if p.is_file()]
        if len(got_files) != want:
            raise BasemapError(f"depth tile set {entry['id']}: {len(got_files)} tiles in the export, basemap.json says {want}")
        got_bytes = sum(p.stat().st_size for p in got_files)
        if got_bytes != want_bytes:
            raise BasemapError(f"depth tile set {entry['id']}: {got_bytes} bytes in the export, basemap.json says {want_bytes}")
        copied[entry["id"]] = len(src_files)
    return copied


# The only hazard-zone tile archives that may ever be served, copied or bundled (CLAUDE.md rule 4): the WA
# hazard-area tiles the build writes (foundation/hazard.py WA_TILES). Nothing else in data/cache/hazard (the
# DS-22 zip, wa_wgs/, the raw files) can be named by a payload into the route, the export or the bundle.
HAZARD_TILE_ALLOWLIST = ("wa_hazard_zones.pmtiles.gz",)


def hazard_tile_names(fc) -> list[str]:
    """Basenames of the tile archives a hazard_zones payload names in metadata.tiles (url "hazard/<name>"),
    kept only when the name is in HAZARD_TILE_ALLOWLIST."""
    tiles = ((fc or {}).get("metadata") or {}).get("tiles") if isinstance(fc, dict) else None
    names = []
    for entry in (tiles or {}).values() if isinstance(tiles, dict) else ():
        url = str((entry or {}).get("url") or "") if isinstance(entry, dict) else ""
        name = url.rsplit("/", 1)[-1]
        if url == f"hazard/{name}" and name in HAZARD_TILE_ALLOWLIST:
            names.append(name)
    return names


def export_static(hub: Hub, out_dir: Path, *, buildings: bool = True) -> list[Path]:
    """Write every API payload as <name>.json, for the UI's static mode and for tests.

    The building layer travels as buildings.json plus its database files under buildings/: the tile
    archive, README.txt, the licence and the Parquet copy. With buildings=False the export says the
    layer was left out, and no building file is copied. The hazard-zone tile archives named in
    hazard_zones metadata.tiles are copied to hazard/.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    from ..foundation import buildings as bld
    building_index = bld.load_index() if buildings else bld.unavailable("the building layer was left out of this export")
    if building_index.get("status") == "ok":
        import shutil
        names = bld.file_names(building_index)
        # load_index returns an index with status "ok" only after file_names found all four names
        assert names is not None
        for name in names:
            src = paths.BUILDINGS / name
            dest = out_dir / "buildings" / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            # The files are large and change only when the layer is rebuilt: copy one when it differs.
            if not dest.exists() or dest.stat().st_size != src.stat().st_size \
                    or dest.stat().st_mtime < src.stat().st_mtime:
                shutil.copyfile(src, dest)
    payloads = {
        "state": hub.state_payload(), "sites": hub.sites_payload(), "isochrones": hub.isochrones,
        "source": hub.source, "observations": hub.observations_payload(),
        "coastal_zones": hub.coastal_zones_payload(),
        "site_areas": assemble.read_json(paths.SITES / "tribal_site_areas.geojson", EMPTY_FC),
        "land": assemble.land_geojson("50m", clip=False),
        "hazard_zones": assemble.read_json(paths.CACHE / "hazard" / "hazard_zones.geojson", EMPTY_FC),
        "basemap": {"land": "land", "bathymetry": [], "attribution": "NOAA NCEI ETOPO 2022; Natural Earth"},
        "buildings": building_index,
    }
    # The hazard-zone tile archives travel under hazard/, beside the payload that names them. One that is
    # absent is not copied; the publish check then drops it from the payload (the page draws the GeoJSON).
    for name in hazard_tile_names(payloads["hazard_zones"]):
        import shutil
        src = paths.CACHE / "hazard" / name
        if not src.is_file():
            continue
        dest = out_dir / "hazard" / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists() or dest.stat().st_size != src.stat().st_size \
                or dest.stat().st_mtime < src.stat().st_mtime:
            shutil.copyfile(src, dest)
    # The shaded-depth tile sets travel under basemap/tiles/, beside the payload that names them (its urls are
    # relative to the data folder). Each set is copied whole and counted; a short set raises BasemapError.
    meta = assemble.read_json(paths.BASEMAP / "basemap.json", None)
    if meta and meta.get("depth"):
        copy_depth_sets(meta, out_dir)
        payloads["basemap"] = meta
    # The official ledger, read back by the next publish build. A hub that holds none writes none.
    ledger_payload = getattr(hub, "ledger_payload", None)
    held_ledger = ledger_payload() if callable(ledger_payload) else None
    if held_ledger is not None:
        payloads["ledger"] = held_ledger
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
