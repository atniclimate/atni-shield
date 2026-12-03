// View models for the sections below the first screen: official alerts and
// hazards, official status and model, contacts, resources, data sources and
// the footer. Pure functions, no DOM. They sit on the existing view builders
// (status.js, coastal.js, resources.js, sites.js) and add only what those do
// not give: words for the alert filter and for cancellations, the model range
// across the places of each region, the relation in words, distinct names for
// repeated links, source rows in sentence case, and the footer lines.
//
// Levels are read from the payload as sent; nothing here computes, raises or
// lowers a level. Every model number is a range with its method. Missing
// values are said in words ("not reported", "not estimated").

import { MODEL_LABEL_LEAD, UNOFFICIAL_LABEL, levelKey, levelLong, levelRank, levelShort, modelLabel } from "./levels.js";
import { NOT_ESTIMATED, NOT_REPORTED, fmtAmplitudeMethods, fmtText, isNumber } from "./format.js";
import { amplitudeText } from "./arrivals.js";
import { fmtUtc } from "./time.js";
import {
  ALERT_FILTERS, ATTRIBUTIONS, alertItemsView, areaView, comparisonView, layerWord, missingLayersText, modelErrorText,
  officialContextView, sourcesView, statusKey, validationView
} from "./status.js";
import { regionLabel, siteSources } from "./sites.js";
import { buildingsCredit, buildingsCreditParts, buildingsPackageLinks, buildingsReady, buildingsSummary } from "./buildings.js";

// ---- small words ---------------------------------------------------------------

// A key for data-fk and for remembering a disclosure: lower case letters,
// digits and single hyphens only.
export function slug(text) {
  const s = String(text === null || text === undefined ? "" : text).toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return (s || "x").slice(0, 48).replace(/-+$/, "");
}

// Keys for a list whose entries may repeat: the second "a" becomes "a-2".
export function uniqueKeys(list, base) {
  const seen = new Map();
  return (list || []).map((x, i) => {
    const k = slug(base(x, i));
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    return n === 1 ? k : k + "-" + n;
  });
}

// "https://earthquake.usgs.gov/fdsnws/..." -> "earthquake.usgs.gov". null when
// the value is not an http or https address.
export function urlHost(url) {
  if (typeof url !== "string") return null;
  const m = /^https?:\/\/([^/?#\s]+)/i.exec(url.trim());
  return m ? m[1].replace(/^www\./i, "") : null;
}

function sentence(text) {
  const t = String(text);
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// A full stop at the end, unless the words already end a sentence.
function endSentence(text) {
  const t = String(text).trim();
  return /[.!?]$/.test(t) ? t : t + ".";
}

// Accessible names for links whose words may repeat on the page: a name used
// more than once gets "(1 of 2)", "(2 of 2)", so each link can be told apart.
export function uniqueNames(names) {
  const total = new Map();
  for (const n of names) total.set(n, (total.get(n) || 0) + 1);
  const seen = new Map();
  return names.map((n) => {
    const t = total.get(n);
    if (t < 2) return n;
    const k = (seen.get(n) || 0) + 1;
    seen.set(n, k);
    return n + " (" + k + " of " + t + ")";
  });
}

// "WA" -> "Washington"; "WA, OR" -> "Washington, Oregon". null when empty.
export function regionWords(text) {
  if (text === null || text === undefined || text === "") return null;
  const parts = String(text).split(",").map((s) => s.trim()).filter(Boolean).map(regionLabel);
  return parts.length ? parts.join(", ") : null;
}

// ---- official alerts and hazards ---------------------------------------------------

// The filter words in sentence case. The ids and the filtering are status.js's.
export const ALERT_FILTER_WORDS = { all: "All areas", warning: "Warning", watch: "Watch or advisory" };

// One line under the filter: how many areas of the bulletin are under a tsunami
// watch, advisory or warning (status.js counts them; this only says it).
export function alertCountSentence(view) {
  if (!view || view.count === null || view.count === undefined) return null;
  const n = view.count;
  if (n === 0) return "No area is under a tsunami watch, advisory or warning in this bulletin.";
  return n + (n === 1 ? " area is" : " areas are") + " under a tsunami watch, advisory or warning in this bulletin.";
}

// A cancellation in sentence case: "Tsunami Advisory cancelled". The all-caps
// level word is kept for a level in force; a cancelled level is not one.
export function cancelledTitle(level) {
  const k = levelKey(level);
  if (k === "not_reported") return "Cancelled (level not reported)";
  if (k === "unknown") return "Cancelled (level as sent: " + String(level) + ")";
  return levelLong(level) + " cancelled";
}

function isCancelledArea(a) {
  return !!a && a.cancelled_level !== undefined && a.cancelled_level !== null && a.cancelled_level !== "";
}

// Words for one cancelled area: a title and the area as sent.
function cancelledAreaWords(raw) {
  return { title: cancelledTitle(raw.cancelled_level), text: endSentence("For " + fmtText(raw.text)) };
}

// status.js lists the areas of a bulletin in their order; a cancelled one
// carries the words "<LEVEL> CANCELLED". Each cancelled item is paired with
// its area (the same order, checked against the words status.js wrote) and
// gets sentence-case words: cancelTitle and cancelText.
function withCancelWords(official, items) {
  const raw = official && Array.isArray(official.areas) ? official.areas.filter(isCancelledArea) : [];
  let j = 0;
  return items.map((it) => {
    if (!it.cancelled) return it;
    const a = raw[j++];
    const w = a && areaView(a).text === it.headline ? cancelledAreaWords(a) : { title: "Cancelled", text: endSentence(it.headline) };
    return Object.assign({}, it, { cancelTitle: w.title, cancelText: w.text });
  });
}

// The modelled earthquake's last official message, when the newest one is
// about another earthquake. Its state is one sentence ("Cancelled. This was
// the final message for that earthquake."), never a chip; cancelled areas
// read like the alert list.
export function secondMessageView(state) {
  const c = officialContextView(state);
  const s2 = c.second;
  if (!s2) return { second: null, eventMatch: c.eventMatch };
  const m = state.official_context.modelled_event_official || {};
  const raw = Array.isArray(m.areas) ? m.areas : [];
  const areas = s2.areas.map((a, i) => {
    if (!a.cancelled) return { cancelled: false, levelKey: a.levelKey, short: a.short, text: a.text };
    const w = isCancelledArea(raw[i]) ? cancelledAreaWords(raw[i]) : { title: "Cancelled", text: endSentence(a.text) };
    return { cancelled: true, title: w.title, text: w.text };
  });
  let stateText = null;
  if (s2.cancelled) stateText = s2.final ? "Cancelled. This was the final message for that earthquake." : "Cancelled.";
  else if (s2.final) stateText = "This was the final message for that earthquake.";
  return { second: Object.assign({}, s2, { areas, stateText }), eventMatch: c.eventMatch };
}

// The segmented control and the list for the chosen filter.
export function alertSegmentsView(state, filter) {
  const base = alertItemsView(state, filter);
  const current = Object.assign({}, base, { items: withCancelWords(state && state.official, base.items) });
  const hasOfficial = !!(state && state.official);
  const segments = ALERT_FILTERS.map((f) => {
    const v = f.id === current.filter ? current : alertItemsView(state, f.id);
    const label = ALERT_FILTER_WORDS[f.id] || f.label;
    const count = hasOfficial ? v.items.length : null;
    return {
      id: f.id,
      label,
      count,
      pressed: f.id === current.filter,
      ariaLabel: label + (count === null ? "" : ", " + count + " listed")
    };
  });
  return { filter: current.filter, segments, current, countText: alertCountSentence(current) };
}

// A long list of areas is cut after `keep` names; the rest goes behind a
// disclosure. Names are the issuer's, split on ";" and never reworded.
export function areaParts(text, keep = 3) {
  const names = String(text === null || text === undefined ? "" : text).split(";").map((s) => s.trim()).filter(Boolean);
  if (names.length <= keep + 1) return { shown: names, rest: [] };
  return { shown: names.slice(0, keep), rest: names.slice(keep) };
}

// The accessible name of each coastal alert's "Full alert text" link. One
// issuer often sends the same alert type, until the same time, for several
// zones, so the first area named is part of the name; a name that still
// repeats is numbered. Each name starts with the visible words.
export function coastalLinkNames(items) {
  return uniqueNames((items || []).map((it) => {
    const where = regionWords(it.region);
    const parts = it.area && it.area !== "area not reported" ? areaParts(it.area) : { shown: [], rest: [] };
    const n = parts.shown.length + parts.rest.length;
    return "Full alert text: " + it.event + ", " + it.issuer + (where ? ", " + where : "") + ", " + it.until +
      (n ? ", for " + parts.shown[0] + (n > 1 ? " and " + (n - 1) + (n === 2 ? " more area" : " more areas") : "") : "");
  }));
}

// The accessible names of a contact's links. Each starts with the link's
// visible words (the number, "Text <number>", "Website", "Source") and names
// the contact, so two "988" links read differently.
export function contactLinkNames(c) {
  return {
    tel: c.phone + ", call " + c.name,
    sms: c.sms ? "Text " + c.sms + ", " + c.name : null,
    web: "Website of " + c.name,
    source: "Source for " + c.name
  };
}

// ---- official status and model -------------------------------------------------

const RELATION_WORDS = {
  // "above" and "below", not "higher" and "lower": those are the model's class words.
  model_higher: "Model above official",
  model_lower: "Model below official; official stands",
  same: "Same alert rank as official",
  no_model: "No model estimate",
  no_official: "No official level reported"
};

// The relation in words. "same" is computed on alert rank, where no_threat
// and information are both "no alert level reached" (CONTRACT, relation), so
// NO THREAT beside the model band "Model: lower" is "same": the words say what is
// the same instead of claiming the two levels are equal.
export function relationWords(relation, officialKey, modelKey) {
  if (relation === null || relation === undefined || relation === "") return "Relation not reported";
  if (relation === "same") {
    const ro = levelRank(officialKey);
    const rm = levelRank(modelKey);
    if (ro !== null && rm !== null && ro <= 1 && rm <= 1) return "Same rank: no alert level reached";
    if (ro !== null && rm !== null && ro === rm) return "Same as official";
  }
  return RELATION_WORDS[relation] || "Relation as sent: " + String(relation);
}

// The model amplitude range of each region, read from the places themselves
// (sites payload, feature properties): the lowest low end and the highest high
// end of the places that carry both ends, and the methods they name.
export function regionModelRanges(sites) {
  const out = new Map();
  const features = sites && Array.isArray(sites.features) ? sites.features : [];
  for (const f of features) {
    const p = f && f.properties ? f.properties : null;
    if (!p || !p.state) continue;
    let r = out.get(p.state);
    if (!r) { r = { places: 0, estimated: 0, low: null, high: null, methods: [] }; out.set(p.state, r); }
    r.places += 1;
    if (!isNumber(p.amplitude_low_m) || !isNumber(p.amplitude_high_m)) continue;
    const lo = Math.min(p.amplitude_low_m, p.amplitude_high_m);
    const hi = Math.max(p.amplitude_low_m, p.amplitude_high_m);
    r.estimated += 1;
    r.low = r.low === null ? lo : Math.min(r.low, lo);
    r.high = r.high === null ? hi : Math.max(r.high, hi);
    const m = p.amplitude_methods === null || p.amplitude_methods === undefined || p.amplitude_methods === "" ? null : String(p.amplitude_methods);
    if (r.methods.indexOf(m) < 0) r.methods.push(m);
  }
  return out;
}

function methodsText(methods) {
  if (!methods.length) return "method not reported";
  if (methods.length === 1) return fmtAmplitudeMethods(methods[0]);
  return "methods differ between places: " + methods.map((m) => fmtAmplitudeMethods(m)).join("; ");
}

// The comparison table. `sites` is the raw sites payload (or null), with
// `sitesState` "loaded" | "loading" | "failed" saying why it may be missing.
// A row's range is never a bare "up to": it is low to high with the method,
// or it says why there is none.
export function compareTableView(state, region, { sites = null, sitesState = "loaded" } = {}) {
  const c = comparisonView(state, region);
  const rawRows = state && state.comparison && Array.isArray(state.comparison.rows) ? state.comparison.rows : [];
  const ranges = sites ? regionModelRanges(sites) : null;
  const modelError = modelErrorText(state);
  const rows = c.rows.map((r, i) => {
    const raw = rawRows[i] || {};
    let rangeText;
    let rangeNote;
    let methodText = null;
    const g = ranges ? ranges.get(r.region) : null;
    if (!ranges) {
      rangeText = NOT_REPORTED;
      rangeNote = sitesState === "loading" ? "The places are still loading."
        : "The Tribal locations could not be loaded, so the range across places is not shown.";
    } else if (!g || !g.places) {
      rangeText = NOT_ESTIMATED;
      rangeNote = "No listed place in this region.";
    } else if (!g.estimated) {
      rangeText = NOT_ESTIMATED;
      rangeNote = "No place in this region has a model range.";
    } else if (isNumber(raw.model_amplitude_high_m) && Math.abs(raw.model_amplitude_high_m - g.high) > 0.0051) {
      // The places and the region summary come from different builds.
      rangeText = NOT_REPORTED;
      rangeNote = "The places and the region summary disagree; this copy may be between two refreshes.";
    } else {
      rangeText = amplitudeText(g.low, g.high);
      methodText = methodsText(g.methods);
      rangeNote = "Across " + (g.estimated === g.places
        ? g.places + (g.places === 1 ? " place" : " places")
        : g.estimated + " of " + g.places + " places (" + (g.places - g.estimated) + " not estimated)") + ". Method: " + methodText + ".";
    }
    // The badge reads as on the place card: "Model: middle", dashed in the model's ink.
    let model = null;
    if (r.modelKey === "unknown") model = { key: "unknown", text: r.modelText };
    else if (r.modelKey) model = { key: r.modelKey, text: modelLabel(r.modelKey) || MODEL_LABEL_LEAD + r.modelText };
    return {
      region: r.region,
      key: "cmp-" + slug(r.region),
      regionLabel: r.regionLabel,
      placesText: r.sites === null ? "places not reported" : r.sites + (r.sites === 1 ? " place" : " places"),
      selected: r.selected,
      officialKey: r.officialKey,
      officialShort: r.officialShort,
      model,
      modelMissing: model ? null : r.modelText,
      rangeText,
      rangeNote,
      methodText,
      // The label goes with the row wherever the row carries a model value,
      // so a row read on its own (a stacked block on a phone) still says it.
      unofficial: model || methodText ? UNOFFICIAL_LABEL : null,
      relation: r.relation,
      relationText: relationWords(r.relation, r.officialKey, r.modelKey),
      higher: r.higher
    };
  });
  const higher = rows.filter((r) => r.higher).length;
  let summary = null;
  if (rows.length) {
    summary = higher
      ? "In " + higher + " of " + rows.length + (rows.length === 1 ? " region" : " regions") +
        " the model band is above the official level. Both are shown; the official level stands."
      : "In no region is the model band above the official level.";
  }
  return {
    show: rows.length > 0 || !!modelError,
    lead: "Official status wins. The model estimate is shown beside it and never replaces it.",
    label: c.label,
    modelError,
    summary,
    higher,
    rows
  };
}

// ---- data sources ----------------------------------------------------------------

// A status in sentence case. "OK" stays as it is; a value the page does not
// know is shown as sent.
export function statusText(status) {
  const k = statusKey(status);
  if (k === "ok") return "OK";
  if (k === "stale") return "Stale";
  if (k === "unavailable") return "Unavailable";
  if (status === null || status === undefined || status === "") return "Status not reported";
  return "Unrecognised status: " + String(status);
}

const GLYPH = { ok: "solid", stale: "half", unavailable: "struck" };

// Every source as a row: the payload's sources, then the coastal alert
// issuers (which the payload lists in state.coastal_alerts.sources).
export function sourceRowsView(state) {
  const raw = state && Array.isArray(state.sources) ? state.sources : [];
  const views = sourcesView(state);
  const keys = uniqueKeys(views, (s) => "src-" + (s.id || s.label));
  const rows = views.map((s, i) => {
    const r = raw[i] || {};
    return {
      key: keys[i],
      label: s.label,
      statusKey: s.statusKey,
      statusText: statusText(r.status),
      glyph: GLYPH[s.statusKey] || "struck",
      detail: s.statusKey === "ok" ? (r.error ? "Error: " + String(r.error) : null) : s.detail,
      recordTime: s.recordTime,
      age: s.age,
      retrievedAt: s.retrievedAt,
      limit: s.limit,
      url: s.sourceUrl,
      host: urlHost(s.sourceUrl)
    };
  });
  const c = state && state.coastal_alerts ? state.coastal_alerts : null;
  const issuers = c && Array.isArray(c.sources) ? c.sources.filter(Boolean) : [];
  const ikeys = uniqueKeys(issuers, (s) => "src-coastal-" + (s.id || s.label));
  issuers.forEach((s, i) => {
    const k = statusKey(s.status);
    const url = typeof s.source_url === "string" ? s.source_url : null;
    rows.push({
      key: ikeys[i],
      label: fmtText(s.label, fmtText(s.id, "unnamed issuer")) + " coastal alerts",
      statusKey: k,
      statusText: statusText(s.status),
      glyph: GLYPH[k] || "struck",
      detail: k === "ok" ? null : "No coastal alerts could be read from this issuer" + (s.error ? " (" + String(s.error) + ")" : "") + ".",
      recordTime: NOT_REPORTED,
      age: NOT_REPORTED,
      retrievedAt: fmtUtc(s.retrieved_at),
      limit: NOT_REPORTED,
      url,
      host: urlHost(url)
    });
  });
  return rows;
}

// The map layers that are not this page's model, in the order a reader needs
// them: the official hazard zones first. A reader who sees no zone on the map
// must be able to tell "none was loaded" from "there is none". The modelled
// wave lines are left out on purpose: the alerts section holds nothing from
// the model, and the time bar, the key and Data sources say when they are
// missing.
export const MAP_LAYERS = ["hazard_zones", "site_areas", "land", "source", "basemap"];
const PLURAL_LAYERS = ["hazard_zones", "site_areas"];

// One line per map layer in `loadErrors` (payload name -> error) that could
// not be loaded, named with status.js's words; [] when every one arrived.
export function mapLayerLines(loadErrors) {
  const e = loadErrors && typeof loadErrors === "object" ? loadErrors : {};
  return MAP_LAYERS.filter((k) => e[k]).map((k) => ({
    key: k,
    text: sentence(layerWord(k)) + ": could not be loaded, so " +
      (PLURAL_LAYERS.indexOf(k) >= 0 ? "none are" : "it is not") + " drawn on the map." +
      (k === "hazard_zones" ? " That does not mean there is no hazard zone. Use your local tsunami evacuation map." : "")
  }));
}

// Payloads that did not arrive: one plain lead sentence (status.js) and a
// line per payload with the reason the request gave.
export function loadErrorView(loadErrors) {
  const lead = missingLayersText(loadErrors);
  if (!lead) return null;
  const order = ["state", "sites", "observations", "isochrones", "source", "site_areas", "land", "hazard_zones", "basemap"];
  const names = Object.keys(loadErrors).filter((n) => loadErrors[n]);
  names.sort((a, b) => (order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 99 : order.indexOf(b)));
  return { lead, lines: names.map((n) => sentence(layerWord(n)) + ": " + String(loadErrors[n])) };
}

// ---- building outlines (Data sources) -------------------------------------------------

// The "Building outlines" block of Data sources: the credit (OpenStreetMap
// linked to its copyright page), what the layer is and where it stops, every
// source with its licence, and links to the database's own files (README,
// licence, the whole database), all in the page's own data folder. `base` is
// the page's apiBase. Not loaded: one line saying so.
export function buildingsSourceView(index, base) {
  if (!buildingsReady(index)) return { ready: false, credit: [], lines: buildingsSummary(index), links: [] };
  return {
    ready: true,
    credit: buildingsCreditParts(index, null),
    lines: buildingsSummary(index).slice(1),
    links: buildingsPackageLinks(index, base)
  };
}

// ---- footer ------------------------------------------------------------------------

export const FONTS_CREDIT = "Fonts: Spartan MB under the SIL Open Font License; TeX Gyre Heros under the GUST Font License.";
export const PRIVACY_LINE = "ATNI-SHIELD tsunami module. Public (T0) data only. This page sends nothing to anyone: " +
  "no analytics and no requests other than to its own data service. It does not issue, cancel or downgrade any alert. " +
  "Official status: tsunami.gov.";

// The issuers and services the page reads, as links.
export const SOURCE_LINKS = [
  { key: "ntwc", text: "NOAA NTWC (tsunami.gov)", url: "https://www.tsunami.gov" },
  { key: "nws", text: "NOAA National Weather Service", url: "https://www.weather.gov" },
  { key: "eccc", text: "Environment Canada alerts", url: "https://weather.gc.ca/warnings/index_e.html?prov=bc" },
  { key: "usgs", text: "USGS Earthquakes", url: "https://earthquake.usgs.gov" },
  { key: "coops", text: "NOAA CO-OPS", url: "https://tidesandcurrents.noaa.gov" },
  { key: "ndbc", text: "NDBC", url: "https://www.ndbc.noaa.gov" },
  { key: "maplibre", text: "MapLibre", url: "https://maplibre.org" }
];

// `buildings`: the /buildings payload; its credit joins "Sources:" when the layer is loaded.
export function footerView(state, { views = [], sitesMeta = null, basemap = null, buildings = null } = {}) {
  const labels = state && state.labels ? state.labels : {};
  const val = validationView(state ? state.validation : null);
  const tribal = siteSources(views || []);
  const attributions = ATTRIBUTIONS.slice();
  if (buildingsReady(buildings)) attributions.push(buildingsCredit(buildings).replace(/\.$/, ""));
  return {
    definition: fmtText(labels.eta_definition, "definition not reported"),
    method: fmtText(sitesMeta ? sitesMeta.method : null, NOT_REPORTED),
    officialFirst: labels.official_first ? String(labels.official_first) : null,
    validation: val && val.lines.length ? val : null,
    attributions,
    tribalText: tribal.length ? tribal.join("; ") + "." : null,
    basemapText: basemap && basemap.attribution ? String(basemap.attribution) + "." : null,
    fonts: FONTS_CREDIT,
    privacy: PRIVACY_LINE
  };
}
