"""Building footprint sources (docs/CONTRACT.md section 7f).

A source adapter turns a longitude / latitude box into rows of one normalized
schema and says where they came from and under which licence. The build step
(tsunami.foundation.buildings) and the map never see a source's own column
names, so a source can be swapped without touching either.

Loaded: Overture Maps Foundation buildings (ODbL-1.0), read in place from the
public release bucket with the Foundation's own client. Only the rows whose
bounding box meets the requested box are transferred.

Heights are kept exactly as the source reports them: height above ground, in
metres. A building without a reported height keeps a null height. Nothing is
estimated or filled in here (CLAUDE.md rule 3).

Every fetched cell is written to data/cache/buildings/<source>/<release>/ with
its source_url and retrieved_at, so a rebuild needs no network.

The optional packages are needed: `uv pip install -e ".[buildings]"`.
"""
from __future__ import annotations

import json
import math
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

CELL_DEG = 0.1          # fetch and cache unit: one tenth of a degree on a fixed global lattice

# Normalized columns, in order. geometry is WKB in EPSG:4326.
COLUMNS = ("id", "height_m", "floors", "class", "subtype", "name",
           "footprint_source", "height_source", "geometry")


class SourceUnavailable(RuntimeError):
    """The source could not be reached and the cache does not hold what was asked for."""


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _schema():
    import pyarrow as pa
    return pa.schema([
        ("id", pa.string()), ("height_m", pa.float32()), ("floors", pa.int16()),
        ("class", pa.string()), ("subtype", pa.string()), ("name", pa.string()),
        ("footprint_source", pa.string()), ("height_source", pa.string()),
        ("geometry", pa.binary())])


def cell_of(lon: float, lat: float) -> tuple[int, int]:
    """Index of the lattice cell holding a point."""
    return (math.floor(round(lon / CELL_DEG, 9)), math.floor(round(lat / CELL_DEG, 9)))


def cell_bbox(cell: tuple[int, int]) -> tuple[float, float, float, float]:
    """(west, south, east, north) of a lattice cell."""
    i, j = cell
    return (round(i * CELL_DEG, 6), round(j * CELL_DEG, 6),
            round((i + 1) * CELL_DEG, 6), round((j + 1) * CELL_DEG, 6))


def cell_name(cell: tuple[int, int]) -> str:
    return f"cell_{cell[0]:+06d}_{cell[1]:+05d}"


def positive_or_none(value):
    """A reported positive, finite number, or None. Zero, negative and no-data codes are not heights."""
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) and v > 0 else None


def normalize_overture_rows(rows: list[dict]) -> dict[str, list]:
    """Overture building rows (plain dicts) to the normalized columns. Pure function.

    Underground structures and rows without a geometry are dropped. The height
    source is the dataset Overture names for the height property; when it names
    none, the footprint's own dataset supplied it.
    """
    out: dict[str, list] = {k: [] for k in COLUMNS}
    for r in rows:
        geom = r.get("geometry")
        if not geom or r.get("is_underground") is True:
            continue
        footprint = None
        height_from = None
        for s in r.get("sources") or []:
            prop = s.get("property") or ""
            if prop == "" and footprint is None:
                footprint = s.get("dataset")
            elif prop.endswith("/height") and height_from is None:
                height_from = s.get("dataset")
        height = positive_or_none(r.get("height"))
        floors = positive_or_none(r.get("num_floors"))
        names = r.get("names") or {}
        out["id"].append(str(r.get("id")))
        out["height_m"].append(height)
        out["floors"].append(int(floors) if floors is not None and floors < 400 else None)
        out["class"].append(r.get("class") or None)
        out["subtype"].append(r.get("subtype") or None)
        out["name"].append((names.get("primary") or None) if isinstance(names, dict) else None)
        out["footprint_source"].append(footprint)
        out["height_source"].append((height_from or footprint) if height is not None else None)
        out["geometry"].append(bytes(geom))
    return out


# Credit lines, keyed by the dataset names Overture writes in sources[].dataset. The lines follow
# Overture's attribution page; a dataset found in the data with no line here stops the build.
CREDITS_BY_DATASET = {
    "OpenStreetMap": {"text": "(c) OpenStreetMap contributors", "short": "OpenStreetMap contributors",
                      "license": "ODbL-1.0", "license_url": "https://www.openstreetmap.org/copyright"},
    "Microsoft ML Buildings": {"text": "Global ML Building Footprints, licensed by Microsoft under the ODbL",
                               "short": "Microsoft", "license": "ODbL-1.0",
                               "license_url": "https://opendatacommons.org/licenses/odbl/1-0/"},
    "Esri Community Maps": {"text": "Esri Community Maps contributors", "short": "Esri Community Maps contributors",
                            "license": "CC-BY-4.0", "license_url": "https://creativecommons.org/licenses/by/4.0/"},
    "City of Vancouver": {"text": ("Contains information licensed under the Open Government Licence - "
                                   "Vancouver from the City of Vancouver, BC, Canada"),
                          "short": "City of Vancouver", "license": "OGL-Vancouver",
                          "license_url": "https://opendata.vancouver.ca/pages/licence/"},
    "USGS Lidar": {"text": "USGS 3D Elevation Program", "short": "USGS 3DEP", "license": None,
                   "license_url": "https://www.usgs.gov/3d-elevation-program"},
}
OVERTURE_CREDIT = {"dataset": "Overture Maps Foundation", "text": "Overture Maps Foundation, overturemaps.org",
                   "short": "Overture Maps Foundation", "license": "ODbL-1.0",
                   "license_url": "https://docs.overturemaps.org/attribution/",
                   "role": "conflation and schema"}
NOT_REPORTED = "not reported"


def credits_for(footprint_datasets: dict, height_datasets: dict) -> list[dict]:
    """OpenStreetMap, then Overture, then every other dataset present, most footprints first. Pure function.

    Each entry: dataset, text, short, license, license_url, footprints, heights.
    A dataset with no line in CREDITS_BY_DATASET raises ValueError naming it: nothing ships uncredited.
    The "not reported" key of footprint_datasets is skipped.
    """
    names = ({k for k in footprint_datasets if k != NOT_REPORTED}
             | {k for k in height_datasets if k != NOT_REPORTED})
    missing = sorted(n for n in names if n not in CREDITS_BY_DATASET)
    if missing:
        raise ValueError(f"no credit line for the building dataset(s) {missing}: "
                         "add one to CREDITS_BY_DATASET before building")

    def entry(name):
        line = CREDITS_BY_DATASET[name]
        return {"dataset": name, "text": line["text"], "short": line["short"], "license": line["license"],
                "license_url": line["license_url"], "footprints": int(footprint_datasets.get(name, 0)),
                "heights": int(height_datasets.get(name, 0))}

    rest = sorted((n for n in names if n != "OpenStreetMap"),
                  key=lambda n: (-int(footprint_datasets.get(n, 0)), -int(height_datasets.get(n, 0)), n))
    # OpenStreetMap leads always: Overture's buildings theme is ODbL because of it.
    return [entry("OpenStreetMap"), dict(OVERTURE_CREDIT)] + [entry(n) for n in rest]


class OvertureBuildings:
    """Overture Maps Foundation buildings theme, type `building`."""

    key = "overture"
    name = "Overture Maps Foundation buildings"
    license = "ODbL-1.0"
    license_url = "https://opendatacommons.org/licenses/odbl/1-0/"
    # The line Overture asks for when its OpenStreetMap-derived themes are shown.
    attribution = "(c) OpenStreetMap contributors, Overture Maps Foundation"
    documentation_url = "https://docs.overturemaps.org/guides/buildings/"
    height_meaning = ("Height above ground in metres as carried by the source record (measured, tagged by a "
                      "mapper, or estimated by the source's own method). Absent when the source reports none.")
    read_columns = ("id", "names", "sources", "height", "num_floors", "is_underground",
                    "subtype", "class", "geometry")

    def __init__(self, release: str | None = None):
        self.release = release

    def source_url(self) -> str:
        return f"s3://overturemaps-us-west-2/release/{self.release}/theme=buildings/type=building/"

    def resolve_release(self) -> str:
        """Pin the release: the one asked for, else the newest the catalogue lists (one request)."""
        if self.release is None:
            try:
                from overturemaps import core
                self.release = core.get_latest_release()
            except Exception as exc:
                raise SourceUnavailable(f"could not read the Overture release catalogue: {exc}") from exc
        return self.release

    def fetch_box(self, bbox: tuple[float, float, float, float]):
        """Normalized pyarrow table of the buildings whose bounding box meets `bbox`."""
        import pyarrow as pa
        try:
            import overturemaps
            reader = overturemaps.record_batch_reader("building", bbox, release=self.release)
            if reader is None:
                raise SourceUnavailable("the Overture client returned no reader")
            table = reader.read_all()
        except SourceUnavailable:
            raise
        except Exception as exc:
            raise SourceUnavailable(f"Overture read failed for {bbox}: {exc}") from exc
        keep = [c for c in self.read_columns if c in table.schema.names]
        cols = normalize_overture_rows(table.select(keep).to_pylist())
        return pa.table(cols, schema=_schema())

    def describe(self) -> dict:
        return {"key": self.key, "name": self.name, "release": self.release, "license": self.license,
                "license_url": self.license_url, "attribution": self.attribution,
                "documentation_url": self.documentation_url, "source_url": self.source_url(),
                "height_meaning": self.height_meaning}


SOURCES = {"overture": OvertureBuildings}


def get_source(key: str = "overture", release: str | None = None):
    if key not in SOURCES:
        raise ValueError(f"unknown building source {key!r}; known: {sorted(SOURCES)}")
    return SOURCES[key](release=release)


def last_release(cache_root: Path, key: str) -> str | None:
    """The release pinned by the last successful fetch, for offline rebuilds."""
    try:
        return json.loads((cache_root / key / "STATE.json").read_text(encoding="utf-8")).get("release")
    except (OSError, ValueError):
        return None


def fetch_cells(source, cells, cache_root: Path, *, refresh: bool = False, offline: bool = False,
                workers: int = 4, log=print):
    """Fetch (or read from cache) every lattice cell; return (table, receipt).

    The receipt lists what was read from the source and what came from the cache,
    with the earliest and latest retrieved_at among the cells used.
    """
    import pyarrow as pa
    import pyarrow.parquet as pq

    cells = sorted(set(cells))
    if source.release is None:
        if offline:
            source.release = last_release(cache_root, source.key)
            if source.release is None:
                raise SourceUnavailable("offline rebuild asked for, but no earlier fetch is in the cache")
        else:
            try:
                source.resolve_release()
            except SourceUnavailable:
                source.release = last_release(cache_root, source.key)
                if source.release is None:
                    raise
                log(f"release catalogue unreachable; using the cached release {source.release}")
    folder = cache_root / source.key / source.release
    folder.mkdir(parents=True, exist_ok=True)
    schema = _schema()

    def one(cell):
        path = folder / (cell_name(cell) + ".parquet")
        if path.exists() and not refresh:
            t = pq.read_table(path)
            meta = {k.decode(): v.decode() for k, v in (t.schema.metadata or {}).items()}
            return cell, t.cast(schema), meta.get("retrieved_at"), "cache"
        if offline:
            raise SourceUnavailable(f"{path.name} is not in the cache and the rebuild is offline")
        bbox = cell_bbox(cell)
        t = source.fetch_box(bbox)
        stamp = _now()
        meta = {"source_url": source.source_url(), "retrieved_at": stamp, "release": source.release,
                "bbox": json.dumps(bbox), "source": source.key, "license": source.license}
        tmp = path.with_suffix(".parquet.part")
        pq.write_table(t.replace_schema_metadata(meta), tmp, compression="zstd")
        tmp.replace(path)
        return cell, t, stamp, "fetched"

    tables, stamps, fetched, cached = [], [], 0, 0
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for n, (cell, t, stamp, how) in enumerate(pool.map(one, cells), 1):
            tables.append(t)
            if stamp:
                stamps.append(stamp)
            fetched += how == "fetched"
            cached += how == "cache"
            if n % 100 == 0 or n == len(cells):
                log(f"  building cells {n}/{len(cells)} (fetched {fetched}, from cache {cached})")
    (cache_root / source.key / "STATE.json").write_text(
        json.dumps({"release": source.release, "cells": len(cells)}), encoding="utf-8")
    table = pa.concat_tables(tables) if tables else schema.empty_table()
    receipt = {"cells": len(cells), "cells_fetched": fetched, "cells_from_cache": cached,
               "retrieved_at_earliest": min(stamps) if stamps else None,
               "retrieved_at": max(stamps) if stamps else None, "rows_before_dedupe": table.num_rows}
    return table, receipt
