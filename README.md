# ATNI-SHIELD

**Severe Hazards Intelligence & Emergency Logistics Dashboard**

ATNI-SHIELD is a hazards dashboard for Tribal Nations and coastal communities in the Pacific Northwest, built by
the Affiliated Tribes of Northwest Indians (ATNI). It brings official alerts, instrument observations and public
reference data into one place so that emergency managers can see what is happening and plan a response.

The public site has two specialist viewers. The tsunami viewer tracks warning-center bulletins and water-level observations. The earthquake viewer maps USGS events and supports historical replay.

[Open the SHIELD project page](https://atniclimate.github.io/atni-shield/)

## Modules

| Module | Folder | Status |
| --- | --- | --- |
| Tsunami | [Tsunami module](tsunami-module/README.md) | [Open the tsunami alert and tracking view](https://atniclimate.github.io/atni-shield/tsunami/) |
| Earthquakes | [Earthquake module](earthquake-module/README.md) | [Open the North American earthquake map](https://atniclimate.github.io/atni-shield/earthquakes/) |

### Tsunami Module

A standalone tsunami alert and tracking view that can be embedded in other pages and keeps working offline. It
reads public data only.

- **Official status wins.** NTWC and PTWC bulletins come first, then instrument observations (DART buoys and tide
  gauges), then the module's own estimates. The module never shows an alert level lower than the current official
  one, and it never issues, cancels or downgrades an alert.
- **Estimates carry a range and a method.** Any model number is shown as a range with the method that produced
  it, and is labeled as unofficial.
- **Missing values stay missing.** A time, height or status that has not been reported is shown as not reported.
- **Nothing is sent automatically.** The module produces maps, tables and files for a person to review and share.

## Not an official warning source

SHIELD does not replace official warnings. For tsunami alerts, go to [tsunami.gov](https://www.tsunami.gov) and
follow your local emergency management agency. If you feel strong shaking near the coast, or see the water pull
back suddenly, move to high ground at once without waiting for an alert.

## License

ATNI-SHIELD is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). You may use, study
and share it for noncommercial purposes. Any copy you share must include the license terms and the
`Required Notice` line naming the Affiliated Tribes of Northwest Indians (ATNI) and Patrick Freeland. For
commercial use, contact ATNI.
