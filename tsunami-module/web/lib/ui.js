// View models for the map-first layout: the official status pill, the small
// chips under it, the status panel, the place sheet and picking a site by
// touching the map. Pure functions, no DOM.
//
// Levels come only from the payload (through status.js); nothing here
// computes, raises or lowers a level. Every model number is a range with its
// method and the unofficial label. Missing values are said in words.

import { MODEL_LABEL_LEAD, UNOFFICIAL_LABEL, modelLabel } from "./levels.js";
import { isNumber } from "./format.js";
import { countdown, fmtUtc, fmtUtcShort, parseTime } from "./time.js";
import {
  HAZARD_ZONE_CAVEAT, alertBannerView, bannerView, comparisonView, eventView, officialContextView,
  statusWord, tickerItems
} from "./status.js";
import { NOT_LOADED, haversineKm } from "./tracking.js";

export const VERIFY_TEXT = "Verify at tsunami.gov";

// "...THE TSUNAMI ADVISORY IS CANCELLED..." -> "THE TSUNAMI ADVISORY IS CANCELLED".
// The words are kept as the bulletin sent them; only the dots and extra space go.
export function tidyHeadline(text) {
  if (text === null || text === undefined) return null;
  const t = String(text).replace(/\s+/g, " ").replace(/^[\s.]+|[\s.]+$/g, "").trim();
  return t || null;
}

// What the bulletin says about one region, for that region's pill. The
// bulletin headline can be about another coast ("... ADVISORY IS IN EFFECT
// FOR THE ALEUTIAN ISLANDS" beside British Columbia's own "no threat"), so a
// region shows its own words: the alert areas that name it at its level, else
// a cancelled area that names it, else the bulletin's statement for all other
// coasts when that is the region's level, else the level itself.
export function regionHeadline(v) {
  const areas = Array.isArray(v.areas) ? v.areas : [];
  const named = areas.filter((a) => Array.isArray(a.states) && a.states.indexOf(v.region) >= 0);
  const active = named.filter((a) => !a.cancelled && a.levelKey === v.levelKey);
  if (active.length) return v.levelLong + ": " + active.map((a) => a.text).join("; ");
  const cancelled = named.filter((a) => a.cancelled);
  if (cancelled.length) return cancelled.map((a) => a.text).join("; ");
  if (v.elsewhere && v.elsewhere.levelKey === v.levelKey && v.elsewhere.text) return v.elsewhere.text;
  return v.levelLong;
}

// The official status pill: level word and colour, the headline, and flags.
export function pillView(state, region, { loading = false, connLost = false } = {}) {
  const v = alertBannerView(state, region);
  const regionCode = v.region === "all" ? null : v.region;
  // While the first payload is on its way the pill says so. "Not reported"
  // would read as a statement about the bulletin.
  const waiting = !state && loading;
  if (waiting) {
    const text = "Loading the official tsunami status";
    return {
      levelKey: "not_reported", levelShort: "LOADING", levelLong: text, statusClass: "status-unknown",
      regionCode, regionLabel: v.regionLabel, headline: text, text, flags: [],
      ariaLabel: "LOADING " + text + ". If it does not appear, go to tsunami.gov."
    };
  }
  const headline = regionCode && state && state.official
    ? regionHeadline(v)
    : tidyHeadline(v.headline) || v.levelLong;
  const flags = [];
  if (!state) flags.push({ key: "unknown", text: "NO DATA RECEIVED", title: "" });
  if (connLost && state) flags.push({ key: "stale", text: "STALE - CONNECTION LOST", title: "Showing the last data received." });
  if (state && v.bulletinStatusKey !== "ok") {
    flags.push({
      key: v.bulletinStatusKey,
      text: "BULLETIN SOURCE " + statusWord(state.official ? state.official.status : null),
      title: v.bulletinStatusText
    });
  }
  for (const f of v.flags || []) flags.push({ key: "flag", text: f, title: "" });
  // The accessible name starts with the visible words (WCAG 2.5.3, label in name).
  const ariaLabel = v.levelShort + " " + (regionCode ? regionCode + ": " : "") + headline + "." +
    flags.map((f) => " " + f.text + ".").join("") +
    " Official tsunami status" + (regionCode ? " for " + v.regionLabel : "") + ": " + v.levelLong + ". Show bulletin details.";
  return {
    levelKey: v.levelKey,
    levelShort: v.levelShort,
    levelLong: v.levelLong,
    statusClass: v.statusClass,
    regionCode,
    regionLabel: v.regionLabel,
    headline,
    text: (regionCode ? regionCode + ": " : "") + headline,
    flags,
    ariaLabel
  };
}

// "Not live" chip for a replay or a static copy. The data-as-of time comes
// from the data, never from the clock.
//
// A static copy that a scheduled job rebuilds carries
// state.publication = { auto: true, cadence_minutes: N }. It says how often it
// is rebuilt, and turns into a warning when the build time (state.server_time)
// is more than three cadences behind the reader's clock. The clock is only
// compared against the build time; it never stands in for a record time.
export function liveChipView(state, { isStatic = false, nowMs = null } = {}) {
  const b = bannerView(state, { isStatic });
  if (!state || !b.replay) return { show: false, short: null, lines: [], auto: false, stale: false };
  const pub = state.publication || null;
  if (!isStatic || !pub || pub.auto !== true) {
    return {
      show: true,
      short: "Not live - data as of " + fmtUtcShort(state.data_as_of, "not reported"),
      lines: [b.replayText + ".", b.replayDetail, b.staticNote].filter(Boolean),
      auto: false,
      stale: false
    };
  }
  const n = isNumber(pub.cadence_minutes) && pub.cadence_minutes > 0 ? pub.cadence_minutes : 10;
  const asOf = fmtUtcShort(state.data_as_of, "not reported");
  const built = parseTime(state.server_time);
  const lines = [
    "This page is rebuilt about every " + n + " minutes from official sources. Data as of " + fmtUtc(state.data_as_of) + ".",
    "Page built " + fmtUtc(state.server_time) + ".",
    "It is still a copy, not the official source."
  ];
  const ageMin = typeof nowMs === "number" && Number.isFinite(nowMs) && built !== null ? (nowMs - built) / 60000 : null;
  const stale = ageMin !== null && ageMin > 3 * n;
  if (stale) lines.unshift("This page has not been rebuilt for over " + Math.floor(ageMin) + " minutes. Check tsunami.gov.");
  // With no build time nobody can tell how old this copy is, so it does not
  // claim to be kept current.
  if (built === null) {
    lines.unshift("The time this page was built was not reported, so its age cannot be checked. Check tsunami.gov.");
    return { show: true, short: "Build time not reported - may be out of date - data as of " + asOf, lines, auto: true, stale: true };
  }
  return {
    show: true,
    short: (stale ? "May be out of date" : "Updated about every " + n + " min") + " - data as of " + asOf,
    lines,
    auto: true,
    stale
  };
}

// Regions where the model band is above the official level.
export function modelChipView(state) {
  const c = comparisonView(state, "all");
  const regions = c.rows.filter((r) => r.higher === true).map((r) => r.region);
  return {
    show: regions.length > 0,
    regions,
    text: "Model above official: " + regions.join(", "),
    title: UNOFFICIAL_LABEL
  };
}

// The newest official message concerns a different earthquake than the one modelled.
export function contextChipView(state) {
  const ctx = officialContextView(state);
  if (ctx.eventMatch === false) return { show: true, text: "Official message is for another earthquake" };
  return { show: false, text: null };
}

// Everything the pill opens to: the bulletin context, as a static list.
export function statusPanelView(state, region) {
  const v = alertBannerView(state, region);
  return {
    title: "Official status" + (v.region !== "all" ? " - " + v.regionLabel : ""),
    levelKey: v.levelKey,
    levelShort: v.levelShort,
    levelLong: v.levelLong,
    scopeNote: v.scopeNote,
    headline: tidyHeadline(v.headline),
    flags: v.flags,
    center: v.center,
    message: v.message,
    issued: v.issued,
    issuedText: v.issuedText,
    dataAsOf: v.dataAsOf,
    bulletinStatusText: v.bulletinStatusText,
    items: tickerItems(state, region),
    sourceUrl: v.sourceUrl,
    event: eventView(state)
  };
}

// ---- place sheet --------------------------------------------------------------

export const SHEET_MODES = ["hint", "peek", "full"];

export function sheetReduce(mode, action) {
  const m = SHEET_MODES.indexOf(mode) >= 0 ? mode : "hint";
  switch (action) {
    case "select": return m === "full" ? "full" : "peek";
    case "clear": return "hint";
    case "toggle": return m === "hint" ? "hint" : m === "full" ? "peek" : "full";
    case "expand": return m === "hint" ? "hint" : "full";
    case "collapse": return m === "full" ? "peek" : m;
    default: return m;
  }
}

export function swipeAction(dy, threshold = 32) {
  if (!isNumber(dy)) return null;
  if (dy < -threshold) return "expand";
  if (dy > threshold) return "collapse";
  return null;
}

export function placeView(site, { nowMs = null, hazardCount = 0 } = {}) {
  if (!site) return null;
  let model = null;
  if (site.modelBand !== null && site.modelBand !== undefined) {
    const higher = !!(site.showBoth || site.displayIsModel);
    const lower = site.modelLower === true;
    model = {
      key: site.modelKey,
      // The band by class, never an official level's name (lib/levels.js MODEL_CLASS_WORDS).
      short: modelLabel(site.modelBand) || MODEL_LABEL_LEAD + site.modelBandText,
      band: site.modelBandText,
      range: site.hasAmplitude ? site.amplitudeText + " (" + site.amplitudeMethodText + ")" : "range not estimated",
      higher,
      lower,
      // "Above" and "below", not "higher" and "lower": those are the model's class words.
      note: higher ? "Above the official level. Both are shown; the official level stands."
        : lower ? "Below the official level. The official level stands." : null,
      label: UNOFFICIAL_LABEL
    };
  }
  const eta = site.etaMs === null || site.etaMs === undefined
    ? { has: false, text: "Arrival time: not estimated", label: UNOFFICIAL_LABEL }
    : {
      has: true,
      local: site.etaLocalRow || "local time not reported",
      utc: site.etaRow,
      window: site.etaWindowText,
      countdown: countdown(site.etaUtc, nowMs),
      method: "Method: " + site.methodText,
      label: UNOFFICIAL_LABEL
    };
  const hazard = (site.lowLying === true ? "Flagged low-lying. " : site.lowLying === false ? "Not flagged low-lying. " : "") +
    (hazardCount > 0
      ? "Official hazard zones can be shown from the map key; they are published planning zones, " + HAZARD_ZONE_CAVEAT + "."
      : "Official hazard zone: " + NOT_LOADED + ".");
  const where = [site.state, site.adminArea].filter(Boolean).join(", ");
  return {
    id: site.id,
    title: site.name,
    where: where || null,
    official: { key: site.officialKey, short: site.officialShort, long: site.officialLong },
    model,
    modelMissing: model === null ? "Model band: not estimated" : null,
    eta,
    hazard,
    inconsistency: site.inconsistency || null
  };
}

// ---- picking a site by touching the map ------------------------------------------

// Ground distance of `px` screen pixels at a latitude and MapLibre zoom (512 px tiles).
export function tapRadiusKm(lat, zoom, px = 56) {
  if (!isNumber(lat) || !isNumber(zoom) || !isNumber(px)) return 50;
  const mpp = 40075016.686 * Math.cos(lat * Math.PI / 180) / (512 * Math.pow(2, zoom));
  const km = Math.abs(mpp) * px / 1000;
  return Math.min(300, Math.max(2, km));
}

export function tapPick(views, lat, lon, maxKm) {
  let best = null;
  if (isNumber(lat) && isNumber(lon)) {
    for (const v of views || []) {
      if (!v || !isNumber(v.lat) || !isNumber(v.lon)) continue;
      const km = haversineKm(lat, lon, v.lat, v.lon);
      if (!best || km < best.km) best = { site: v, km };
    }
  }
  if (!best) return { site: null, km: null, maxKm };
  if (best.km > maxKm) return { site: null, km: best.km, maxKm };
  return { site: best.site, km: best.km, maxKm };
}

function kmWords(km) {
  if (km < 1) return "under 1 km";
  if (km < 10) return km.toFixed(1) + " km";
  return Math.round(km) + " km";
}

export function tapText(pick) {
  if (pick && pick.site) {
    return "Nearest Tribal location to where you touched: " + pick.site.name + ", " + kmWords(pick.km) + " away.";
  }
  const r = pick && isNumber(pick.maxKm) ? Math.round(pick.maxKm) : 0;
  return "No Tribal location within " + r + " km of where you touched. Touch a dot, zoom in, or search.";
}

// ---- other official coastal hazards (coastal flood, high surf, storm surge) ----
// From the US National Weather Service and Environment Canada. Shown beside
// the tsunami status, never merged into it: these alerts do not raise, lower
// or replace a tsunami level, and they get their own colour.

export const COASTAL_NOTE = "Official coastal alert. Separate from the tsunami status.";

const COASTAL_PLURAL = { warning: "warnings", watch: "watches", advisory: "advisories", statement: "statements" };

// "Coastal warnings", "Coastal advisories". An unknown kind is said as sent.
export function coastalKindPlural(kind) {
  return "Coastal " + (COASTAL_PLURAL[kind] || String(kind || "alert") + "s");
}

// The NWS hazard map colour of each coastal product
// (https://www.weather.gov/help-map, "Hazard map colors"), keyed by product.
// An alert is matched by its hazard word and its kind, so Environment
// Canada's "Coastal Flooding Warning" wears the Coastal Flood Warning colour.
// A hazard and kind the table does not list wears the coastal flood colour of
// its kind. The same values are in tsunami.css ([data-cz]); a test keeps the
// two tables equal.
export const NWS_COASTAL = {
  "cf-warning": { name: "Coastal Flood Warning", colour: "#228B22" },
  "cf-watch": { name: "Coastal Flood Watch", colour: "#66CDAA" },
  "cf-advisory": { name: "Coastal Flood Advisory", colour: "#7CFC00" },
  "cf-statement": { name: "Coastal Flood Statement", colour: "#6B8E23" },
  "hs-warning": { name: "High Surf Warning", colour: "#228B22" },
  "hs-advisory": { name: "High Surf Advisory", colour: "#BA55D3" },
  "ss-warning": { name: "Storm Surge Warning", colour: "#B524F7" },
  "ss-watch": { name: "Storm Surge Watch", colour: "#DB7FF7" }
};
const CZ_KINDS = ["warning", "watch", "advisory", "statement"];

export function coastalProduct(event, kind) {
  const e = String(event || "").toLowerCase();
  const hazard = /surf/.test(e) ? "hs" : /surge/.test(e) ? "ss" : "cf";
  const k = CZ_KINDS.indexOf(String(kind)) >= 0 ? String(kind) : "statement";
  const key = hazard + "-" + k;
  return Object.prototype.hasOwnProperty.call(NWS_COASTAL, key) ? key : "cf-" + k;
}

export function coastalView(state) {
  const sent = state ? state.coastal_alerts : null;
  const c = sent && typeof sent === "object" && !Array.isArray(sent) ? sent : null;
  // A block that is there but is not what it should be cannot be read at all.
  const blockUnreadable = sent !== null && sent !== undefined && !c;
  // An issuer whose fetch did not work is said, never hidden.
  const problems = c && Array.isArray(c.sources)
    ? c.sources.filter((s) => s && s.status !== "ok").map((s) =>
      String(s.label || s.id || "A source") + " alerts: " + String(s.status || "status not reported").toUpperCase() +
      (s.error ? " (" + String(s.error) + ")" : "") + ".")
    : [];
  const attributions = c && Array.isArray(c.attributions) ? c.attributions.map(String) : [];
  // A list that is there but cannot be read is a problem to say, not "none".
  const malformed = blockUnreadable || (!!c && c.alerts !== undefined && c.alerts !== null && !Array.isArray(c.alerts));
  if (malformed) problems.push("The list of coastal alerts could not be read.");
  const raw = c && Array.isArray(c.alerts) ? c.alerts.filter((a) => a && typeof a === "object" && !Array.isArray(a)) : [];
  if (c && Array.isArray(c.alerts) && raw.length < c.alerts.length) problems.push("Part of the list of coastal alerts could not be read.");
  // An alert whose own name says tsunami is not a coastal flood alert. It is
  // never drawn in the coastal colour or counted with the coastal alerts; it
  // is reported apart, as an official tsunami alert named by another issuer.
  const tsunamiNamed = raw.filter(isTsunamiNamed).map((a) => ({
    event: String(a.event),
    kind: a.kind ? String(a.kind) : "statement",
    issuer: a.issuer ? String(a.issuer) : "issuer not reported",
    region: a.region ? String(a.region) : null,
    area: a.area_text ? String(a.area_text) : null,
    until: a.ends || a.expires ? "until " + fmtUtcShort(a.ends || a.expires) : "end time not reported",
    url: a.source_url ? String(a.source_url) : null
  }));
  const coastal = raw.filter((a) => !isTsunamiNamed(a));
  const empty = {
    show: false, available: !!c, status: c ? c.status || null : null, items: [], chip: null, top: null,
    problems, attributions, sourceUrl: c ? c.source_url || null : null, tsunamiNamed, malformed
  };
  if (!coastal.length) return empty;
  const items = coastal.map((a) => ({
    event: a.event ? String(a.event) : "Coastal alert (type not reported)",
    kind: a.kind ? String(a.kind) : "statement",
    issuer: a.issuer ? String(a.issuer) : "issuer not reported",
    region: a.region ? String(a.region) : null,
    area: a.area_text ? String(a.area_text) : "area not reported",
    headline: a.headline ? String(a.headline) : null,
    until: a.ends || a.expires ? "until " + fmtUtcShort(a.ends || a.expires) : "end time not reported",
    instruction: a.instruction ? String(a.instruction) : null,
    zones: Array.isArray(a.zones) ? a.zones.map(String) : [],
    siteIds: Array.isArray(a.site_ids) ? a.site_ids.map(String) : [],
    url: a.source_url ? String(a.source_url) : null,
    product: coastalProduct(a.event, a.kind ? String(a.kind) : "statement")
  }));
  // The payload is sorted most serious first. The chip names the most serious
  // kind and every state or province it covers.
  const top = items[0];
  const same = items.filter((x) => x.kind === top.kind);
  const label = same.every((x) => x.event === top.event) ? top.event : coastalKindPlural(top.kind);
  const regions = [];
  for (const x of same) {
    for (const r of (x.region || "").split(",")) {
      const t = r.trim();
      if (t && regions.indexOf(t) < 0) regions.push(t);
    }
  }
  return {
    show: true, available: true, status: c.status || null, items, top, problems, attributions,
    chip: label + (regions.length ? ": " + regions.join(", ") : "") +
      (items.length > same.length ? " +" + (items.length - same.length) + " more" : ""),
    sourceUrl: c.source_url || null, tsunamiNamed, malformed
  };
}

// True for an alert in the coastal list whose event name says tsunami.
export function isTsunamiNamed(alert) {
  return !!alert && typeof alert.event === "string" && /tsunami/i.test(alert.event);
}

// Official tsunami alerts that another issuer lists (the US National Weather
// Service relays them; Environment Canada may too). They are official, so
// they are said plainly and first. The page's own level comes from the
// tsunami bulletin and is not changed by them, so the reader is sent to
// tsunami.gov to settle any difference.
export function tsunamiNamedView(state) {
  const items = coastalView(state).tsunamiNamed || [];
  if (!items.length) return { show: false, items: [], text: null };
  const names = [];
  for (const a of items) {
    const t = a.event + (a.region ? " for " + a.region : "") + " (" + a.issuer + ")";
    if (names.indexOf(t) < 0) names.push(t);
  }
  return {
    show: true,
    items,
    text: "Another official source lists: " + names.join("; ") + ". Check tsunami.gov now for the current tsunami status."
  };
}

// Coastal alerts that cover this site: its NWS public forecast zone is in the
// alert's zones, or the alert lists the site (Environment Canada areas).
export function coastalForSite(state, site) {
  const v = coastalView(state);
  if (!v.show || !site) return [];
  return v.items.filter((x) => (site.nwsZone && x.zones.indexOf(String(site.nwsZone)) >= 0) ||
    (site.id && x.siteIds.indexOf(String(site.id)) >= 0));
}
