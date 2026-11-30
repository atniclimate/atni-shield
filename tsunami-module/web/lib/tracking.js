// View model for the "Local Tsunami Hazard Tracking" panel: one selected
// Tribal location, its official status, and the tiles the reference dashboard
// left as "Awaiting ...": model output, gauge feed and hazard-zone layer.
//
// A tile whose data is null says "not reported", "not estimated" or
// "not loaded for this area". It never shows a placeholder number.

import { UNOFFICIAL_LABEL, levelLong } from "./levels.js";
import { NOT_ESTIMATED, NOT_REPORTED, fmtText, isNumber } from "./format.js";
import { countdown, fmtUtc } from "./time.js";
import { HAZARD_ZONE_CAVEAT, OFFICIAL_FIRST_NOTE } from "./status.js";

export const NOT_LOADED = "not loaded for this area";

// Wording lifted from the reference dashboard (SETTING_TEXT), keyed by the
// pipeline's water_class.
export const SETTING_TEXT = {
  open: {
    label: "Open coast",
    text: "First arrival comes earliest on the open coast. Later waves can be larger than the first, and strong currents can last for hours."
  },
  sheltered: {
    label: "Sheltered inland waters",
    text: "Arrival here lags the outer coast, often by one to two hours or more. Wave size in sheltered water is hard to estimate; currents in passes, marinas, and river mouths are a main concern."
  }
};

export const WHAT_TO_DO =
  "A Warning means move inland or to high ground now. An Advisory means stay out of the water and away from " +
  "beaches, docks, and harbors. A Watch means stay tuned and be ready to act. Follow instructions from your " +
  "Tribal or local emergency management office.";

export function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Nearest stations (station view models) to a point, closest first.
export function nearestStations(stations, lat, lon, count = 2) {
  if (!isNumber(lat) || !isNumber(lon)) return [];
  return (stations || [])
    .filter((s) => s.lat !== null && s.lon !== null)
    .map((s) => ({ station: s, km: haversineKm(lat, lon, s.lat, s.lon) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, count);
}

// Nearest Tribal location (site view) to a point, with its distance.
export function nearestSite(views, lat, lon) {
  if (!isNumber(lat) || !isNumber(lon)) return null;
  let best = null;
  for (const v of views || []) {
    if (v.lat === null || v.lon === null) continue;
    const km = haversineKm(lat, lon, v.lat, v.lon);
    if (!best || km < best.km) best = { site: v, km };
  }
  return best;
}

export const GEO_PRIVACY = "Your position stays in this browser: it is not sent to the data service or anywhere else, and it is not saved.";

// What the "My location" button says. `result` is one of
//   { kind: "ok", nearest: { site, km } | null, outside: bool }
//   { kind: "insecure" | "unsupported" | "denied" | "unavailable" | "timeout" }
export function geoMessage(result) {
  const r = result || {};
  if (r.kind === "far") {
    const km = r.nearest ? Math.round(r.nearest.km) : null;
    return {
      ok: true,
      text: "Your location is " + (km === null ? "far" : "about " + km + " km") + " from the nearest place in this list" +
        (r.nearest ? " (" + r.nearest.site.name + (r.nearest.site.state ? ", " + r.nearest.site.state : "") + ")" : "") +
        ". Nothing was selected: an arrival time for a place that far away would not be yours. " + GEO_PRIVACY
    };
  }
  if (r.kind === "ok") {
    const near = r.nearest
      ? "Nearest location in the list: " + r.nearest.site.name + (r.nearest.site.state ? " (" + r.nearest.site.state + ")" : "") +
        ", about " + (r.nearest.km < 1 ? "under 1 km" : Math.round(r.nearest.km) + " km") + " away. It is now selected."
      : "No Tribal location is loaded to compare with.";
    const where = r.outside
      ? "Your location is outside the area this map covers, so the map was not moved. "
      : "Your location is marked on the map. ";
    return { ok: true, text: where + near + " " + GEO_PRIVACY };
  }
  if (r.kind === "insecure") {
    return { ok: false, text: "Location is not available because this page was not opened in a secure context (https, or localhost / 127.0.0.1). Choose your location from the search box instead." };
  }
  if (r.kind === "unsupported") {
    return { ok: false, text: "This browser does not offer location services. Choose your location from the search box instead." };
  }
  if (r.kind === "denied") {
    return { ok: false, text: "Location permission was denied. Nothing was read. To use this button, allow location for this page in the browser's site settings, or choose your location from the search box." };
  }
  if (r.kind === "timeout") {
    return { ok: false, text: "The device did not give a location in time. Try again, or choose your location from the search box." };
  }
  return { ok: false, text: "The device could not determine a location (location services may be off). Choose your location from the search box instead." };
}

// Generic official pointers by region (the ones the reference already links).
export function regionLink(site) {
  if (site.state === "BC") return { url: "https://www.emergencyinfobc.gov.bc.ca", label: "EmergencyInfoBC alerts" };
  if (site.state === "WA") return { url: "https://mil.wa.gov/tsunami", label: "Washington tsunami information and maps" };
  if (site.state === "OR") return { url: "https://www.oregontsunami.org", label: "Oregon tsunami evacuation maps" };
  return { url: "https://www.tsunami.gov", label: "Official status at tsunami.gov" };
}

function officialClass(levelKey) {
  if (levelKey === "warning") return "track-alert";
  if (levelKey === "advisory" || levelKey === "watch") return "track-watch";
  if (levelKey === "no_threat") return "track-ok";
  if (levelKey === "information") return "";
  return "track-unknown";
}

function kmText(km) {
  return km < 1 ? "under 1 km" : Math.round(km) + " km";
}

// site: a view model from lib/sites.js. ctx: { state, stations, hazard, nowMs }.
export function trackingView(site, ctx) {
  const c = ctx || {};
  const state = c.state || null;
  const official = state && state.official ? state.official : null;
  if (!site) {
    return {
      selected: false,
      locationName: "Select a Tribe above",
      prompt: "Select a Tribal community above to see the official alert status, earliest possible wave arrival, and local setting for that area."
    };
  }

  // 0. Official status, full width, first.
  const bulletin = official
    ? fmtText(official.center, "centre " + NOT_REPORTED) + ", " +
      (isNumber(official.message_number) ? "message " + official.message_number : "message number " + NOT_REPORTED) +
      ", issued " + fmtUtc(official.issued)
    : "no official bulletin received";
  const officialTile = {
    key: "official",
    wide: true,
    cls: officialClass(site.officialKey),
    label: "Official tsunami alert status here",
    levelKey: site.officialKey,
    value: site.officialLong,
    sub: ["Basis: " + site.officialBasis + ".", site.zoneNote, "Bulletin: " + bulletin + ".", OFFICIAL_FIRST_NOTE + "."]
  };

  // Model band beside it, whenever it is higher than official or there is no
  // ranked official level. Both stay on screen.
  let modelBeside = null;
  if (site.showBoth || site.displayIsModel) {
    modelBeside = {
      key: "model_beside",
      wide: true,
      cls: "track-model",
      label: UNOFFICIAL_LABEL,
      levelKey: site.modelKey,
      value: "Model: " + site.modelBandText,
      unofficial: true,
      sub: [
        "Estimated amplitude " + (site.hasAmplitude ? site.amplitudeText : NOT_ESTIMATED) + ".",
        site.relationText,
        "The official status above is not changed by this estimate."
      ]
    };
  }

  // 1. Earliest possible arrival.
  const ev = state && state.event ? state.event : null;
  const mag = ev && isNumber(ev.magnitude) ? " (M " + ev.magnitude.toFixed(1) + " event)" : "";
  const cd = countdown(site.etaUtc, c.nowMs);
  const arrival = {
    key: "arrival",
    label: "Earliest possible arrival" + mag,
    unofficial: true,
    cls: site.etaMs === null ? "track-pending" : "",
    value: site.etaText,
    sub: site.etaMs === null
      ? ["No arrival time could be modelled for this location."]
      : [
        cd.text.charAt(0).toUpperCase() + cd.text.slice(1) + ". Local time " + site.etaLocalText + " (" + site.etaWindowText + ").",
        site.etaScope ? "Measured at: " + site.etaScope + "." : "Measurement point: " + NOT_REPORTED + ".",
        "This is the earliest a wave could arrive if one was generated. It is not a forecast that a wave is coming.",
        "Method: " + site.methodText + "."
      ]
  };

  // 2. Official forecast start times carried by the bulletin.
  const starts = official && Array.isArray(official.forecast_start) ? official.forecast_start : [];
  const forecast = {
    key: "forecast",
    label: "Official forecast start times (bulletin)",
    cls: starts.length ? "" : "track-pending",
    value: starts.length ? starts.length + " forecast point" + (starts.length === 1 ? "" : "s") + " in the bulletin" : NOT_REPORTED,
    sub: starts.length
      ? starts.map((f) => fmtText(f.site) + ": " + fmtUtc(f.time_utc) + (f.time_text ? " (" + f.time_text + ")" : ""))
        .concat(["These are the points the bulletin names. They may be far from this location."])
      : ["The official bulletin lists no forecast start times."]
  };

  // 3. Local setting.
  const settingText = SETTING_TEXT[site.waterClassRaw] || null;
  const setting = {
    key: "setting",
    label: "Local setting",
    cls: settingText ? "" : "track-pending",
    value: settingText ? settingText.label : NOT_REPORTED,
    sub: (settingText ? [settingText.text] : ["The site layer does not say whether this is open coast or sheltered water."])
      .concat(["Nearest tidal-water cell in the model grid: " + site.wetCellText + " from the site boundary."])
  };

  // 4. Model output (was "Awaiting model output").
  const model = {
    key: "model",
    label: "Estimated wave height range",
    unofficial: true,
    cls: site.hasAmplitude ? "" : "track-pending",
    value: site.hasAmplitude ? site.amplitudeText : NOT_ESTIMATED,
    sub: site.hasAmplitude || site.modelBand !== null
      ? [
        "Model band: " + site.modelBandText + (site.modelBand !== null ? " (set by the high end of the range)" : "") + ".",
        site.hasAmplitude ? "Range from the " + site.amplitudeMethodText + "." : "Amplitude range: " + NOT_ESTIMATED + ".",
        site.relationText
      ]
      : ["No model amplitude estimate is available for this location."]
  };
  const modelNotes = site.notes.filter((n) => n.indexOf("Low-lying flag") !== 0 && n !== "Flagged low-lying." && n !== "Not flagged low-lying.");
  if (modelNotes.length) model.sub.push("Notes: " + modelNotes.join(" | "));

  // 5. Live gauge feed (was "Awaiting live gauge feed").
  const near = nearestStations(c.stations, site.lat, site.lon, 2);
  const gauge = {
    key: "gauge",
    label: "Nearest tide gauge",
    cls: near.length ? (near[0].station.statusKey === "ok" ? "" : "track-unknown") : "track-pending",
    value: near.length ? near[0].station.name + " - " + near[0].station.statusWord : NOT_REPORTED,
    statusKey: near.length ? near[0].station.statusKey : null,
    stationId: near.length ? near[0].station.id : null,
    sub: near.length
      ? near.map((n) => n.station.name + " (" + n.station.kind.toLowerCase() + ", " + kmText(n.km) + " away, " + n.station.statusWord +
          "): latest level " + n.station.levelText + ", detided residual " + n.station.residualText +
          ", newest sample " + n.station.recordTime + ", age " + n.station.age + "." +
          (n.station.caution ? " Caution: " + n.station.caution : ""))
        .concat(["Instrument observations. A distant gauge may not show what happens here."])
      : ["No gauge or buoy observations were received."]
  };

  // 6. Hazard-zone layer (was "Awaiting hazard-zone layer").
  const hazardCount = c.hazard && Array.isArray(c.hazard.features) ? c.hazard.features.length : 0;
  const hazard = {
    key: "hazard",
    label: "Official hazard zone",
    cls: site.lowLying === null ? "track-pending" : site.lowLying ? "track-watch" : "",
    value: site.lowLying === true ? "Flagged low-lying" : site.lowLying === false ? "Not flagged low-lying" : NOT_LOADED,
    hazardLayerLoaded: hazardCount > 0,
    sub: [
      site.lowLyingNote ? "Low-lying check: " + site.lowLyingNote + "." : (site.lowLying === null ? "Low-lying check: " + NOT_REPORTED + "." : null),
      hazardCount > 0
        ? "Official hazard-zone polygons are loaded for the map (" + hazardCount + "). They are published planning zones, " + HAZARD_ZONE_CAVEAT + "."
        : "Official hazard-zone layer: " + NOT_LOADED + ". When it is shown it is a published planning zone, " + HAZARD_ZONE_CAVEAT + "."
    ].filter(Boolean)
  };

  return {
    selected: true,
    locationName: site.nameFull + (site.state ? " (" + site.state + ")" : ""),
    official: officialTile,
    modelBeside,
    tiles: [arrival, forecast, setting, model, gauge, hazard],
    inconsistency: site.inconsistency,
    whatToDo: WHAT_TO_DO,
    link: regionLink(site),
    officialLevelLong: levelLong(site.officialLevel)
  };
}
