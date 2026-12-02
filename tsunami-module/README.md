# ATNI-SHIELD Tsunami Module

A standalone tsunami alert and tracking view for Tribal emergency managers and
ATNI staff. It runs on one computer, keeps working offline from its cache, and
can be embedded in another page. It reads public data only.

**This is not an official warning product.** For tsunami alerts go to
[tsunami.gov](https://www.tsunami.gov) and follow your local emergency
management agency. If you feel strong or long shaking near the coast, or see
the water pull back suddenly, go to high ground at once. Do not wait for this
tool.

## What it shows

- The official alert status from the National Tsunami Warning Center, first and
  always visible, with its message number, issue time and "data as of". When
  the newest official message is about a different earthquake (an aftershock,
  for example), the page says so and also shows the last official message for
  the earthquake being modelled.
- The earthquake: epicentre, magnitude, origin time, and the candidate rupture.
- When a wave could reach each Tribal location if a tsunami was generated, as a
  time with a range, plus the advancing wavefront on a map with a time slider.
- A bounded estimate of how large a wave could be at each location, as a range
  with the method named, mapped to a band that mirrors the official levels.
- Tide gauge and DART buoy readings where they are available, with each source
  marked ok, stale or unavailable.
- Official tsunami hazard zones for Oregon and Washington as scenario context.
- A side-by-side comparison whenever the model and the official status differ.

## Rules the module follows

1. **Official status wins.** Order of trust: NTWC or PTWC bulletin, then
   instrument observations, then this module's model. The module never shows a
   level lower than the official one. When the model is higher than official,
   both are shown, and the model one carries the label
   `UNOFFICIAL MODEL ESTIMATE - verify with tsunami.gov`. The model never
   issues, cancels or downgrades an alert.
2. **Every model number has a range and a method.** No single-value wave
   heights. No inundation extents are computed; only official published
   hazard-zone polygons are shown, labeled with their scenario.
3. **Missing stays missing.** A time, height or status that was not reported is
   shown as not reported. The clock is never used in place of a record time.
4. **Public data only.**
5. **Nothing is sent.** The module makes maps, tables and files. A person
   reviews them and decides what to send. The "my location" button on the map
   uses the browser's location only inside the page; it is not sent anywhere.

## Set up (once)

Commands are for PowerShell 7 on Windows, run from this folder. You need
Python 3.11 or newer and [uv](https://docs.astral.sh/uv/). Node 20 or newer is
needed only to run the map's tests.

```powershell
uv venv --python 3.11 .venv
uv pip install --python .venv\Scripts\python.exe -e ".[dev,hazard]"
```

What it does: makes a private Python environment in `.venv` and installs the
module and its libraries into it. Nothing is installed system-wide. The
`hazard` extra adds the two libraries that read Washington's hazard-zone
geodatabase; leave it out if you do not need that layer.
Expected output: a list of installed packages ending with `atni-shield-tsunami`.

```powershell
.venv\Scripts\python.exe -m tsunami.cli build-data
```

What it does: downloads the public inputs into `data\cache` (about 65 MB:
ETOPO 2022 bathymetry subsets, Natural Earth land, Oregon's tsunami evacuation
zones), builds the two bathymetry grids, builds
the Tribal location layer, builds the hazard-zone layer, and writes
`data\cache\MANIFEST.json` with the source, retrieval time, checksum, licence
and data tier of every file.
Expected output: a `have` or `fetch` line per download, `grid A`, `grid B`,
`sites -> 217 coastal features`, `basemap -> no depth tile sets yet; run: ...` until the
basemap command below has been run,
`hazard zones -> ...`, and `manifest -> ...`. Takes one to two minutes.

### The shaded sea-floor tiles (display only)

```powershell
.venv\Scripts\python.exe -m tsunami.foundation.basemap
```

What it does: samples ETOPO 2022 depth into Web Mercator tiles (512 px, standard
XYZ addressing) and colours them with one ramp. Two tile sets, written as WebP
files (quality 90) under `data\cache\basemap\tiles\`: `depth` (zoom 0 to 5, the whole
world, 1365 tiles, from the 60 arc-second global file) and `depth-coast` (zoom 6 and
7, one rectangle from 180W to 73.125W and 5.6N to 66.5N, 1425 tiles, from the 15
arc-second tiles where one is on disk and the 60 arc-second file elsewhere). It then
writes `data\cache\basemap\basemap.json` (what the page reads: both sets with tile
counts and bytes, the credit, the colour swatch for the Key) and refreshes the tile-set
rows of `data\cache\MANIFEST.json`. The tiles are opaque, every tile of a set is
present, and nothing here is model input: the grids and the physics never read them.
The command does not fetch the sea-floor files it reads: save
`ETOPO_2022_v1_60s_N90W180_surface.nc` in `data\cache\bathy\` and the 15 arc-second tiles
(`ETOPO_2022_v1_15s_N45W135_surface.nc` and the rest) in `data\cache\bathy\etopo15s\`,
each with a row in `MANIFEST.json`.

It runs in two stages. Stage 1 samples depth per tile into
`data\cache\bathy\tilecache\` (raw data, never bundled). Stage 2 colours and encodes from
that cache, so a colour change is a re-encode of a few minutes, not a re-sample:

```powershell
.venv\Scripts\python.exe -m tsunami.foundation.basemap --stage 2 --ramps path\to\ramps.json
```

`--ramps` names a file listing ramps (id, transfer, stops, land cell colour; one marked
`"default": true`). The default goes to `data\cache\basemap\tiles\`; each other ramp
goes to `tiles-<id>` beside the file with a `basemap-<id>.json`, for a side by side
comparison. `--ramp ID` encodes one of them; `--stage 1` runs the sampling alone;
`--workers N` sets the processes (default 8).

The bake keeps its own state, so nothing is labelled by hand. Stage 1 records in the cache which source
files it sampled (the 60 arc-second file with its sha256, the 15 arc-second tile names and sizes). A later
stage 1 refuses a cache whose record is missing or differs from the files now on disk (a 15 arc-second tile
added or replaced, say) and says so; `--force` resamples every tile of the affected set. Stage 2 writes a
receipt beside each set (`tiles\depth.receipt.json`, `tiles\depth-coast.receipt.json`: the ramp, the
sources, tile count, bytes, sha256). `basemap.json`'s colour swatch and the manifest rows for the tile sets
(ramp id, source list, citation with its accessed date) are read from those receipts and from the manifest
rows of the sources, never typed. `build-data` carries the ETOPO source rows over from the existing
`MANIFEST.json` and stops with a message if that file is missing while ETOPO files are on disk.
Expected output: `stage 1: 2790 of 2790 tiles to sample`, a progress line per 100 tiles,
then `stage 1 done in <seconds> s` (about 3 minutes on 8 workers); then per set a line
`stage 2 ramp E depth: 1365 tiles, <bytes> bytes, <bytes/pixel> bytes/pixel, smallest ...,
largest ...` and `basemap.json written (2790 tiles, <bytes> bytes, ...)`. The whole pyramid is
about 4 MB with the current ramp.

Inputs read in place, never copied (set the environment variable to point
elsewhere):

| Input | Default location | Variable |
| --- | --- | --- |
| US Census TIGER/Line 2024 AIANNH | `H:\raw-data\census-tiger\TIGER2024-AIANNH\tl_2024_us_aiannh.zip` | `TSUNAMI_AIANNH_ZIP` |
| US Census 2024 county boundaries | `H:\raw-data\census-cartographic\GENZ2024\cb_2024_us_county_500k.zip` | `TSUNAMI_COUNTY_ZIP` |
| ATNI Cascadia Nation registry (BC First Nations) | `<ATNI_TRIBAL_DATA>\cascadia-registry` | `TSUNAMI_CASCADIA_REGISTRY` |

Optional, Washington hazard zones: the Washington Geological Survey's map
service needs a token, so the layer comes from its public bulk download
(about 2.2 GB). To add it, save
`https://fortress.wa.gov/dnr/geologydata/publications/data_download/ger_portal_tsunami_hazard.zip`
as `data\cache\hazard\ger_portal_tsunami_hazard.zip` and run `build-data`
again; it unpacks only the vector geodatabase it needs.

## Run it

### 1. Start the live map

```powershell
.venv\Scripts\python.exe -m tsunami.cli serve
```

What it does: starts a local server on this computer only (127.0.0.1), fetches
the current official bulletin, looks for an open tsunami-capable earthquake,
runs the model for it, and keeps polling: bulletins every 60 seconds, tide
gauges every 120 seconds, the earthquake record every 5 minutes. When the
earthquake record changes, the model runs again.
Expected output: `starting in live mode ...`, then `map: http://127.0.0.1:8787/`.
Open that address in a browser. The official status shows at once; arrival
times and the wavefront appear about 30 seconds later, when the first model run
finishes. Stop with Ctrl+C. To follow one earthquake, add
`--event-id us6000uee5` (the USGS event id).

### 2. Replay a recorded event with no network

```powershell
.venv\Scripts\python.exe -m tsunami.cli replay
```

What it does: runs the whole pipeline (earthquake record, official bulletins,
gauges, travel time, impact estimate, map) from the files in
`fixtures\replay\2026-11-30_rat_islands\` for the 2026-11-30 Rat Islands M7.4
earthquake. It touches no network.
Expected output: the travel-time validation table, then
`map: http://127.0.0.1:8787/`. The page shows a `REPLAY` banner. Add
`--no-serve` to write the outputs and exit without starting the map.

### Other commands

```powershell
.venv\Scripts\python.exe -m tsunami.cli snapshot --replay
```

What it does: writes a one-file shareable snapshot to `out\`:
`snapshot_<event>_<data-as-of>.html` (a single file with no scripts and no
outside requests, maps embedded), two map images (`..._map_pnw.png`,
`..._map_basin.png`) and `..._sites.csv`. Leave off `--replay` to build it
from live sources. Expected output: the four file paths. The module only
writes the files; a person reviews and sends them.

```powershell
.venv\Scripts\python.exe -m tsunami.cli eta
```

What it does: runs only the travel-time model for the recorded event and
writes `out\eta_sites.csv`, `out\eta_sites.geojson` and
`out\isochrones.geojson`. Expected output: about 30 seconds of progress, then
the validation table against the official NTWC arrival times.

```powershell
.venv\Scripts\python.exe -m tsunami.cli export-static --dir web\fixtures
```

What it does: writes every API payload from the recorded event as a JSON file,
so the map can be opened without the server:
`http://127.0.0.1:8765/index.html?api=./fixtures&static=1` after
`.venv\Scripts\python.exe -m http.server 8765 --bind 127.0.0.1 --directory web`.
Expected output: four lines from the model run for the recorded event
(`travel-time run for ...`, `grid A solved ...`, `grid B solved ...` and
`wrote ...\out\eta_sites.csv ...`; about 40 seconds), then one path per JSON
payload written: `state`, `sites`, `isochrones`, `source`, `observations`,
`coastal_zones`, `site_areas`, `land`, `hazard_zones`, `basemap`, `buildings`
and `ledger` (12 paths; `ledger.json` only when the run holds an official
ledger, as the recorded event does). The files that travel beside them are
copied without a line of output: when the building layer is built, its four
database files under `buildings\`; when `hazard_zones` names the Washington
zone tile archive, that archive under `hazard\`; and the two shaded-depth tile
sets under `basemap\tiles\` (the copy stops with an error when a set holds fewer
files than `basemap.json` counts). Add `--no-buildings` to leave the building layer out
(`buildings.json` then says it is unavailable and nothing is copied to
`buildings\`).

```powershell
uv pip install --python .venv\Scripts\python.exe -e ".[buildings]"
.venv\Scripts\python.exe -m tsunami.cli build-buildings --offline
```

What it does: builds the optional building-outline layer from Overture Maps
Foundation buildings near each Tribal location (within about 2 km of tidal
water, or in or at the edge of an official hazard zone). Each outline is
marked only against the official published hazard-zone polygons; no
flooding is computed and no height is estimated. `--offline` rebuilds from
the cached cells with no network; leave it off to fetch missing cells, or
add `--refresh` to fetch every cell again (about 3 minutes). Writes
`data\cache\buildings\`: `buildings.pmtiles.gz` (map tiles),
`buildings.parquet` (the whole database), `buildings.json` (the index the
map reads), `README.txt` and `LICENSE-ODbL-1.0.txt`. Expected output: the
number of buildings kept with the release and the tile size (about 2.5 MB),
one line per region with the count, how many carry a reported height and the
in-zone range (low to high), the database files, then the manifest entry
count. The building database is under the Open Database License 1.0, not
the code licence. The map reads the tiles with HTTP range requests, so serve
a static copy with a server that answers them (the module's own server and
GitHub Pages do; `python -m http.server` does not).

```powershell
.venv\Scripts\python.exe -m pytest
```

What it does: runs the Python tests (physics, ingest, precedence rule). Uses
recorded data only. Expected output: a row of dots and `N passed`.

```powershell
node --test "tests/web/*.test.mjs"
```

What it does: runs the map's logic tests with Node's built-in test runner. The
quoted pattern is needed; `node --test tests\web` does not find the files.
Expected output: `pass N` and `fail 0`.

```powershell
ty check
```

What it does: type-checks src and tests with ty (Astral), using the module's
.venv to resolve imports; the settings are under `[tool.ty]` in
pyproject.toml. Install it once with `uv tool install ty` or with
`.venv\Scripts\python.exe -m pip install -e .[dev]`. Expected output: one line
per diagnostic, then `Found N diagnostics` (exit code 1 while any error is
open) or `All checks passed!`.

## Outputs

| File | What it is |
| --- | --- |
| `out\eta_sites.csv` | One row per Tribal location: arrival time in UTC and local time, range, notes |
| `out\eta_sites.geojson` | The same rows as map points |
| `out\isochrones.geojson` | Wavefront position every 5 minutes |
| `out\impact_estimate.json` | Amplitude ranges and bands per location, with methods and assumptions |
| `out\eta_validation.json` | Site-by-site comparison with the official NTWC arrival-time table |
| `out\eta_map_pnw.png`, `out\eta_map_basin.png` | Static maps |
| `out\snapshot_*.html` | The one-file shareable snapshot |

## How the public page stays current

The public copy at https://atniclimate.github.io/atni-shield/tsunami/ is
rebuilt about every 10 minutes, and sooner when an official feed changes. No
personal computer is involved.

1. A small Cloudflare Worker (`ops/cloudflare/tsunami-watch.js`) looks at the
   official feeds once a minute: NTWC bulletins, NWS tsunami and coastal
   alerts, Environment Canada alerts for British Columbia, and USGS large
   earthquakes. When one changed, or 10 minutes have passed, it starts the
   GitHub workflow. Its status page says when it last did so and why:
   https://atni-shield-tsunami-watch.atniclimate.workers.dev/status
2. The workflow (`.github/workflows/tsunami-pages.yml`) fetches every source
   fresh, runs the model, checks the result and deploys the static site:

        python -m tsunami.pipeline.publish --out _site --event-id <id or empty>

   It writes the whole site into `_site` and prints a short summary (data-as-of
   time, official level, source status). It stops without publishing when a
   check fails: a site not stamped T0, a missing payload, or an open
   earthquake the model could not run. The last good copy then stays up.
3. The page says "Updated about every 10 min - data as of ..." and, while
   open, re-reads its own data folder every 2 minutes. If no rebuild has
   happened for 30 minutes it says "May be out of date".

The built model inputs (grids, site layer, basemap, hazard zones: public T0
data, about 18 MB) are not in the repository. The workflow gets them from the
Worker's private store and proves who it is with the signed identity token
GitHub gives each run. The repository variable `TSUNAMI_EVENT_ID` pins one
USGS event; leave it empty to follow the newest open earthquake. The Worker
needs one secret, `GITHUB_TOKEN`: a fine-grained token with "Actions: write"
on this repository only.

## How the numbers are made

**Arrival time.** A tsunami in deep water travels at the long-wave speed, the
square root of gravity times depth. The module finds the shortest travel time
from the rupture to every wet cell with Dijkstra's algorithm over a
16-neighbour grid graph. Two grids are used: the North Pacific basin at 2
arc-minutes, and a nest from northern California to Haida Gwaii at 15
arc-seconds, both from NOAA ETOPO 2022. The source is a rupture patch whose
length comes from Wells and Coppersmith (1994); when the earthquake's fault
plane is not yet known, both candidate planes are used, which can only make the
modelled arrival earlier.

For the 2026-11-30 event the model was checked against the official NTWC
arrival-time table (67 places, no tuning per place):

| Group | Places | Median error | Largest error |
| --- | --- | --- | --- |
| Outer coast and Alaska | 53 | 4.7 min | 72.8 min |
| Salish Sea and Puget Sound | 14 | 5.0 min | 41.1 min |

The large misses are places the grids cannot resolve: British Columbia inlets,
and Oak Harbor and La Conner, which sit behind Deception Pass and the Swinomish
Channel. Each arrival time is shown with a range: the larger of 10 minutes or 5
percent of the travel time on the open coast, and the larger of 20 minutes or 8
percent in sheltered inland water. 91 percent of the official times fall inside
these ranges.

**Wave size.** Two independent methods are run and the envelope is reported as
low, central and high, at least a factor of 3 either side of central:

- Method E, empirical: Abe's relation between magnitude, distance and coastal
  tsunami height.
- Method P, physical: seafloor movement from an Okada (1985) elastic
  dislocation for each candidate fault plane, spread with distance, corrected
  for direction relative to the fault and for dispersion, and carried to the
  shore with Green's law.

A location's band uses the official thresholds (advisory from 0.3 m, warning
from 1.0 m, NWS Instruction 10-701) and is set by the high end of its range.
Method P has not been validated against past events and is expected to run
high far from the source, so its high end is deliberately wide. Every
assumption is listed in `out\impact_estimate.json`. The estimate is always
shown beside the official status, never in place of it.

## Limits

- Locations: US Tribal areas from the US Census Bureau (names and area types
  are the Census Bureau's); British Columbia First Nations from Indigenous
  Services Canada locations and Natural Resources Canada reserve lands. A
  boundary here is a representation, not a statement of jurisdiction.
- For a US area the arrival time is the earliest point along its shoreline. For
  a BC First Nation it is the community location, or the nearest coastal
  reserve land when the community location is inland.
- Official hazard zones are loaded for Oregon and Washington, distant (Alaska)
  scenarios only. They are context, not the expected inundation for an event.
- Narrow channels and harbours below the grid resolution are not resolved.
- Sheltered-water wave sizes are poorly constrained by these methods.
- DART buoy positions are not shown yet.

## Embedding

```html
<div id="tsunami"></div>
<script type="module">
  import { mount } from "./web/embed.js";
  const view = mount(document.getElementById("tsunami"), { apiBase: "/api", region: "WA" });
  // view.destroy() removes it again
</script>
```

`web/iframe.html` is a ready-made page for an iframe. The map library
(MapLibre GL JS 6.14.0, BSD-3-Clause) is vendored in `web/vendor`; nothing is
loaded from a CDN.

## Layout

    src/tsunami/foundation/   bathymetry grids, Tribal location layer, basemap, hazard zones
    src/tsunami/ingest/       source adapters, cache, replay
    src/tsunami/physics/      travel time, rupture, amplitude, impact
    src/tsunami/pipeline/     model runs, static maps, snapshot
    src/tsunami/api/          precedence rule, payloads, local server
    web/                      map page and embed wrapper

## Data sources

NOAA / NWS National Tsunami Warning Center; National Weather Service API
(tsunami and coastal alerts); Environment and Climate Change Canada weather
alerts for British Columbia (contains information licensed under the Open
Government Licence - Canada); U.S. Geological Survey earthquake catalog; NOAA CO-OPS tide gauges; NOAA NDBC
DART buoys; NOAA NCEI ETOPO 2022 (DOI 10.25921/fd45-gt74); Natural Earth;
U.S. Census Bureau TIGER/Line 2024 AIANNH and 2024 county boundaries;
Indigenous Services Canada and Natural Resources Canada through the ATNI
Cascadia Nation registry (contains information licensed under the Open
Government Licence - Canada); Province of British Columbia, Emergency
Management and Climate Readiness response regions (Open Government Licence -
British Columbia); Oregon DOGAMI Open-File Report O-13-19; Washington
Geological Survey Digital Data Series 22; Overture Maps Foundation buildings
(OpenStreetMap contributors, Microsoft Global ML Building Footprints, Esri
Community Maps contributors, City of Vancouver, USGS 3D Elevation Program).

## Acknowledgements

Background photograph on the map page: Patrick Freeland.

## License

PolyForm Noncommercial License 1.0.0. See `LICENSE.md` in the repository root.
The building database published beside the page (`tsunami/data/buildings/`) is under
the Open Database License 1.0; see the README.txt in that folder.
