# SHIELD Earthquakes

[Open the earthquake map on SHIELD](https://atniclimate.github.io/atni-shield/earthquakes/).

A North American earthquake monitor for ATNI SHIELD. It uses the tsunami module's vendored MapLibre globe, projection, and fonts. Land elevation and hillshade come from NOAA ETOPO 2022. Select an epicenter to zoom to it and open its Detail panel. The event list provides the same action by keyboard.

## Run locally

From the repository root, start a static server. Keep the two module directories together so their shared assets resolve.

```powershell
python -m http.server 8000 --bind 127.0.0.1
```

Open [SHIELD Earthquakes on localhost](http://127.0.0.1:8000/earthquake-module/). A WebGL 2 browser provides the globe. Place search, event selection and official reports also work through the console when globe rendering is unavailable.

## Read the map

- **Earthquakes.** The browser checks the USGS all-magnitudes catalog on opening and every five minutes while the page is visible. Red dots grow with reported magnitude and fade linearly from origin time to ten days. The monitor refreshes marker ages every 30 seconds while visible. The counts, list and map cover the same window. The feed timestamp is in UTC. An outage leaves the last successful catalog visible for the remainder of its window. [USGS GeoJSON summary feed](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php)
- **Coverage.** The monitoring footprint includes continental North America, Central America, Greenland, the Caribbean, the Aleutians and adjacent offshore areas. Its offshore edges are approximate. Hawaii lies outside the footprint. Catalog completeness varies with regional detection and reporting.
- **Event messages.** Detail retrieves products attached to the selected USGS event. It shows the published ShakeAlert post-alert summary and wireless alert delivery text, or the published PAGER impact assessment, when available. Each product carries its own update time and link. This viewer displays published records and should not be used for earthquake early warning. [USGS event detail format](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson_detail.php) · [USGS notification products](https://earthquake.usgs.gov/ens/help_product)
- **Stations.** The reference layer includes open station epochs in a dated EarthScope inventory snapshot for four networks. Select a station to see its code, source record and snapshot date. The inventory has no live instrument health or waveform measurements. [EarthScope FDSN station service](https://service.earthscope.org/fdsnws/station/docs/1/help/) · [IU](https://www.fdsn.org/networks/detail/IU/) · [II](https://www.fdsn.org/networks/detail/II/) · [US](https://www.fdsn.org/networks/detail/US/) · [CN](https://www.fdsn.org/networks/detail/CN/)
- **Places and terrain.** Place, station and event searches run in the browser. The bundled Natural Earth gazetteer contains selected populated places. Natural Earth 1:50m land polygons and NOAA relief provide geographic context. Terrain tiles stop at zoom 3 and are enlarged for closer views. [Natural Earth public-domain data](https://www.naturalearthdata.com/about/terms-of-use/) · [NOAA ETOPO 2022](https://doi.org/10.25921/fd45-gt74)

## Verify

From `earthquake-module`, use Node 22 or newer. The catalog tests use the Node standard library. The focused browser test uses Chromium and a local HTTP server on an ephemeral port. Its fixtures exercise the normal entry point, GPU rendering, map selection, search, detail messages, a mobile viewport, catalog failure and recovery.

```powershell
npm test
npm ci
npx playwright install chromium
npm run test:browser
```

Set `SHIELD_LIVE_VERIFY=1` for the optional browser check against the current USGS catalog and event detail service.
Set `SHIELD_PAGES_URL` to the published SHIELD homepage to run that check through its module links.

## Refresh the reference assets

Run `node scripts/reference.mjs` from this module to regenerate the public station and place index. The index records its retrieval date and exact source URLs. The pinned gazetteer is Natural Earth v5.1.2.

The globe uses a copy of the tsunami foundation's public Natural Earth land file. Its SHA-256 is `e874b27a51d146452be360cafb3cc50c86001074a67d534113e6534682f9826b`. To rebuild the bundled Terrarium tiles, install NumPy, netCDF4 and Pillow in a Python environment and run the command below with the NOAA global 60 arc-second ice-surface grid. The generator samples the surface in Web Mercator and suppresses underwater relief. [NOAA source NetCDF](https://www.ngdc.noaa.gov/thredds/fileServer/global/ETOPO2022/60s/60s_surface_elev_netcdf/ETOPO_2022_v1_60s_N90W180_surface.nc)

```powershell
python scripts/terrain.py path/to/ETOPO_2022_v1_60s_N90W180_surface.nc
```

Required Notice: Copyright (c) 2026 Affiliated Tribes of Northwest Indians (ATNI) and Patrick Freeland
