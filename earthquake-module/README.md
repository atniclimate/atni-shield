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

- **Earthquakes.** The live view shows the past ten days of earthquakes. Markers grow with magnitude and change continuously from yellow at magnitude 2 or below, through orange at 4, to red at 6 and above. Magnitude 8 and larger earthquakes have a pulsing red ring, which stays still when reduced motion is enabled. Gray marks an unreported magnitude. All markers fade over ten days from the earthquake's origin time. [USGS GeoJSON summary feed](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php)
- **Feed status.** The browser checks USGS on opening and every five minutes while visible. Markers age every 30 seconds between updates. A delayed feed shows the last covered time beside the count. If no observations remain in an incomplete window, the count reads “unknown.” If the device clock lags the feed, live time advances from the USGS issue time and the monitor flags the discrepancy.
- **30-day replay.** Choose **Play** to watch earthquakes appear from 30 days ago through the present in about 42 seconds. Drag the slider to a time or use the arrow keys to step by one minute. Selecting an earthquake pauses playback. The globe, event list, counts and event search follow the selected UTC time. Replay uses earthquakes that originated within the available 30-day catalog. Detail shows the latest published reports for the selected event. Choose **Live** at any time to return to the current feed. Playback also returns to Live when it reaches the present.
- **Coverage.** The monitoring footprint includes continental North America, Central America, Greenland, the Caribbean, the Aleutians, Alaska’s St. Lawrence Island and adjacent offshore areas. Its offshore edges are approximate. Hawaii lies outside the footprint. Catalog completeness varies with regional detection and reporting.
- **Event messages.** Detail retrieves products attached to the selected USGS event. It shows the published ShakeAlert post-alert summary and wireless alert delivery text, or the published PAGER impact assessment, when available. Each product carries its own update time and link. This viewer displays published records and should not be used for earthquake early warning. [USGS event detail format](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson_detail.php) · [USGS notification products](https://earthquake.usgs.gov/ens/help_product)
- **Stations.** The reference layer includes open station epochs in a dated EarthScope inventory snapshot for four networks. Select a station to see its code, source record and snapshot date. The inventory has no live instrument health or waveform measurements. [EarthScope FDSN station service](https://service.earthscope.org/fdsnws/station/docs/1/help/) · [IU](https://www.fdsn.org/networks/detail/IU/) · [II](https://www.fdsn.org/networks/detail/II/) · [US](https://www.fdsn.org/networks/detail/US/) · [CN](https://www.fdsn.org/networks/detail/CN/)
- **Search.** Enter a place name, station code or USGS event ID. Event search accepts IDs from contributing networks as well as the current USGS preferred ID. **Refresh** retries the place and station index after a failed load. [USGS event identifiers](https://earthquake.usgs.gov/data/comcat/data-eventterms.php#id)
- **Places and terrain.** The bundled Natural Earth gazetteer contains selected populated places. Natural Earth 1:50m land polygons and NOAA relief provide geographic context. Terrain tiles stop at zoom 3 and are enlarged for closer views. [Natural Earth public-domain data](https://www.naturalearthdata.com/about/terms-of-use/) · [NOAA ETOPO 2022](https://doi.org/10.25921/fd45-gt74)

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
