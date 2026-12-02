// View model for Tribal locations: what a row, a popup and a marker show.
//
// Binding rule 1: the level a site is coloured by is `display_level` exactly
// as the API sends it. The precedence rule lives in the API
// (tsunami.api.precedence). This file does not derive levels. It carries one
// guard: if a payload ever arrives with a display level that ranks below the
// official level, the official level is shown and the row says the data was
// inconsistent. The UI never shows less than the official level.

import {
  UNOFFICIAL_LABEL, compareLevels, levelKey, levelRank, levelShort, levelLong, modelBandLabel
} from "./levels.js";
import {
  NOT_ESTIMATED, NOT_REPORTED, fmtAmplitudeMethods, fmtAmplitudeRange, fmtArrivalRange, fmtDistanceM,
  fmtEtaWindow, fmtText, isNumber
} from "./format.js";
import { countdown, fmtUtcShort, parseTime } from "./time.js";

export const REGIONS = [
  { id: "all", label: "All regions" },
  { id: "AK", label: "Alaska" },
  { id: "BC", label: "British Columbia" },
  { id: "WA", label: "Washington" },
  { id: "OR", label: "Oregon" },
  { id: "CA", label: "California" }
];

export function regionLabel(id) {
  const r = REGIONS.find((x) => x.id === id);
  return r ? r.label : String(id);
}

export function normalizeRegion(id) {
  if (typeof id !== "string") return "all";
  const up = id.trim().toUpperCase();
  if (up === "ALL" || up === "") return "all";
  return REGIONS.some((r) => r.id === up) ? up : "all";
}

const BASIS_TEXT = {
  nws_zone: "NWS forecast zone alert for this site's zone",
  state_text: "bulletin alert area that names this state (coarse: it may apply to only part of the state)",
  elsewhere_statement: "bulletin statement for coasts outside the alert areas",
  not_reported: "not reported"
};

const RELATION_TEXT = {
  // "above", "below", "same as": the model's band words are "higher", "middle", "lower".
  model_higher: "The model estimate is above the official level. Both are shown.",
  model_lower: "The model band is below the official level. The official level stands.",
  same: "The model band is the same as the official level (official \"no threat\" beside \"Model: lower\" also counts: neither reaches an alert level).",
  no_model: "No model amplitude estimate for this site.",
  no_official: "No official level was reported for this region."
};

export function relationText(relation) {
  if (relation === null || relation === undefined) return "Relation between official and model: not reported.";
  return RELATION_TEXT[relation] || "Relation between official and model: " + String(relation) + ".";
}

export function basisText(basis) {
  if (basis === null || basis === undefined) return NOT_REPORTED;
  return BASIS_TEXT[basis] || String(basis);
}

// Build the view model for one site from its feature properties.
export function siteView(props) {
  const p = props || {};
  const official = p.official_level === undefined ? null : p.official_level;
  const band = p.model_band === undefined ? null : p.model_band;
  const hasBand = band !== null && band !== "";
  const officialRanked = levelRank(official) !== null;

  let display = p.display_level === undefined ? null : p.display_level;
  let inconsistency = null;
  if (display === null || display === "") {
    display = official === null ? "not_reported" : official;
    inconsistency = "The data service sent no display level for this site. The official level is shown.";
  } else if (officialRanked) {
    const cmp = compareLevels(display, official);
    if (cmp === null || cmp < 0) {
      inconsistency = "The data service sent a display level (" + String(display) +
        ") below the official level. The official level is shown.";
      display = official;
    }
  }

  // The model band fills in only when the official level has no rank, and is
  // then labeled unofficial.
  const displayIsModel = !officialRanked && hasBand && display === band;

  // Both shown side by side: model higher than official, or no ranked
  // official level to compare with. The API states the relation (it treats
  // "no threat" and "information" as the same step: neither reaches an alert
  // level), and that statement is used as sent. The page compares the two
  // levels itself only when no relation came with the place.
  const sent = p.relation === undefined || p.relation === "" ? null : p.relation;
  const cmpBand = compareLevels(band, official);
  // One exception to using the relation as sent: a model band at an action
  // level (watch, advisory, warning) that ranks above a ranked official level
  // is higher, whatever was sent. A higher model estimate is never hidden
  // behind a word like "lower" or "same".
  const actionHigher = hasBand && officialRanked && cmpBand !== null && cmpBand > 0 && levelRank(band) >= levelRank("watch");
  const rel = actionHigher ? "model_higher" : sent;
  const showBoth = hasBand && (rel === "model_higher" || rel === "no_official" ||
    !officialRanked || (rel === null && cmpBand !== null && cmpBand > 0));
  const modelLower = hasBand && !showBoth && (rel === "model_lower" || (rel === null && cmpBand !== null && cmpBand < 0));

  const amplitudeText = fmtAmplitudeRange(p.amplitude_low_m, p.amplitude_high_m);
  const hasAmplitude = amplitudeText !== NOT_ESTIMATED;
  const etaMs = parseTime(p.eta_utc);

  const notes = [];
  if (p.eta_note) notes.push(String(p.eta_note));
  if (Array.isArray(p.model_notes)) {
    for (const n of p.model_notes) if (n) notes.push(String(n));
  }
  // NWS zone check: information for the reader, never a change of level.
  let zoneNote;
  const zone = p.nws_zone ? String(p.nws_zone) : null;
  if (p.nws_zone_alerted === false) {
    zoneNote = "The alert shown at state level does not name this site's NWS forecast zone" + (zone ? " (" + zone + ")" : "") +
      ". The level shown is not changed by that.";
  } else if (p.nws_zone_alerted === true) {
    zoneNote = "This site's NWS forecast zone" + (zone ? " (" + zone + ")" : "") + " is named in an active NWS alert.";
  } else {
    zoneNote = "NWS forecast zone check: not reported" + (zone ? " (zone " + zone + ")" : "") + ".";
  }
  if (p.local_source === true) notes.push("Local source: the earthquake is close to this location.");
  if (p.low_lying === true) notes.push("Flagged low-lying.");
  else if (p.low_lying === false) notes.push("Not flagged low-lying.");
  else notes.push("Low-lying flag: not evaluated.");

  return {
    id: p.site_id,
    name: fmtText(p.name, "name not reported"),
    nameFull: fmtText(p.name_full, fmtText(p.name, "name not reported")),
    areaType: fmtText(p.area_type),
    state: p.state === undefined ? null : p.state,
    stateText: fmtText(p.state),
    lon: isNumber(p.shore_lon) ? p.shore_lon : null,
    lat: isNumber(p.shore_lat) ? p.shore_lat : null,

    displayLevel: display,
    displayKey: levelKey(display),
    displayShort: levelShort(display),
    displayIsModel,
    inconsistency,

    officialLevel: official,
    officialKey: levelKey(official),
    officialShort: levelShort(official),
    officialLong: levelLong(official),
    officialBasis: basisText(p.official_basis),

    modelBand: hasBand ? band : null,
    modelKey: hasBand ? levelKey(band) : null,
    modelBandText: modelBandLabel(band),
    modelLabel: UNOFFICIAL_LABEL,
    showBoth,
    modelLower,
    relation: rel,
    relationText: relationText(rel === null ? undefined : rel),

    amplitudeText,
    hasAmplitude,
    amplitudeMethodText: hasAmplitude ? fmtAmplitudeMethods(p.amplitude_methods) : null,

    etaMs,
    etaMinutes: isNumber(p.eta_minutes) ? p.eta_minutes : null,
    etaUtc: p.eta_utc === undefined ? null : p.eta_utc,
    // The model's arrival range from its earliest and latest times (lib/format.js
    // fmtArrivalRange): in full, and compact where a row is short. An older payload keeps
    // the "+/- N min" wording, an arrival with none is "not estimated".
    etaText: fmtArrivalRange(p),
    etaShort: etaMs === null ? NOT_ESTIMATED
      : isNumber(p.eta_earliest_minutes) && isNumber(p.eta_latest_minutes) ? fmtArrivalRange(p, { compact: true })
        : fmtUtcShort(p.eta_utc) + (isNumber(p.eta_uncertainty_minutes)
          ? " +/- " + Math.round(p.eta_uncertainty_minutes) + " min" : " (range not estimated)"),
    etaWindowText: fmtEtaWindow(p.eta_earliest_utc, p.eta_latest_utc),
    etaLocalText: etaMs === null ? NOT_ESTIMATED : fmtText(p.eta_local, "local time not reported"),
    methodText: fmtText(p.method, "method not reported"),

    adminArea: p.admin_area ? String(p.admin_area) : null,
    adminAreaType: p.admin_area_type ? String(p.admin_area_type) : null,
    // Tight forms for a row: the compact range "19:15-19:45 AKST" (an older payload:
    // "Nov 30 04:25 UTC +/-10 min"), and "11-29 19:25 AKST".
    etaRow: etaMs === null ? NOT_ESTIMATED
      : isNumber(p.eta_earliest_minutes) && isNumber(p.eta_latest_minutes) ? fmtArrivalRange(p, { compact: true })
        : fmtUtcShort(p.eta_utc) + (isNumber(p.eta_uncertainty_minutes) ? " +/-" + Math.round(p.eta_uncertainty_minutes) + " min" : " (range not estimated)"),
    etaLocalRow: etaMs === null || !p.eta_local ? null : localShort(p.eta_local),
    nwsZone: zone,
    nwsZoneAlerted: p.nws_zone_alerted === true ? true : p.nws_zone_alerted === false ? false : null,
    zoneNote,
    localSource: p.local_source === true,
    sourceName: p.source ? String(p.source) : null,
    country: p.country === undefined ? null : p.country,
    etaScope: p.eta_scope ? String(p.eta_scope) : null,
    timeZone: p.time_zone ? String(p.time_zone) : null,
    lowLying: p.low_lying === true ? true : p.low_lying === false ? false : null,
    lowLyingNote: p.low_lying_note ? String(p.low_lying_note) : null,
    waterClassRaw: p.water_class === undefined ? null : p.water_class,
    waterClass: fmtText(p.water_class),
    sheltered: p.water_class === "sheltered" || p.sheltered_water === true,
    wetCellText: fmtDistanceM(p.wet_cell_distance_m),
    wetCellFar: p.wet_cell_far === true,
    notes,
    searchText: (String(p.name || "") + " " + String(p.name_full || "")).toLowerCase()
  };
}

// regionLevelOf(code) gives the level the official message states for a
// state or province. A place never shows an official level below it: when the
// status and the place list disagree (a newer status with an older list, or a
// plain contradiction) the higher official level stands and the row says so.
export function siteViews(collection, regionLevelOf) {
  const features = collection && Array.isArray(collection.features) ? collection.features : [];
  return features.map((f) => {
    const p = f && f.properties ? f.properties : {};
    const floor = typeof regionLevelOf === "function" ? regionLevelOf(p.state) : null;
    if (levelRank(floor) === null) return siteView(p);
    const own = p.official_level === undefined ? null : p.official_level;
    const missing = own === null || own === "" || own === "not_reported";
    if (!missing && levelRank(own) !== null && levelRank(own) > levelRank(floor)) {
      // The place list gives more than the official message does for the
      // region. The higher level stays (never lower than an official source
      // has said), and the disagreement is said in neutral words.
      const view = siteView(p);
      view.regionDisagrees = true;
      view.inconsistency = "The place list gives " + levelLong(own) + " for this place; the official message gives " +
        levelLong(floor) + " for " + regionLabel(p.state) + ". The higher level is shown here. Check tsunami.gov.";
      return view;
    }
    if (!missing && (levelRank(own) === null || levelRank(own) >= levelRank(floor))) return siteView(p);
    const raised = Object.assign({}, p, { official_level: floor, relation: undefined });
    if (levelRank(p.display_level) === null || levelRank(p.display_level) < levelRank(floor)) raised.display_level = floor;
    const view = siteView(raised);
    view.regionFloor = true;
    view.inconsistency = "The official message gives " + levelLong(floor) + " for " + regionLabel(p.state) +
      ". The place list said " + (missing ? "nothing" : levelLong(own)) + ", so the level from the official message is shown.";
    return view;
  });
}

// Earliest modelled arrival first. Sites with no estimate go last, never
// first, and ties fall back to the name so the order is stable.
export function sortByEta(views) {
  return views.slice().sort((a, b) => {
    if (a.etaMs === null && b.etaMs === null) return a.name.localeCompare(b.name);
    if (a.etaMs === null) return 1;
    if (b.etaMs === null) return -1;
    if (a.etaMs !== b.etaMs) return a.etaMs - b.etaMs;
    return a.name.localeCompare(b.name);
  });
}

// "2026-11-29 19:25 AKST" -> "11-29 19:25 AKST". The zone always stays; the
// day stays because local and UTC dates can differ. Other shapes pass through.
export function localShort(etaLocal) {
  const s = String(etaLocal === null || etaLocal === undefined ? "" : etaLocal).trim();
  const m = /^\d{4}-(\d{2}-\d{2} \d{2}:\d{2} .+)$/.exec(s);
  return m ? m[1] : s;
}

// Region is "all" or a state or province code. Text matches the site name.
// `area` is { state, name } for an administrative area (county, census area,
// emergency response region), or null.
export function filterSites(views, { region = "all", text = "", area = null } = {}) {
  const r = normalizeRegion(region);
  const q = String(text || "").trim().toLowerCase();
  return views.filter((v) => {
    if (r !== "all" && v.state !== r) return false;
    if (area && (v.adminArea !== area.name || (area.state && v.state !== area.state))) return false;
    if (q && v.searchText.indexOf(q) === -1) return false;
    return true;
  });
}

// What the list says when a filter leaves nothing to show.
export function emptyListText(region, text, totalInRegion) {
  const r = normalizeRegion(region);
  if (totalInRegion === 0) {
    return r === "all" ? "No Tribal locations were received." : "No Tribal locations in the site layer for " + regionLabel(r) + ".";
  }
  if (String(text || "").trim()) return "No location name matches \"" + String(text).trim() + "\".";
  return "No locations to show.";
}

// The distinct site-layer sources, for attribution.
export function siteSources(views) {
  const seen = [];
  for (const v of views) if (v.sourceName && seen.indexOf(v.sourceName) === -1) seen.push(v.sourceName);
  return seen;
}

// Option groups for the location selector: one group per region that has
// sites, names in alphabetical order.
export function selectorGroups(views) {
  const groups = [];
  for (const r of REGIONS) {
    if (r.id === "all") continue;
    const sites = views.filter((v) => v.state === r.id)
      .map((v) => ({ id: v.id, name: v.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (sites.length) groups.push({ region: r.id, label: r.label + " (" + sites.length + ")", sites });
  }
  const other = views.filter((v) => !REGIONS.some((r) => r.id === v.state))
    .map((v) => ({ id: v.id, name: v.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (other.length) groups.push({ region: "other", label: "Region not reported (" + other.length + ")", sites: other });
  return groups;
}

// Countdown text for a row at a given "now".
export function siteCountdown(view, nowMs) {
  return countdown(view.etaUtc, nowMs);
}

// GeoJSON for the map layer. `lvl` is the key the circle colour reads and
// `ring` is the model band when both are shown side by side. `coastal` is the
// kind of the most serious official coastal alert that covers the place
// (from lib/coastal.js coastalSiteIndex), or "": it draws its own mark and
// never touches `lvl`.
export function sitesGeoJson(views, coastalIndex) {
  return {
    type: "FeatureCollection",
    features: views.filter((v) => v.lon !== null && v.lat !== null).map((v) => ({
      type: "Feature",
      properties: {
        site_id: v.id,
        lvl: v.displayKey,
        ring: v.showBoth ? v.modelKey : "",
        coastal: coastalIndex && coastalIndex.has(v.id) ? String(coastalIndex.get(v.id).kind || "alert") : "",
        state: v.state || "",
        eta_minutes: v.etaMinutes === null ? 1e9 : v.etaMinutes
      },
      geometry: { type: "Point", coordinates: [v.lon, v.lat] }
    }))
  };
}
