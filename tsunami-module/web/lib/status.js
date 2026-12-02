// View models for the status bar, banners, comparison panel, sources panel,
// gauges and footer. Everything here reads the state payload as given.

import { UNOFFICIAL_LABEL, levelKey, levelLong, levelRank, levelShort, modelBandLabel } from "./levels.js";
import { NOT_REPORTED, fmtNumber, fmtPercent, fmtSigned, fmtText, isNumber } from "./format.js";
import { fmtAge, fmtDuration, fmtUtc, fmtUtcShort } from "./time.js";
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
    // With a ledger: which message the level shown comes from, and when it is
    // kept from the previous copy, why.
    if (v.levelSource) items.push(v.levelSource);
    if (v.carriedText) items.push(v.carriedText);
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

// The grid edge (state.model_source_outside_grid, lane V 752c3ac): part of the
// estimated rupture source lies outside the model grid. One plain sentence, in the
// Details text that explains what the model is (statusnotes detailsView), PROPOSED
// wording for the owner. No official text changes with it.
export const SOURCE_EDGE_NOTE = "Part of the estimated earthquake source lies outside the model area, so arrival times toward that side are less certain.";

// The sentence when the record says the source is clipped (or carries the note), and
// the model ran; else null. A copy without the key says nothing (rule 3).
export function sourceEdgeText(state) {
  if (modelStatus(state) !== "ok") return null;
  const g = state && state.model_source_outside_grid && typeof state.model_source_outside_grid === "object" ? state.model_source_outside_grid : null;
  if (!g) return null;
  const noted = typeof g.note === "string" && g.note.trim() !== "";
  return g.clipped === true || noted ? SOURCE_EDGE_NOTE : null;
}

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

// ---- the official ledger (S1) -------------------------------------------------
// state.official_ledger carries, per region, the highest official level among
// every NTWC message series still in force and every official message read
// without its series id at this build, the message each level comes from,
// and whether it is kept from the previous copy of the page. A state
// without it (an older build) is read exactly as before: every function here
// answers "no ledger" and the views below add nothing.
// Nothing here lowers a level, ends a series or reads the clock. A level is
// shown at the higher of today's reading of state.official and the ledger's.

export const LEDGER_REGIONS = ["AK", "BC", "WA", "OR", "CA"];
// Low to high, as the ledger orders them. Unlike levels.js, "under evaluation"
// ranks here (above information, below watch), so a quiet message never hides
// an evaluation in progress.
export const LEDGER_ORDER = ["not_reported", "no_threat", "information", "under_evaluation", "watch", "advisory", "warning"];
const HISTORY_STATES = ["complete", "rebuilt", "carried", "incomplete"];

// The words of the ledger views. {name} marks a place a value goes.
export const LEDGER_TEXT = {
  "source.series": "Source: NTWC message {n}, sent {time} (series {id}).",
  "source.standing": "Source: the newest NTWC message ({n}, sent {time}).",
  // A level whose only basis is a message read without its series id: shown at
  // the level the message states, and said to be so.
  "source.list": "Source: an official NTWC message read without its series id (message {n}, sent {time}). Check tsunami.gov.",
  "source.nws_zone": "Official tsunami alert in force (NWS). The NTWC message for it has not been read. See tsunami.gov.",
  // The alert list was not read at this update: the zone alert is the one last read, and is said in the past tense.
  "source.nws_zone_carried": "An official tsunami alert (NWS) was in force at the last read of the NWS alert list. See tsunami.gov.",
  "source.previous_copy": "Source: the previous copy of this page. It named no message.",
  "source.not_reported": "No official level was read for {region}.",
  "carried.label": "CARRIED",
  "carried.text": "{region}: {LEVEL} is kept from the previous copy of this page. {reason} " +
    "This page does not lower a level without the official message that lowers it. Check tsunami.gov.",
  // True of a series not held, a folder not read, and a series read whose next number was not found absent.
  "carried.series_missing": "The message series that set it ({id}) could not be read in full at this update.",
  "carried.zone_read_failed": "The NWS alert list could not be read at this update.",
  // "In full": a list that answered but named a product that was not read, or a VTEC companion
  // that could not be told, is not read in full either.
  "carried.history_incomplete": "The NWS message lists could not be read in full at this update.",
  "carried.newest_not_read": "The newest NTWC message could not be read at this update.",
  // Whole sentences, used in place of "carried.text": the level is from an earlier message of
  // the same series (or of the same messages read without a series id), not from a previous copy.
  "carried.region_absent": "{region}: {LEVEL} is from message {m} of series {id}. Message {n} of that series does not name {region} and does not cancel it.",
  "carried.region_absent_list": "{region}: {LEVEL} is from message {m}, an official NTWC message read without its series id. " +
    "A later message of the same event does not name {region} and does not cancel it. Check tsunami.gov.",
  "carried.unknown": "The reason was not reported.",
  "history.rebuilt": "Message history was rebuilt from the NWS message lists (about 7 days).",
  "history.carried": "The NWS message lists could not be read in full at this build.",
  "history.incomplete": "Message history is incomplete: neither the previous copy's record nor the NWS message lists could be read. " +
    "Levels read at this update are shown. Check tsunami.gov.",
  "box.title": "Tsunami status not confirmed",
  "box.region_not_reported": "No official level was read for {regions}. This is not an all-clear. Check tsunami.gov.",
  "box.history_incomplete": "Message history could not be read at this update. This is not an all-clear. Check tsunami.gov.",
  "box.under_evaluation": "NTWC is evaluating the tsunami threat for {regions}. Check tsunami.gov.",
  "box.zones_not_read": "The NWS alert list could not be read at this update. This is not an all-clear. Check tsunami.gov.",
  "series.in_force": "{Level long} for {regions}: NTWC message {n}, sent {time}, about another earthquake than the newest message.",
  // The newest message was read without its series id: the page cannot tell which earthquake it is about.
  "series.in_force_plain": "{Level long} for {regions}: NTWC message {n}, sent {time} (series {id}).",
  "series.list": "{Level long} for {regions}: an official NTWC message read without its series id (message {n}, sent {time}). Check tsunami.gov.",
  // "Cancelled" only where the ending message is a cancellation (see seriesLines); any other end is its final message.
  "series.ended": "Cancelled by NTWC at {time} (message {n}).",
  "series.final": "Final message from NTWC at {time} (message {n})."
};

export function ledgerText(key, vars) {
  const t = Object.prototype.hasOwnProperty.call(LEDGER_TEXT, key) ? LEDGER_TEXT[key] : "";
  const v = vars || {};
  return t.replace(/\{([^}]+)\}/g, (m, name) => (Object.prototype.hasOwnProperty.call(v, name) ? String(v[name]) : m));
}

// Index in LEDGER_ORDER; a level the ledger does not know ranks with "not_reported".
export function ledgerRank(level) {
  const i = LEDGER_ORDER.indexOf(level);
  return i < 0 ? 0 : i;
}

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// Region names joined as "Alaska", "Alaska and Oregon", "Alaska, Oregon and California".
export function regionWords(codes) {
  const names = codes.map(regionLabel);
  if (names.length <= 1) return names.join("");
  return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

function numberText(n) {
  return isNumber(n) ? String(n) : NOT_REPORTED;
}

function normReading(v) {
  const o = typeof v === "string" ? { level: v } : (isObj(v) ? v : {});
  const sources = (Array.isArray(o.sources) ? o.sources : []).filter(isObj).map((s) => ({
    series: typeof s.series === "string" && s.series ? s.series : null,
    number: isNumber(s.number) ? s.number : null,
    sent: typeof s.sent === "string" && s.sent ? s.sent : null,
    source_url: typeof s.source_url === "string" && s.source_url ? s.source_url : null
  }));
  return {
    level: typeof o.level === "string" && o.level ? o.level : "not_reported",
    basis: typeof o.basis === "string" && o.basis ? o.basis : null,
    sources,
    // The message of a list reading (one read without its series id), when one gives the level.
    list: isObj(o.list) ? { number: isNumber(o.list.number) ? o.list.number : null,
      sent: typeof o.list.sent === "string" && o.list.sent ? o.list.sent : null } : null,
    zone: o.zone === true,
    carried: o.carried === true,
    carriedReason: typeof o.carried_reason === "string" && o.carried_reason ? o.carried_reason : null
  };
}

// The ledger as the page reads it, or null when the state has none (or one
// that carries no region levels, which is read as none).
export function ledgerView(state) {
  const L = state && typeof state === "object" ? state.official_ledger : null;
  if (!isObj(L) || !isObj(L.region_levels)) return null;
  const regions = {};
  for (const r of LEDGER_REGIONS) regions[r] = normReading(L.region_levels[r]);
  const h = isObj(L.history) ? L.history : {};
  // A history block that says nothing usable is not "complete": the page
  // cannot tell, so it says so.
  const hs = HISTORY_STATES.indexOf(h.state) >= 0 ? h.state : "incomplete";
  const st = isObj(L.standing) && typeof L.standing.series === "string" && L.standing.series
    ? { series: L.standing.series, number: isNumber(L.standing.number) ? L.standing.number : null } : null;
  return {
    regions,
    maxLevel: typeof L.max_level === "string" && L.max_level ? L.max_level : "not_reported",
    history: { state: hs, reason: typeof h.reason === "string" && h.reason.trim() ? h.reason.trim() : null },
    // Whether the NWS alert list was read at this build. null: the state does
    // not say (a copy built before the field existed), read as before.
    zonesRead: typeof L.zones_read === "boolean" ? L.zones_read : null,
    standing: st,
    series: (Array.isArray(L.series) ? L.series : []).filter(isObj)
  };
}

function seriesRow(L, key) {
  return L.series.find((x) => x.key === key) || null;
}

// The series id as a reader knows it ("tpaoox"); the key without its centre
// prefix when the ledger names no id.
function seriesId(L, key) {
  const row = typeof key === "string" ? seriesRow(L, key) : null;
  if (row && typeof row.series_id === "string" && row.series_id) return row.series_id;
  return typeof key === "string" && key ? key.replace(/^paaq-/, "") : NOT_REPORTED;
}

function isStanding(L, reading) {
  if (reading.basis === "standing") return true;
  return !!L.standing && reading.sources.some((s) => s.series === L.standing.series && s.number === L.standing.number);
}

// The level shown for one of the five regions: the higher, by LEDGER_ORDER, of
// today's reading of state.official and the ledger's reading. At a tie the
// ledger's reading stands, because it names its message. Without a ledger:
// today's reading only, with `ledger: false`.
export function shownReading(state, region, ledger) {
  const L = ledger === undefined ? ledgerView(state) : ledger;
  const official = state && state.official ? state.official : null;
  const own = official ? officialRegionLevel(official, region) : null;
  const ownLevel = typeof own === "string" && own ? own : "not_reported";
  if (!L) {
    return { ledger: false, level: ownLevel, basis: null, sources: [], list: null, zone: false, carried: false, carriedReason: null, fromNewest: true };
  }
  const lr = L.regions[region] || normReading(null);
  if (ledgerRank(ownLevel) > ledgerRank(lr.level)) {
    return { ledger: true, level: ownLevel, basis: "official", sources: [], list: null, zone: false, carried: false, carriedReason: null, fromNewest: true };
  }
  return Object.assign({ ledger: true, fromNewest: isStanding(L, lr) }, lr);
}

// The level shown for "all regions": the highest of today's top level and the
// five shown readings. `at` lists the regions that give it.
export function shownTop(state, ledger) {
  const L = ledger === undefined ? ledgerView(state) : ledger;
  const official = state && state.official ? state.official : null;
  const ownTop = official ? officialTopLevel(official) : null;
  const ownLevel = typeof ownTop === "string" && ownTop ? ownTop : "not_reported";
  if (!L) return { ledger: false, level: ownLevel, sources: [], carried: false, fromNewest: true, at: [], readings: [] };
  const readings = LEDGER_REGIONS.map((r) => Object.assign({ region: r }, shownReading(state, r, L)));
  let level = L.maxLevel;
  for (const x of readings) if (ledgerRank(x.level) > ledgerRank(level)) level = x.level;
  if (ledgerRank(ownLevel) > ledgerRank(level)) {
    return { ledger: true, level: ownLevel, sources: [], carried: false, fromNewest: true, at: [], readings };
  }
  const at = readings.filter((x) => x.level === level && x.ledger && x.basis !== "official");
  const sources = [];
  for (const x of at) {
    for (const s of x.sources) if (!sources.some((y) => y.series === s.series && y.number === s.number)) sources.push(s);
  }
  return {
    ledger: true, level, sources, at, readings,
    carried: at.length > 0 && at.every((x) => x.carried),
    // No region gives the level (it came from the ledger's own maximum, or
    // from text of the newest message): the newest message is the source.
    fromNewest: at.length === 0 || at.some((x) => x.fromNewest),
    basis: at.length ? at[0].basis : null
  };
}

// "Source: ..." for a shown reading, in the ledger's words. `where` is the
// region phrase ("Alaska", or "any region").
function sourceSentence(L, official, reading, where) {
  const basis = reading.basis;
  if (reading.level === "not_reported" || basis === "not_reported") return ledgerText("source.not_reported", { region: where });
  if (basis === "nws_zone") return LEDGER_TEXT[reading.carried === true ? "source.nws_zone_carried" : "source.nws_zone"];
  if (basis === "previous_copy") return LEDGER_TEXT["source.previous_copy"];
  if (basis === "list") {
    const m = reading.list || { number: null, sent: null };
    return ledgerText("source.list", { n: numberText(m.number), time: fmtUtcShort(m.sent) });
  }
  if (basis === "series") {
    const list = reading.sources.length ? reading.sources : [{ series: null, number: null, sent: null }];
    return list.map((s) => ledgerText("source.series", { n: numberText(s.number), time: fmtUtcShort(s.sent), id: seriesId(L, s.series) })).join(" ");
  }
  // "standing", or today's own reading of the newest message.
  const s = reading.sources[0] || null;
  return ledgerText("source.standing", {
    n: s ? numberText(s.number) : numberText(official ? official.message_number : null),
    time: fmtUtcShort(s ? s.sent : (official ? official.issued : null))
  });
}

function carriedReasonText(L, reading) {
  const s = reading.sources[0] || null;
  switch (reading.carriedReason) {
    case "series_missing": return ledgerText("carried.series_missing", { id: seriesId(L, s ? s.series : null) });
    case "zone_read_failed": return LEDGER_TEXT["carried.zone_read_failed"];
    case "history_incomplete": return LEDGER_TEXT["carried.history_incomplete"];
    case "newest_not_read": return LEDGER_TEXT["carried.newest_not_read"];
    default: return LEDGER_TEXT["carried.unknown"];
  }
}

// The sentence for one carried region, or null when its level is not carried.
export function carriedSentence(state, region, ledger) {
  const L = ledger === undefined ? ledgerView(state) : ledger;
  if (!L) return null;
  const reading = shownReading(state, region, L);
  if (!reading.carried) return null;
  if (reading.carriedReason === "region_absent") {
    // Not kept from a previous copy: the level is from an earlier message of the same series,
    // whose newer message does not name the region and does not cancel it.
    const s = reading.sources[0] || null;
    const vars = { region: regionLabel(region), LEVEL: levelShort(reading.level) };
    if (!s) return ledgerText("carried.region_absent_list", Object.assign(vars, { m: numberText(reading.list ? reading.list.number : null) }));
    const row = typeof s.series === "string" ? seriesRow(L, s.series) : null;
    return ledgerText("carried.region_absent", Object.assign(vars, {
      m: numberText(s.number), id: seriesId(L, s.series), n: numberText(row && isObj(row.newest) ? row.newest.number : null)
    }));
  }
  return ledgerText("carried.text", {
    region: regionLabel(region), LEVEL: levelShort(reading.level), reason: carriedReasonText(L, reading)
  });
}

// What the ledger says of each message series worth a line, in words: a series
// still in force that is not the newest message's own (the level it holds is
// not the newest message's), an alert in force read without its series id
// (key null), and a series that has ended (cancelled by NTWC, or by its final
// message). [] without a ledger. Each row:
// { key, id, state, level, regions, text, lines }.
export function seriesLines(state) {
  const L = ledgerView(state);
  if (!L) return [];
  const out = [];
  for (const row of L.series) {
    const key = typeof row.key === "string" ? row.key : null;
    const id = seriesId(L, key);
    const newest = isObj(row.newest) ? row.newest : {};
    const own = !!L.standing && key === L.standing.series;
    const lines = [];
    let text = null;
    let level = null;
    let regions = [];
    if (row.state === "in_force" && (!own || row.list === true)) {
      const levels = isObj(row.regions) ? row.regions : {};
      level = "not_reported";
      for (const c of LEDGER_REGIONS) if (ledgerRank(levels[c]) > ledgerRank(level)) level = levels[c];
      regions = LEDGER_REGIONS.filter((c) => levels[c] === level);
      if (ledgerRank(level) > 0) {
        // A row with no series id says so, and makes no claim about which earthquake it is.
        // "About another earthquake than the newest message" is said only when the ledger
        // names the series of the newest message and it is another one. When the newest
        // message was read without its series id (L.standing is then null) it may be this
        // series' own, so the row names its series and claims nothing more.
        const words = row.list === true ? "series.list" : (L.standing ? "series.in_force" : "series.in_force_plain");
        text = ledgerText(words, {
          "Level long": levelLong(level), regions: regionWords(regions), n: numberText(newest.number), time: fmtUtcShort(newest.sent), id
        });
        lines.push(text);
      }
    } else if (row.state === "ended") {
      const by = isObj(row.ended_by) ? row.ended_by : {};
      // "Cancelled" is said only where the ending message is a cancellation by its own document:
      // its CAP event, every VTEC line with action CAN, or a text that says cancelled. A series
      // of statements that ended by a final-message sentence alone was never cancelled.
      const basis = Array.isArray(by.basis) ? by.basis : [];
      const cancelled = basis.indexOf("cap_cancellation") >= 0 || basis.indexOf("vtec_can") >= 0 || newest.kind === "cancellation";
      text = ledgerText(cancelled ? "series.ended" : "series.final", { time: fmtUtcShort(by.sent), n: numberText(by.number) });
      lines.push(text);
    }
    if (lines.length) out.push({ key, id, state: row.state, level, regions, text, lines });
  }
  return out;
}

// The headline of the message a shown level comes from, when it is not the
// newest message and the ledger holds that message's headline (the series
// row names the headline of its newest message only).
function sourceHeadline(L, reading) {
  const s = reading.sources[0] || null;
  const row = s ? seriesRow(L, s.series) : null;
  const newest = row && isObj(row.newest) ? row.newest : null;
  if (!newest || newest.number !== s.number) return null;
  return typeof newest.headline === "string" && newest.headline.trim() ? newest.headline : null;
}

// The always-visible status bar for the selected region.
export function statusBarView(state, region) {
  const r = normalizeRegion(region);
  let official = state && state.official ? state.official : null;
  const dataAsOf = fmtUtc(state ? state.data_as_of : null);
  const L = ledgerView(state);
  // A ledger that names a level while no bulletin could be read: the levels
  // are shown, with the bulletin source marked unavailable.
  if (!official && L && (LEDGER_REGIONS.some((x) => ledgerRank(L.regions[x].level) > 0) || ledgerRank(L.maxLevel) > 0)) {
    official = { status: "unavailable" };
  }
  const chips = REGIONS.filter((x) => x.id !== "all").map((x) => {
    const reading = L ? shownReading(state, x.id, L) : null;
    const regionLevel = reading ? reading.level : (official ? officialRegionLevel(official, x.id) : null);
    const level = regionLevel === null || regionLevel === undefined ? "not_reported" : regionLevel;
    const chip = { region: x.id, label: x.label, levelKey: levelKey(level), short: levelShort(level), long: levelLong(level), selected: r === x.id };
    if (reading) {
      chip.carried = reading.carried;
      chip.source = sourceSentence(L, official, reading, x.label);
    }
    return chip;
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

  // With a ledger the level is the merged one (the higher of today's reading
  // and the ledger's), and the view says which message it comes from.
  let ledgerFields = null;
  if (L) {
    const shown = r === "all" ? shownTop(state, L) : shownReading(state, r, L);
    level = shown.level;
    const where = r === "all" ? "any region" : regionLabel(r);
    let sourceText;
    let carriedText = null;
    if (r === "all") {
      // One sentence per kind of source among the regions that give the level;
      // every series that gives it is named in the one series sentence.
      const sentences = [];
      const add = (reading) => {
        const t = sourceSentence(L, official, reading, where);
        if (sentences.indexOf(t) < 0) sentences.push(t);
      };
      const viaSeries = shown.at.filter((x) => x.basis === "series");
      if (viaSeries.length) {
        const union = [];
        for (const x of viaSeries) for (const s of x.sources) if (!union.some((y) => y.series === s.series && y.number === s.number)) union.push(s);
        add({ level, basis: "series", sources: union });
      }
      for (const x of shown.at) if (x.basis !== "series") add(x);
      if (!sentences.length) add({ level, basis: level === "not_reported" ? "not_reported" : "official", sources: [] });
      sourceText = sentences.join(" ");
      const carriedRegions = shown.at.filter((x) => x.carried).map((x) => x.region);
      if (shown.carried && carriedRegions.length) {
        carriedText = carriedRegions.map((c) => carriedSentence(state, c, L)).filter(Boolean).join(" ");
      }
    } else {
      sourceText = sourceSentence(L, official, shown, where);
      carriedText = carriedSentence(state, r, L);
    }
    const primary = r === "all" ? (shown.at.filter((x) => !x.fromNewest)[0] || shown.at[0] || null) : shown;
    ledgerFields = {
      levelSource: sourceText,
      levelSources: shown.sources.map((s) => Object.assign({}, s)),
      // Whether the level comes from the newest official message (the one the
      // fields of this view describe) and not from another series.
      levelFromNewest: shown.fromNewest === true,
      levelHeadline: !shown.fromNewest && primary ? sourceHeadline(L, primary) : null,
      carried: shown.carried === true,
      carriedText,
      historyState: L.history.state
    };
  }

  const sKey = statusKey(official.status);
  let bulletinStatusText = "Bulletin source: " + statusWord(official.status);
  if (sKey === "stale") bulletinStatusText += " - the bulletin route has been failing, this may not be the latest message";
  if (sKey === "unavailable") bulletinStatusText += " - no bulletin could be fetched";
  if (official.error) bulletinStatusText += " (" + String(official.error) + ")";

  const view = {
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
  return ledgerFields ? Object.assign(view, ledgerFields) : view;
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
  // A level kept from the previous copy of the page is said to be so.
  if (v.carried === true) flags.push(LEDGER_TEXT["carried.label"]);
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
  model_higher: "model above official",
  model_lower: "model below official - official stands",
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

// Who the shaded sea-floor depth comes from: the Sources credit below and the Key's
// depth line say it in the same words.
export const DEPTH_CREDIT = "NOAA NCEI ETOPO 2022";

// One note from the basemap payload, as plain words: a string of 400 characters or
// fewer after its spaces are tidied, else "" (nothing is ever written in its place).
function basemapNote(basemap, key) {
  const v = basemap && typeof basemap === "object" ? basemap[key] : null;
  const raw = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return raw.length > 400 ? "" : raw;
}

// The Key's line for the shaded depth: the credit, then the basemap's own note
// ("depth_note": display only, not used by the wave model) when the payload has one,
// then, only while the map is curved, "depth_note_north" (on the globe the shading
// north of 85 N is stretched; on the flat map nothing north of 85 N is shown). Only
// the payload's words are used; with no note the credit stands alone.
export function depthKeyText(basemap, curved = false) {
  const note = basemapNote(basemap, "depth_note");
  const north = curved === true ? basemapNote(basemap, "depth_note_north") : "";
  return "Shaded sea floor: depth from " + DEPTH_CREDIT + "." + (note ? " " + note : "") + (north ? " " + north : "");
}

// The Key's depth swatch: the shallowest and deepest colours of the ramp the tiles were
// baked with ("depth_swatch": ["#shelf", "#deep"], written by the bake), so the Key
// follows the tiles when the ramp changes. Only #RGB or #RRGGBB colours are taken; any
// other shape gives null and the Key draws no swatch box.
export function depthSwatch(basemap) {
  const v = basemap && typeof basemap === "object" ? basemap.depth_swatch : null;
  if (!Array.isArray(v) || v.length !== 2) return null;
  const hex = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  return v.every((c) => typeof c === "string" && hex.test(c)) ? [v[0], v[1]] : null;
}

export const ATTRIBUTIONS = [
  "USGS Earthquake Hazards Program (earthquake record)",
  "NOAA National Tsunami Warning Center (official bulletins)",
  "NOAA National Weather Service (tsunami and coastal alerts)",
  "Environment and Climate Change Canada (weather alerts for British Columbia; contains information licensed under the Open Government Licence - Canada)",
  "NOAA CO-OPS (tide gauges)",
  "NOAA National Data Buoy Center (DART buoys)",
  DEPTH_CREDIT + " (bathymetry)",
  "Natural Earth (land)",
  "Washington Geological Survey, Washington State Department of Natural Resources (tsunami hazard areas, Digital Data Series 22)",
  "Oregon DOGAMI (tsunami evacuation zones, Open-File Report O-13-19)",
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
