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
  always visible, with its message number, issue time and "data as of".
- The earthquake: epicentre, magnitude, origin time, and the candidate rupture.
- When a wave could reach each Tribal location if a tsunami was generated, as a
  time with a range, plus the advancing wavefront on a map with a time slider.
- A bounded estimate of how large a wave could be at each location, as a range
  with the method named, mapped to a band that mirrors the official levels.
- Tide gauge and DART buoy readings where they are available, with each source
  marked ok, stale or unavailable.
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
   reviews them and decides what to send.

## Set up (once)

Commands are for PowerShell 7 on Windows, run from this folder. You need
Python 3.11 or newer and [uv](https://docs.astral.sh/uv/).

```powershell
uv venv --python 3.11 .venv
uv pip install --python .venv\Scripts\python.exe -e ".[dev]"
```

What it does: makes a private Python environment in `.venv` and installs the
module and its libraries into it. Nothing is installed system-wide.
Expected output: a list of installed packages ending with `atni-shield-tsunami`.

```powershell
.venv\Scripts\python.exe -m tsunami.cli build-data
```

What it does: downloads the public inputs into `data\cache` (about 45 MB:
ETOPO 2022 bathymetry subsets and Natural Earth land), builds the two
bathymetry grids, builds the Tribal location layer from the US Census
TIGER/Line AIANNH file, and writes `data\cache\MANIFEST.json` with the source,
retrieval time, checksum and license of every file.
Expected output: a `have` or `fetch` line per download, `grid A`, `grid B`,
`sites -> 146 coastal features`, and `manifest -> ...`. Takes about a minute.
The AIANNH file is read from `H:\raw-data\census-tiger\TIGER2024-AIANNH`; set
the environment variable `TSUNAMI_AIANNH_ZIP` to point somewhere else.

## Run it

### 1. Start the live map

```powershell
.venv\Scripts\python.exe -m tsunami.cli serve
```

What it does: starts a local server on this computer only (127.0.0.1), fetches
the current official bulletin, looks for an open tsunami-capable earthquake,
runs the model for it, and keeps polling: bulletins every 60 seconds, tide
gauges every 120 seconds.
Expected output: `starting in live mode`, then `map: http://127.0.0.1:8787/`.
Open that address in a browser. The first model run takes about 15 seconds.
Stop with Ctrl+C. To follow one earthquake, add `--event-id us6000uee5` (the
USGS event id).

### 2. Replay a recorded event with no network

```powershell
.venv\Scripts\python.exe -m tsunami.cli replay
```

What it does: runs the whole pipeline (earthquake record, official bulletin,
gauges, travel time, impact estimate, map) from the files in `fixtures\` for
the 2026-11-30 Rat Islands M7.4 earthquake. It touches no network.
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
`out\isochrones.geojson`. Expected output: about ten seconds of progress, then
the validation table against the official NTWC arrival times.

```powershell
.venv\Scripts\python.exe -m pytest
```

What it does: runs the Python tests. Expected output: a row of dots and
`N passed`.

```powershell
node --test tests\web
```

What it does: runs the map's logic tests with Node's built-in test runner.
Expected output: `# pass N` and `# fail 0`.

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

## How the numbers are made

**Arrival time.** A tsunami in deep water travels at the long-wave speed,
the square root of gravity times depth. The module finds the shortest travel
time from the rupture to every wet cell with Dijkstra's algorithm over a
16-neighbour grid graph. Two grids are used: the North Pacific basin at 2
arc-minutes and a Pacific Northwest nest at 15 arc-seconds, both from NOAA
ETOPO 2022. The source is a rupture patch whose length comes from Wells and
Coppersmith (1994); when the earthquake's fault plane is not yet known, both
candidate planes are used, which can only make the modelled arrival earlier.

For the 2026-11-30 event the model was checked against the official NTWC
arrival-time table (67 places, no tuning per place):

| Group | Places | Median error | Largest error |
| --- | --- | --- | --- |
| Outer coast and Alaska | 53 | 4.7 min | 75.7 min |
| Salish Sea and Puget Sound | 14 | 5.0 min | 41.1 min |

The large misses are places the grids cannot resolve: British Columbia inlets,
and Oak Harbor and La Conner, which sit behind Deception Pass and the Swinomish
Channel. Each arrival time is shown with a range: the larger of 10 minutes or 5
percent of the travel time on the open coast, and the larger of 20 minutes or 8
percent in sheltered inland water.

**Wave size.** See `out\impact_estimate.json` for the methods, their sources
and every assumption. Two independent methods are run and the envelope is
reported as low, central and high, at least a factor of 3 either side of
central. A location's band is set by the high end of its range. The estimate
is coarse by design and is always shown beside the official status, never in
place of it.

## Limits

- British Columbia First Nations are not in the location layer yet. No
  locations are invented; the layer waits for a public source supplied by ATNI.
- Location names and area types are the US Census Bureau's (TIGER/Line 2024
  AIANNH). A boundary here is a statistical representation, not a statement of
  jurisdiction.
- Official hazard zones are loaded for Oregon only (DOGAMI distant-tsunami
  evacuation zone). They are context, not the expected inundation for an event.
- Narrow channels and harbours below the grid resolution are not resolved.
- Sheltered-water wave sizes are poorly constrained by these methods.

## Embedding

```html
<div id="tsunami"></div>
<script type="module">
  import { mount } from "./web/embed.js";
  mount(document.getElementById("tsunami"), { apiBase: "/api", region: "WA" });
</script>
```

`web/iframe.html` is a ready-made page for an iframe. The map library
(MapLibre GL JS) is vendored in `web/vendor`; nothing is loaded from a CDN.

## Layout

    src/tsunami/foundation/   bathymetry grids, Tribal location layer, basemap, hazard zones
    src/tsunami/ingest/       source adapters, cache, replay
    src/tsunami/physics/      travel time, rupture, amplitude, impact
    src/tsunami/pipeline/     model runs, static maps, snapshot
    src/tsunami/api/          precedence rule, payloads, local server
    web/                      map UI and embed wrapper

## Data sources

NOAA / NWS National Tsunami Warning Center; U.S. Geological Survey earthquake
catalog; NOAA CO-OPS tide gauges; NOAA NDBC DART buoys; NOAA NCEI ETOPO 2022
(DOI 10.25921/fd45-gt74); Natural Earth; U.S. Census Bureau TIGER/Line 2024
AIANNH; Oregon DOGAMI Open-File Report O-13-19.

## License

PolyForm Noncommercial License 1.0.0. See `LICENSE.md` in the repository root.
