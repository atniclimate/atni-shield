// View models for the status bar, banners, comparison panel, sources panel,
// gauges and footer. Everything here reads the state payload as given.

import { UNOFFICIAL_LABEL, levelKey, levelLong, levelRank, levelShort, modelBandLabel } from "./levels.js";
import { NOT_REPORTED, fmtNumber, fmtPercent, fmtSigned, fmtText, isNumber } from "./format.js";
import { fmtAge, fmtDuration, fmtUtc } from "./time.js";
import { REGIONS, normalizeRegion, regionLabel } from "./sites.js";

export const OFFICIAL_FIRST_NOTE = "Official status wins. Verify at tsunami.gov";
export const REPLAY_BANNER = "REPLAY - recorded data, not live";
export const HAZARD_ZONE_CAVEAT = "not the expected inundation for this event";

const STATUS_WORD = { ok: "OK", stale: "STALE", unavailable: "UNAVAILABLE" };

export function statusKey(status) {
  return Object.prototype.hasOwnProperty.call(STATUS_WORD, status) ? status : "unknown";
}

export function statusWord(status) {
  if (status === null || status === undefined) return "STATUS NOT REPORTED";
  return STATUS_WORD[status] || "UNRECOGNISED STATUS: " + String(status);
}

// One alert area of a bulletin. An area that carries `cancelled_level` is a
// cancellation: "<Level> CANCELLED for <text>", never an alert at that level.
export function areaView(a) {
  const area = a || {};
  const cancelled = area.cancelled_level !== undefined && area.cancelled_level !== null && area.cancelled_level !== "";
  if (cancelled) {
    return {
      cancelled: true,
      levelKey: "cancelled",
      short: levelShort(area.cancelled_level) + " CANCELLED",
      type: levelLong(area.cancelled_level) + " CANCELLED",
      text: levelLong(area.cancelled_level) + " CANCELLED for " + fmtText(area.text),
      rawLevel: area.level === undefined ? null : area.level,
      states: Array.isArray(area.states) ? area.states : []
    };
  }
  return {
    cancelled: false,
    levelKey: levelKey(area.level),
    short: levelShort(area.level),
    type: levelLong(area.level),
    text: fmtText(area.text),
    rawLevel: area.level === undefined ? null : area.level,
    states: Array.isArray(area.states) ? area.states : []
  };
}

// state.official_context: the newest official message may be about a
// different earthquake than the modelled one. The note is shown as sent, and
// the modelled earthquake's own last official message is a second official line.
export function officialContextView(state) {
  const c = state && state.official_context ? state.official_context : null;
  if (!c) return { show: false, note: null, eventMatch: null, second: null };
  const m = c.modelled_event_official || null;
  const second = m ? {
    label: "Modelled earthquake's last official message",
    headline: fmtText(m.headline, "headline " + NOT_REPORTED),
    center: fmtText(m.center, "centre " + NOT_REPORTED),
    message: isNumber(m.message_number) ? "message " + m.message_number : "message number " + NOT_REPORTED,
    issued: fmtUtc(m.issued),
    cancelled: m.cancelled === true,
    final: m.final === true,
    levelKey: levelKey(m.max_level),
    levelShort: levelShort(m.max_level),
    areas: Array.isArray(m.areas) ? m.areas.map(areaView) : [],
    elsewhere: m.elsewhere ? { levelKey: levelKey(m.elsewhere.level), short: levelShort(m.elsewhere.level), text: fmtText(m.elsewhere.text) } : null,
    sourceUrl: m.source_url ? String(m.source_url) : null
  } : null;
  const note = c.note ? String(c.note) : null;
  return {
    show: !!(note || second),
    note,
    eventMatch: c.event_match === true ? true : c.event_match === false ? false : null,
    second
  };
}

// The scrolling line in the header: secondary official context that must
// stay reachable but does not need its own rows. Each item is one sentence.
// The always-visible parts of the status (level, headline, centre, message
// number, issue time, data as of) are NOT here, and neither are the REPLAY
// banner or the local-source message.
export function tickerItems(state, region) {
  const items = [];
  if (!state) return items;
  const ctx = officialContextView(state);
  if (ctx.eventMatch === false) items.push("NEWEST OFFICIAL MESSAGE IS FOR A DIFFERENT EARTHQUAKE than the one modelled here.");
  if (ctx.second) {
    items.push(ctx.second.label + ": " + ctx.second.headline + " (" + ctx.second.center + ", " + ctx.second.message +
      ", issued " + ctx.second.issued + (ctx.second.final ? ", final message" : "") + ").");
  }
  if (ctx.note) items.push(ctx.note);
  const v = statusBarView(state, region);
  if (v.hasOfficial) {
    if (v.cancelled) items.push("This bulletin is a cancellation.");
    if (v.final) items.push("This is the final message for its earthquake.");
    for (const a of v.areas) items.push(a.cancelled ? a.text + "." : a.short + ": " + a.text + ".");
    if (v.elsewhere) items.push(v.elsewhere.short + " elsewhere: " + v.elsewhere.text);
    if (v.nextUpdate) items.push(v.nextUpdate);
    items.push(v.scopeNote);
  }
  return items.map((s) => String(s).replace(/\s+/g, " ").trim()).filter(Boolean);
}

// state.model_status: "ok", "out_of_domain" (the earthquake is outside the
// modelled grids, so no model ran) or "failed". A copy without it, or with a
// word not listed here, reads as "ok": every reader then behaves as before.
// The model status never changes a level, a colour or a headline (rule 1).
export function modelStatus(state) {
  const s = state && typeof state === "object" ? state.model_status : null;
  return s === "out_of_domain" || s === "failed" ? s : "ok";
}

// Whether a newly read state must drop the model files (wave lines, source,
// arrival windows) read for the earlier one: when it is about another
// earthquake, or when it moves into a no-model status ("out_of_domain" or
// "failed") for the same earthquake, so no earlier run stays under it while
// the new files are being read (D03). Copies without model_status read as
// "ok", so for them only a change of earthquake drops anything, as before.
export function dropsModelFiles(prev, next) {
  if (!prev || typeof prev !== "object") return false;
  const eventOf = (s) => (s && s.event ? s.event.event_id : null);
  if (eventOf(prev) !== eventOf(next)) return true;
  const now = modelStatus(next);
  return now !== "ok" && modelStatus(prev) !== now;
}

// The words for an earthquake outside the modelled area. `note` is the
// sentence a note shows; `more` says what it does not mean.
export const NO_MODEL_NOTE = "No model for this earthquake: it is outside the modelled area (160E-115W, 30N-66N).";
export const NO_MODEL_MORE = "This says nothing about the hazard. The official status shown is what counts (tsunami.gov).";

// Null unless the model did not run for this earthquake.
export function noModelView(state) {
  if (modelStatus(state) !== "out_of_domain") return null;
  return { note: NO_MODEL_NOTE, more: NO_MODEL_MORE, text: NO_MODEL_NOTE + " " + NO_MODEL_MORE };
}

// state.model_error: the model run failed. Shown in the sources panel.
// model_status "failed" with no reason given says so without one.
// Out of the modelled area is not a failure: it has no error text (see
// noModelView).
export function modelErrorText(state) {
  if (!state) return null;
  if (modelStatus(state) === "out_of_domain") return null;
  if (state.model_error) {
    return "The model run failed: " + String(state.model_error) + ". Model arrival times and amplitudes may be missing or out of date.";
  }
  if (modelStatus(state) === "failed") {
    return "The model run failed. Model arrival times and amplitudes may be missing or out of date.";
  }
  return null;
}

// The highest level the official payload names anywhere: its own max_level,
// any region level, any alert area that is not a cancellation. The headline
// level is never shown lower than this, even when the fields disagree.
export function officialTopLevel(official) {
  if (!official) return null;
  let top = official.max_level === undefined ? null : official.max_level;
  const consider = (level) => {
    if (levelRank(level) === null) return;
    if (levelRank(top) === null || levelRank(level) > levelRank(top)) top = level;
  };
  const levels = official.region_levels && typeof official.region_levels === "object" ? official.region_levels : {};
  for (const k of Object.keys(levels)) consider(levels[k]);
  for (const a of Array.isArray(official.areas) ? official.areas : []) {
    if (a && (a.cancelled_level === undefined || a.cancelled_level === null || a.cancelled_level === "")) consider(a.level);
  }
  if (official.elsewhere) consider(official.elsewhere.level);
  return top;
}

// A region's official level: what region_levels says, raised to the level of
// any alert area that names the region.
export function officialRegionLevel(official, region) {
  if (!official) return null;
  const levels = official.region_levels && typeof official.region_levels === "object" ? official.region_levels : {};
  let top = Object.prototype.hasOwnProperty.call(levels, region) ? levels[region] : null;
  for (const a of Array.isArray(official.areas) ? official.areas : []) {
    if (!a || !Array.isArray(a.states) || a.states.indexOf(region) < 0) continue;
    if (a.cancelled_level !== undefined && a.cancelled_level !== null && a.cancelled_level !== "") continue;
    if (levelRank(a.level) !== null && (levelRank(top) === null || levelRank(a.level) > levelRank(top))) top = a.level;
  }
  return top;
}

// True when a payload can be used as the page's state: an object that
// carries the official block (present even when no bulletin was received).
export function usableState(state) {
  return !!state && typeof state === "object" && !Array.isArray(state) &&
    Object.prototype.hasOwnProperty.call(state, "official");
}

// The always-visible status bar for the selected region.
export function statusBarView(state, region) {
  const r = normalizeRegion(region);
  const official = state && state.official ? state.official : null;
  const dataAsOf = fmtUtc(state ? state.data_as_of : null);
  const chips = REGIONS.filter((x) => x.id !== "all").map((x) => {
    const regionLevel = official ? officialRegionLevel(official, x.id) : null;
    const level = regionLevel === null || regionLevel === undefined ? "not_reported" : regionLevel;
    return { region: x.id, label: x.label, levelKey: levelKey(level), short: levelShort(level), long: levelLong(level), selected: r === x.id };
  });

  if (!official) {
    return {
      hasOfficial: false,
      region: r,
      regionLabel: regionLabel(r),
      levelKey: "not_reported",
      levelShort: levelShort("not_reported"),
      levelLong: "Official status not reported",
      scopeNote: "This tool has no official bulletin. Check tsunami.gov directly.",
      center: NOT_REPORTED,
      message: "message number " + NOT_REPORTED,
      issued: NOT_REPORTED,
      issuedText: null,
      dataAsOf,
      headline: null,
      bulletinStatusKey: "unavailable",
      bulletinStatusText: "Bulletin source: " + statusWord("unavailable") + " - no bulletin received",
      note: OFFICIAL_FIRST_NOTE,
      chips,
      areas: [],
      elsewhere: null,
      nextUpdate: null,
      sourceUrl: null
    };
  }

  let level;
  let scopeNote;
  if (r === "all") {
    const top = officialTopLevel(official);
    level = top === undefined || top === null ? "not_reported" : top;
    scopeNote = "Highest level anywhere in the current bulletin. Choose a region for its own level.";
  } else {
    const own = officialRegionLevel(official, r);
    level = own === undefined || own === null ? "not_reported" : own;
    scopeNote = "Highest level of any alert area that names " + regionLabel(r) +
      ". It may apply to only part of the " + (r === "BC" ? "province" : "state") + ".";
  }

  const sKey = statusKey(official.status);
  let bulletinStatusText = "Bulletin source: " + statusWord(official.status);
  if (sKey === "stale") bulletinStatusText += " - the bulletin route has been failing, this may not be the latest message";
  if (sKey === "unavailable") bulletinStatusText += " - no bulletin could be fetched";
  if (official.error) bulletinStatusText += " (" + String(official.error) + ")";

  return {
    hasOfficial: true,
    region: r,
    regionLabel: regionLabel(r),
    levelKey: levelKey(level),
    levelShort: levelShort(level),
    levelLong: levelLong(level),
    scopeNote,
    center: fmtText(official.center, "centre " + NOT_REPORTED),
    message: isNumber(official.message_number) ? "message " + official.message_number : "message number " + NOT_REPORTED,
    issued: fmtUtc(official.issued),
    issuedText: official.issued_text ? String(official.issued_text) : null,
    dataAsOf,
    headline: official.headline ? String(official.headline) : null,
    bulletinStatusKey: sKey,
    bulletinStatusText,
    note: OFFICIAL_FIRST_NOTE,
    chips,
    areas: Array.isArray(official.areas) ? official.areas.map(areaView) : [],
    cancelled: official.cancelled === true,
    final: official.final === true,
    elsewhere: official.elsewhere ? {
      levelKey: levelKey(official.elsewhere.level), short: levelShort(official.elsewhere.level), text: fmtText(official.elsewhere.text)
    } : null,
    nextUpdate: official.next_update_text ? String(official.next_update_text) : null,
    sourceUrl: official.source_url ? String(official.source_url) : null
  };
}

// Banners that sit above the status bar.
export function bannerView(state, { isStatic = false } = {}) {
  const ls = state && state.local_source ? state.local_source : null;
  const replay = isStatic || (state && state.mode === "replay");
  let replayDetail = null;
  if (replay && state) {
    const parts = [];
    if (state.mode === "replay") parts.push("replay of a recorded event");
    else parts.push("static copy of the data");
    replayDetail = "Recorded " + fmtUtc(state.server_time, "at a time that was not reported") + " (" + parts[0] + ").";
  }
  return {
    localSource: !!(ls && ls.active === true),
    localSourceMessage: ls && ls.active === true
      ? fmtText(ls.message, "Local earthquake: if you felt strong or long shaking near the coast, go to high ground now. Do not wait for this tool.")
      : null,
    replay: !!replay,
    replayText: REPLAY_BANNER,
    // A static copy (fixtures, a snapshot, the public Pages copy) is said to be
    // one, in plain words, with its data-as-of time.
    staticNote: isStatic && state
      ? "This copy does not update by itself. Data as of " + fmtUtc(state.data_as_of) + "."
      : null,
    replayDetail
  };
}

// The main alert banner in the header (reference class names: status-warning,
// status-watch, status-none). It carries the official level and nothing else.
export function alertBannerView(state, region) {
  const v = statusBarView(state, region);
  let statusClass = "status-unknown";
  if (v.levelKey === "warning") statusClass = "status-warning";
  else if (v.levelKey === "advisory" || v.levelKey === "watch") statusClass = "status-watch";
  else if (v.levelKey === "information") statusClass = "status-info";
  else if (v.levelKey === "no_threat") statusClass = "status-none";
  const flags = [];
  if (v.cancelled) flags.push("CANCELLED");
  if (v.final) flags.push("FINAL MESSAGE");
  return Object.assign({}, v, {
    statusClass,
    flags,
    title: v.levelLong + " - " + v.regionLabel,
    detail: v.center + ", " + v.message + " | Issued " + v.issued + " | Data as of " + v.dataAsOf
  });
}

// The alert toggles of "Active Warnings and Hazards".
export const ALERT_FILTERS = [
  { id: "all", label: "All Alert Areas" },
  { id: "warning", label: "Warning" },
  { id: "watch", label: "Watch / Advisory" }
];

const SEVERITY_CLASS = {
  warning: "severity-warning", watch: "severity-watch", advisory: "severity-advisory",
  information: "severity-info", no_threat: "severity-none"
};

// Rows of "Active Warnings and Hazards", built from the official bulletin
// only: its alert areas, then its statement for everywhere else.
export function alertItemsView(state, filter) {
  const official = state && state.official ? state.official : null;
  const f = ALERT_FILTERS.some((x) => x.id === filter) ? filter : "all";
  if (!official) {
    return {
      filter: f, count: null, countText: "not reported", items: [],
      empty: { title: "Official bulletin not reported", sub: "This tool has no official bulletin to list. Check tsunami.gov directly." }
    };
  }
  const centre = fmtText(official.center, "centre " + NOT_REPORTED);
  const msg = isNumber(official.message_number) ? "message " + official.message_number : "message number " + NOT_REPORTED;
  const issued = "Issued " + fmtUtc(official.issued);
  const areas = (Array.isArray(official.areas) ? official.areas : []).map(areaView);
  const isAlert = (a) => !a.cancelled && (a.rawLevel === "warning" || a.rawLevel === "advisory" || a.rawLevel === "watch");
  const alertAreas = areas.filter(isAlert);
  const items = [];
  for (const a of areas) {
    if (f === "warning" && !(isAlert(a) && a.rawLevel === "warning")) continue;
    if (f === "watch" && !(isAlert(a) && (a.rawLevel === "watch" || a.rawLevel === "advisory"))) continue;
    items.push({
      severityClass: a.cancelled ? "severity-cancelled" : (SEVERITY_CLASS[a.rawLevel] || "severity-unknown"),
      isTsunami: true,
      cancelled: a.cancelled,
      levelKey: a.levelKey,
      type: a.type,
      tag: a.short,
      headline: a.text,
      meta: [
        a.states.length ? "Names: " + a.states.join(", ") : "States or provinces named: " + NOT_REPORTED,
        centre + ", " + msg, issued
      ]
    });
  }
  if (f === "all" && official.elsewhere) {
    items.push({
      severityClass: SEVERITY_CLASS[official.elsewhere.level] || "severity-unknown",
      isTsunami: false,
      levelKey: levelKey(official.elsewhere.level),
      type: levelLong(official.elsewhere.level) + " (all other coasts)",
      tag: levelShort(official.elsewhere.level),
      headline: fmtText(official.elsewhere.text),
      meta: [centre + ", " + msg, issued]
    });
  }
  let empty = null;
  if (!items.length) {
    if (f === "warning") empty = { title: "No Tsunami Warning areas", sub: "The current official bulletin lists no area under a Tsunami Warning." };
    else if (f === "watch") empty = { title: "No Watch or Advisory areas", sub: "The current official bulletin lists no area under a Tsunami Watch or Advisory." };
    else empty = { title: "No alert areas in the current bulletin", sub: "The official bulletin lists no alert area and no statement for other coasts." };
  }
  return { filter: f, count: alertAreas.length, countText: String(alertAreas.length), items, empty };
}

// One line per source for the map card footer: "USGS earthquake record: OK".
export function sourceSummary(state) {
  return sourcesView(state).map((s) => ({ text: s.label + ": " + s.statusWord, statusKey: s.statusKey }));
}

const RELATION_SHORT = {
  model_higher: "model higher than official",
  model_lower: "model lower - official stands",
  same: "same",
  no_model: "no model estimate",
  no_official: "no official level"
};

// The side-by-side "official vs model" panel.
export function comparisonView(state, region) {
  const r = normalizeRegion(region);
  const c = state && state.comparison ? state.comparison : null;
  const rows = c && Array.isArray(c.rows) ? c.rows : [];
  const anyHigher = rows.some((x) => x.relation === "model_higher");
  return {
    show: !!(c && (c.differs === true || anyHigher)),
    label: UNOFFICIAL_LABEL,
    rows: rows.map((x) => ({
      region: x.region,
      regionLabel: regionLabel(x.region),
      selected: r === x.region,
      officialKey: levelKey(x.official_level),
      officialShort: levelShort(x.official_level),
      modelKey: x.model_band ? levelKey(x.model_band) : null,
      modelText: modelBandLabel(x.model_band),
      // A high end alone is a bound, not a single-value height.
      amplitudeText: isNumber(x.model_amplitude_high_m)
        ? "range reaches up to " + x.model_amplitude_high_m.toFixed(2) + " m"
        : "not estimated",
      relation: x.relation,
      relationText: RELATION_SHORT[x.relation] || fmtText(x.relation),
      higher: x.relation === "model_higher",
      sites: isNumber(x.sites) ? x.sites : null
    }))
  };
}

// Every source, with its status in words. Stale is never hidden.
export function sourcesView(state) {
  const list = state && Array.isArray(state.sources) ? state.sources : [];
  return list.map((s) => {
    const key = statusKey(s.status);
    const limit = isNumber(s.stale_after_seconds) ? fmtDuration(s.stale_after_seconds / 60) : null;
    let detail;
    if (key === "ok") detail = "Data received.";
    else if (key === "stale") detail = "Stale: this source has not delivered a fresh record" + (limit ? " within its " + limit + " limit" : "") + ". The values shown may be out of date.";
    else if (key === "unavailable") detail = "Unavailable: no data from this source.";
    else detail = "Status as sent: " + fmtText(s.status) + ".";
    if (s.error) detail += " Error: " + String(s.error);
    return {
      id: s.id,
      label: fmtText(s.label, fmtText(s.id, "unnamed source")),
      statusKey: key,
      statusWord: statusWord(s.status),
      detail,
      recordTime: fmtUtc(s.record_time),
      retrievedAt: fmtUtc(s.retrieved_at),
      age: fmtAge(s.age_seconds),
      limit: limit === null ? NOT_REPORTED : limit,
      sourceUrl: s.source_url ? String(s.source_url) : null
    };
  });
}

// Gauges and buoys (CONTRACT section 6).
export function stationViews(observations) {
  const list = observations && Array.isArray(observations.stations) ? observations.stations : [];
  return list.map((s) => {
    const kind = s.kind === "dart" ? "DART buoy" : s.kind === "tide_gauge" ? "Tide gauge" : fmtText(s.kind, "Station");
    const datum = s.datum ? " " + String(s.datum) : "";
    return {
      id: s.station_id,
      name: fmtText(s.name, "station " + fmtText(s.station_id)),
      kind,
      state: s.state || null,
      lon: isNumber(s.longitude) ? s.longitude : null,
      lat: isNumber(s.latitude) ? s.latitude : null,
      statusKey: statusKey(s.status),
      statusWord: statusWord(s.status),
      error: s.error ? String(s.error) : null,
      levelText: isNumber(s.latest_level_m) ? fmtNumber(s.latest_level_m, 2, "m") + datum : NOT_REPORTED,
      residualText: fmtSigned(s.latest_residual_m, 2, "m"),
      maxResidualText: isNumber(s.max_abs_residual_m)
        ? fmtNumber(s.max_abs_residual_m, 2, "m") + " at " + fmtUtc(s.max_abs_residual_time, "time " + NOT_REPORTED)
        : NOT_REPORTED,
      detideText: s.detide_method ? "detided with " + String(s.detide_method) : "detide method " + NOT_REPORTED,
      detideNote: s.detide_note ? String(s.detide_note) : null,
      caution: s.caution ? String(s.caution) : null,
      suspectText: isNumber(s.suspect_samples) && s.suspect_samples > 0
        ? s.suspect_samples + " suspect sample" + (s.suspect_samples === 1 ? "" : "s") + " flagged in this record"
        : (Array.isArray(s.suspect_samples) && s.suspect_samples.length ? s.suspect_samples.length + " suspect samples flagged in this record" : null),
      noiseText: isNumber(s.pre_event_residual_std_m)
        ? "residual scatter before the earthquake: " + fmtNumber(s.pre_event_residual_std_m, 3, "m") + " (one standard deviation)"
        : null,
      recordTime: fmtUtc(s.record_time),
      age: fmtAge(s.age_seconds),
      sourceUrl: s.source_url ? String(s.source_url) : null,
      series: Array.isArray(s.series) ? s.series : []
    };
  });
}

function titleFromKey(key) {
  const s = String(key).replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Travel-time validation summary for the footer. null when not present.
export function validationView(validation) {
  if (!validation) return null;
  const lines = [];
  const combined = validation.combined && typeof validation.combined === "object" ? validation.combined : {};
  for (const key of Object.keys(combined)) {
    const g = combined[key] || {};
    let line = titleFromKey(key) + ": median absolute error " + fmtNumber(g.median_abs_error_min, 1, "min") +
      ", largest " + fmtNumber(g.max_abs_error_min, 1, "min") +
      " (" + (isNumber(g.n) ? g.n + " official forecast points" : "count " + NOT_REPORTED) + ")";
    if (isNumber(g.target_median_abs_error_min)) {
      line += ". Target: median within " + fmtNumber(g.target_median_abs_error_min, 0, "min") + ", " +
        (g.target_met === true ? "met" : g.target_met === false ? "NOT met" : "result " + NOT_REPORTED);
    }
    lines.push(line + ".");
  }
  if (validation.share_inside_stated_eta_range !== undefined) {
    lines.push("Share of official forecast times inside the stated arrival range: " +
      fmtPercent(validation.share_inside_stated_eta_range) + ".");
  }
  return {
    lines,
    sourceUrl: validation.official_source_url ? String(validation.official_source_url) : null
  };
}

export function eventView(state) {
  const e = state && state.event ? state.event : null;
  if (!e) return null;
  const mag = isNumber(e.magnitude) ? "M " + e.magnitude.toFixed(1) + (e.magnitude_type ? " (" + e.magnitude_type + ")" : "") : "Magnitude " + NOT_REPORTED;
  return {
    magnitudeText: mag,
    place: fmtText(e.place, "location " + NOT_REPORTED),
    originText: fmtUtc(e.origin_time),
    originTime: e.origin_time === undefined ? null : e.origin_time,
    depthText: isNumber(e.depth_km) ? fmtNumber(e.depth_km, 0, "km") : NOT_REPORTED,
    reviewText: fmtText(e.review_status, "review status " + NOT_REPORTED),
    eventId: fmtText(e.event_id),
    lon: isNumber(e.longitude) ? e.longitude : null,
    lat: isNumber(e.latitude) ? e.latitude : null,
    sourceUrl: e.source_url ? String(e.source_url) : null
  };
}

export const ATTRIBUTIONS = [
  "USGS Earthquake Hazards Program (earthquake record)",
  "NOAA National Tsunami Warning Center (official bulletins)",
  "NOAA National Weather Service (tsunami and coastal alerts)",
  "Environment and Climate Change Canada (weather alerts for British Columbia; contains information licensed under the Open Government Licence - Canada)",
  "NOAA CO-OPS (tide gauges)",
  "NOAA National Data Buoy Center (DART buoys)",
  "NOAA NCEI ETOPO 2022 (bathymetry)",
  "Natural Earth (land)",
  "US Census Bureau TIGER/Line AIANNH (Tribal locations in the United States; those site names and areas are Census Bureau names and area types)"
];

// ---- payloads that did not arrive, in plain words ------------------------------

const LAYER_WORDS = {
  state: "official status",
  sites: "Tribal locations",
  observations: "gauge and buoy readings",
  isochrones: "modelled wave lines",
  source: "earthquake source",
  site_areas: "Tribal land outlines",
  land: "coastline",
  hazard_zones: "official hazard zones",
  basemap: "sea floor shading"
};

// What a payload is, for a reader who has never seen its file name.
export function layerWord(name) {
  return Object.prototype.hasOwnProperty.call(LAYER_WORDS, name) ? LAYER_WORDS[name] : String(name);
}

// One line naming every part of the page that could not be loaded, or null
// when nothing is missing. `loadErrors` maps payload name to its error text.
export function missingLayersText(loadErrors) {
  const names = Object.keys(loadErrors || {}).filter((n) => loadErrors[n]);
  if (!names.length) return null;
  const order = Object.keys(LAYER_WORDS);
  names.sort((a, b) => (order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 99 : order.indexOf(b)));
  return "Could not be loaded, so not shown: " + names.map(layerWord).join("; ") + ".";
}
