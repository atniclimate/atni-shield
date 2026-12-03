// The arrival list and the place card: pure view builders. No DOM, no clock of
// their own: every "now" is passed in, and it is only ever compared with the
// modelled windows (never used as a record time).
//
// Vocabulary
//   window   the modelled first-arrival window eta_earliest_utc .. eta_latest_utc,
//            "if a tsunami was generated" (a travel-time model, not a forecast)
//   opened   the reference clock is at or past the window's earliest edge
// Status words never say passed, over, ended or arrived: a window that began
// can still bring waves for hours.
//
// Times are said in the place's own clock with its zone token as the payload
// sends it (eta_local: "2026-11-29 19:25 AKST", "UTC-7" for British Columbia),
// or in UTC. The device's time zone is never used.

import {
  MODEL_LABEL_LEAD, MODEL_MARK_ALT, UNOFFICIAL_LABEL, levelClassOf, levelKey, levelLong, levelRank, levelShort, modelBandLabel, modelLabel
} from "./levels.js";
import { NOT_ESTIMATED, fmtAmplitudeMethods, isNumber } from "./format.js";
import { parseTime } from "./time.js";
import { REGIONS, filterSites, regionLabel } from "./sites.js";
import { HAZARD_ZONE_CAVEAT, officialContextView } from "./status.js";
import { NOT_LOADED, trackingView } from "./tracking.js";

export const NOT_ESTIMATED_ROW = "Arrival time not estimated";
export const WINDOW_LEAD = "Earliest a wave could arrive here, if one was generated";
export const LOCAL_NOT_REPORTED = "local time not reported";
export const RANGE_NOT_ESTIMATED = "range not estimated";
export const LIST_TITLE = "Arrival times";
export const LIST_LABEL = "Places by earliest modelled arrival window, earliest first";
// The list's one explanatory sentence, in its head (it scrolls away; the
// label and the method stay in view above the rows). One line on a 320 px
// phone, and the card's own wording (WINDOW_LEAD).
export const LIST_LEAD = "When a wave could first arrive, if one was generated.";
export { UNOFFICIAL_LABEL };

// Values the data service sent that cannot be right are never turned into a
// display value: the window or range reads "not estimated", and the card says
// why in neutral words.
const WINDOW_PROBLEMS = {
  inverted: "its earliest time is after its latest",
  before_origin: "it ends before the earthquake's origin time"
};
export function windowProblemText(win) {
  const why = win && win.invalid ? WINDOW_PROBLEMS[win.invalid] : null;
  return why ? "The data service sent an arrival window that cannot be right: " + why + "." : null;
}

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n) { return n < 10 ? "0" + n : String(n); }
function finite(v) { return typeof v === "number" && Number.isFinite(v); }

// ---- clock arithmetic (integers only, so a tick over 217 rows stays cheap) ----

// Wall-clock parts of an instant at a fixed offset from UTC.
function wall(ms, offsetMin) {
  const t = ms + offsetMin * MIN;
  const dayIndex = Math.floor(t / DAY);
  const inDay = t - dayIndex * DAY;
  const h24 = Math.floor(inDay / HOUR);
  const m = Math.floor((inDay - h24 * HOUR) / MIN);
  // 1970-01-01 was a Thursday (4).
  const dow = ((dayIndex + 4) % 7 + 7) % 7;
  return { dayIndex, h24, m, dow, h12: h24 % 12 === 0 ? 12 : h24 % 12, ampm: h24 < 12 ? "am" : "pm" };
}

// "7:15 pm"
export function clock12(ms, offsetMin) {
  const w = wall(ms, offsetMin);
  return w.h12 + ":" + pad2(w.m) + " " + w.ampm;
}

// "04:15"
export function clock24(ms, offsetMin) {
  const w = wall(ms, offsetMin || 0);
  return pad2(w.h24) + ":" + pad2(w.m);
}

// "Sunday Nov 29" (or "Sun Nov 29" when short) for an instant at an offset.
export function dayLong(ms, offsetMin, short) {
  const d = new Date(ms + (offsetMin || 0) * MIN);
  return (short ? DAYS : DAYS_LONG)[d.getUTCDay()] + " " + MONTHS[d.getUTCMonth()] + " " + d.getUTCDate();
}

// ---- the place's own clock ------------------------------------------------------

// The place's offset from UTC and its zone word, read from the payload's own
// pair eta_utc / eta_local (the local stamp is cut to the minute). Rounded to
// 15 minutes; null when either is missing or the pair does not agree with
// itself. The zone word is kept exactly as sent ("AKST", "PST", "UTC-7").
export function zoneOf(props) {
  const p = props || {};
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?\s+(\S.*)$/.exec(String(p.eta_local || "").trim());
  const utc = parseTime(p.eta_utc);
  if (!m || utc === null) return null;
  const local = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const raw = (local - Math.floor(utc / MIN) * MIN) / MIN;
  const offsetMin = Math.round(raw / 15) * 15;
  if (Math.abs(raw - offsetMin) > 2 || Math.abs(offsetMin) > 14 * 60) return null;
  return { offsetMin, zone: m[6].trim() };
}

// The window on one clock. `twelve` gives "7:15 to 7:35 pm", else "04:15 to 04:36".
// The weekday is added when the window crosses midnight on that clock, or when
// it starts on another date than `dayRefMs` (the copy's own build time) there.
function onClock(startMs, endMs, ranged, offsetMin, zone, twelve, dayRefMs) {
  const a = wall(startMs, offsetMin);
  const b = wall(endMs, offsetMin);
  const crosses = ranged && a.dayIndex !== b.dayIndex;
  const ref = finite(dayRefMs) ? wall(dayRefMs, offsetMin) : null;
  const showDay = crosses || (ref !== null && ref.dayIndex !== a.dayIndex);
  const t = (w, withAmPm) => twelve ? w.h12 + ":" + pad2(w.m) + (withAmPm ? " " + w.ampm : "") : pad2(w.h24) + ":" + pad2(w.m);
  const sAmPm = !ranged || crosses || a.ampm !== b.ampm;
  const start = (showDay ? DAYS[a.dow] + " " : "") + t(a, sAmPm);
  const startLong = (showDay ? DAYS_LONG[a.dow] + " " : "") + t(a, sAmPm);
  let end;
  let endLong;
  if (ranged) {
    end = "to " + (crosses ? DAYS[b.dow] + " " : "") + t(b, true) + " " + zone;
    endLong = "to " + (crosses ? DAYS_LONG[b.dow] + " " : "") + t(b, true) + " " + zone;
  } else {
    end = zone + ", " + RANGE_NOT_ESTIMATED;
    endLong = end;
  }
  return { start, end, text: start + " " + end, aria: startLong + " " + endLong, crosses, showDay, zone };
}

function noWindow(invalid) {
  return { has: false, ranged: false, startMs: null, endMs: null, fromMs: null, toMs: null, offsetMin: null, zone: null, local: null, utc: null,
    dayLong: null, utcDay: null, note: null, invalid: invalid || null };
}

// The modelled arrival window of one place, from its feature properties.
// The start is rounded down and the end up, so the window shown is never
// narrower than the model's (fromMs / toMs are those shown minutes; every
// window the card and the list print uses them). A missing range or local
// time is said, never filled in. A window that cannot be right (earliest
// after latest, or ending before the earthquake's origin time, when that is
// known) is not shown at all: has is false and invalid names the problem
// ("inverted" | "before_origin"); it is never reordered into a window.
//   { has, ranged, startMs, endMs, fromMs, toMs, offsetMin, zone, local, utc, dayLong, utcDay, note, invalid }
//   local / utc: { start, end, text, aria, crosses, showDay, zone }
export function arrivalWindow(props, dayRefMs, originMs) {
  const p = props || {};
  const eta = parseTime(p.eta_utc);
  const e = parseTime(p.eta_earliest_utc);
  const l = parseTime(p.eta_latest_utc);
  if (eta === null && (e === null || l === null)) return noWindow(null);
  const ranged = e !== null && l !== null;
  if (ranged && e > l) return noWindow("inverted");
  const startMs = ranged ? e : eta;
  const endMs = ranged ? l : eta;
  if (finite(originMs) && endMs < originMs) return noWindow("before_origin");
  const s = Math.floor(startMs / MIN) * MIN;
  const t = ranged ? Math.ceil(endMs / MIN) * MIN : s;
  const z = zoneOf(p);
  const utc = onClock(s, t, ranged, 0, "UTC", false, dayRefMs);
  const local = z ? onClock(s, t, ranged, z.offsetMin, z.zone, true, dayRefMs) : null;
  return {
    has: true, ranged, startMs, endMs, fromMs: s, toMs: t,
    offsetMin: z ? z.offsetMin : null,
    zone: z ? z.zone : null,
    local, utc,
    dayLong: z ? dayLong(s, z.offsetMin) : null,
    utcDay: dayLong(s, 0, true),
    note: z ? null : LOCAL_NOT_REPORTED,
    invalid: null
  };
}

// The earthquake's origin time as epoch ms, from the state (state.event), or
// null. The arrival list and the card use it to refuse a window that ends
// before the earthquake.
export function originMsOf(state) {
  const ev = state && state.event ? state.event : null;
  return ev ? parseTime(ev.origin_time) : null;
}

// The window as a row shows it: in the place's clock (Local) or in UTC. A
// place with no local time falls back to UTC, which carries its own zone.
export function windowOn(win, mode) {
  if (!win || !win.has) return { start: NOT_ESTIMATED_ROW, end: "", text: NOT_ESTIMATED_ROW, aria: NOT_ESTIMATED_ROW, utc: false };
  if (mode === "utc" || !win.local) return Object.assign({ utc: true }, win.utc);
  return Object.assign({ utc: false }, win.local);
}

// ---- the reference clock ------------------------------------------------------

// What "now" the status words are measured from, built on lib/time.js makeClock.
// A device clock that reads earlier than the copy's build time is provably
// wrong: every "in about" word is withheld and the reason is said. No clock,
// no words. The window times stay: they come from the data.
export function clockCheck(clock) {
  const c = clock || null;
  if (!c || c.kind === "none" || typeof c.now !== "function") {
    return { ok: false, kind: "none", nowMs: null, source: null, nowLabel: null,
      reason: "No reference time was reported, so times from now are not shown. The window times are still right." };
  }
  if (c.kind === "device" && typeof c.behind === "function" && c.behind()) {
    const built = finite(c.referenceMs) ? " (" + clock24(c.referenceMs, 0) + " UTC)" : "";
    return { ok: false, kind: "behind", nowMs: null, source: null, nowLabel: null,
      reason: "This device's clock reads earlier than the time this page was built" + built +
        ", so it is wrong. Times from now are hidden. The window times are still right." };
  }
  const nowMs = c.now();
  if (!finite(nowMs)) {
    return { ok: false, kind: "none", nowMs: null, source: null, nowLabel: null,
      reason: "No reference time was reported, so times from now are not shown. The window times are still right." };
  }
  const source = c.kind === "server" ? "by the data service clock" : c.kind === "recorded" ? "at the recorded time" : "by this device's clock";
  return { ok: true, kind: c.kind, nowMs, source, nowLabel: c.kind === "recorded" ? "Recorded time" : "Now", reason: null };
}

// ---- status words ---------------------------------------------------------------

function floor5(min) { return Math.floor(min / 5) * 5; }
function spanWords(min) {
  if (min < 60) return min + " min";
  const h = Math.floor(min / 60);
  const r = min % 60;
  return h + " h" + (r ? " " + pad2(r) + " min" : "");
}

// Where a reference time falls against a window.
//   before   "in about 45 min" (rounded DOWN to 5 min: never more time than there is)
//   open     "open now"
//   began    "began 3 h ago; can last hours" (rounded DOWN too: "began under
//            5 min ago" in the first five minutes, never more time than the
//            clock supports)
//   none     "" (the row says "Arrival time not estimated" once, in the window slot)
//   withheld "" (the list says why once, above the rows)
export function windowStatus(win, nowMs) {
  if (!win || !win.has) return { key: "none", text: "", long: NOT_ESTIMATED_ROW + "." };
  if (!finite(nowMs)) return { key: "withheld", text: "", long: "Time from now not shown." };
  const toStart = (win.startMs - nowMs) / MIN;
  if (toStart > 0) {
    const text = toStart < 5 ? "in under 5 min" : "in about " + spanWords(floor5(toStart));
    return { key: "before", text, long: "The window opens " + text + "." };
  }
  if (nowMs <= win.endMs) return { key: "open", text: "open now", long: "The window is open now. Waves can last hours." };
  const since = (nowMs - win.startMs) / MIN;
  const ago = since < 5 ? "under 5 min ago" : since < 60 ? floor5(since) + " min ago" : Math.floor(since / 60) + " h ago";
  return { key: "began", text: "began " + ago + "; can last hours", long: "The window began " + ago + ". Waves can last hours." };
}

// ---- names ----------------------------------------------------------------------

// "Reservation" or "Trust land" for a name that occurs twice in one region
// (18 pairs today, sometimes minutes apart). null for a unique name.
export function shortAreaType(areaType) {
  const t = String(areaType || "").split(" (")[0].trim();
  if (!t || t === "not reported") return null;
  if (/^off-reservation trust land$/i.test(t)) return "Trust land";
  if (/^first nation reserve lands$/i.test(t)) return "Reserve";
  if (/^first nation location point$/i.test(t)) return "Location point";
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function nameQualifiers(views) {
  const count = new Map();
  for (const v of views || []) { const k = v.state + "|" + v.name; count.set(k, (count.get(k) || 0) + 1); }
  const out = new Map();
  for (const v of views || []) {
    if (count.get(v.state + "|" + v.name) < 2) { out.set(v.id, null); continue; }
    out.set(v.id, shortAreaType(v.areaType) || (v.nameFull !== v.name ? v.nameFull : null));
  }
  return out;
}

// ---- order, scope, filters --------------------------------------------------------

// Ids by the start of the window (the edge a reader acts on), ties by name then
// id; places with no time last, by name. winById: Map id -> arrivalWindow.
export function arrivalOrder(views, winById) {
  const key = (v) => { const w = winById ? winById.get(v.id) : null; return w && w.has ? w.startMs : null; };
  return (views || []).slice().sort((a, b) => {
    const x = key(a);
    const y = key(b);
    if (x === null && y !== null) return 1;
    if (y === null && x !== null) return -1;
    if (x !== null && y !== null && x !== y) return x - y;
    return String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id));
  }).map((v) => v.id);
}

export function isModelHigher(view) {
  return !!(view && (view.showBoth || view.displayIsModel) && view.modelBand !== null && view.modelBand !== undefined);
}

// The places in the region, area and name filter the conductor owns.
export function scopeViews(views, { region = "all", area = null, text = "" } = {}) {
  return filterSites(views || [], { region, area, text });
}

// Which ids are listed: the scope, then the one-press filter ("model" or
// "coastal"), plus keepIds (the selected and the focused place), which are
// never hidden by a filter.
//   { ids: Set, matched: number, kept: number }
export function listedIds(views, { region = "all", area = null, text = "", filter = null, coastalIndex = null, keepIds = [] } = {}) {
  const scope = scopeViews(views, { region, area, text });
  const ids = new Set();
  for (const v of scope) {
    if (filter === "model" && !isModelHigher(v)) continue;
    if (filter === "coastal" && !(coastalIndex && coastalIndex.has(v.id))) continue;
    ids.add(v.id);
  }
  const matched = ids.size;
  let kept = 0;
  const all = new Set((views || []).map((v) => v.id));
  for (const id of keepIds || []) {
    if (id && all.has(id) && !ids.has(id)) { ids.add(id); kept += 1; }
  }
  return { ids, matched, kept, scopeCount: scope.length };
}

// Region cells: "All 217", "AK 92" ... in the fixed order.
export function regionCells(views, region) {
  const counts = {};
  for (const v of views || []) counts[v.state] = (counts[v.state] || 0) + 1;
  return REGIONS.map((r) => {
    const n = r.id === "all" ? (views || []).length : counts[r.id] || 0;
    return {
      id: r.id, code: r.id === "all" ? "All" : r.id, count: n,
      label: r.id === "all" ? "all regions" : r.label,
      pressed: (region || "all") === r.id,
      srText: (n === 1 ? " place, " : " places, ") + (r.id === "all" ? "all regions" : r.label)
    };
  });
}

function joinWords(list) {
  if (list.length <= 1) return list.join("");
  return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
}

// The model filter's word: "Model above official" (the model's band is above the
// official level; renamed from "Model higher" so it is not read as the class word
// "Model: higher"), "Above official" where the list is too narrow for it
// (ui/arrivals.css, the 320 px list).
export const MODEL_FILTER_WORDS = { long: "Model above official", short: "Above official" };

// The two one-press filters, counted inside the current scope. The button
// shows the word and the count; `sr` is read after them (visually hidden), so
// the accessible name starts with exactly what is seen ("Model above official
// 12 places ...", WCAG 2.5.3).
export function filterCells(scope, coastalIndex) {
  let model = 0;
  let coastal = 0;
  let top = null;
  const issuers = [];
  const RANK = { warning: 0, watch: 1, advisory: 2, statement: 3 };
  const rank = (e) => (e && Object.prototype.hasOwnProperty.call(RANK, e.kind) ? RANK[e.kind] : 9);
  for (const v of scope || []) {
    if (isModelHigher(v)) model += 1;
    const e = coastalIndex ? coastalIndex.get(v.id) : null;
    if (e) {
      coastal += 1;
      if (!top || rank(e) < rank(top)) top = e;
      for (const it of e.items || [e]) if (it && it.issuer && issuers.indexOf(it.issuer) < 0) issuers.push(it.issuer);
    }
  }
  const places = (n) => (n === 1 ? " place" : " places");
  return {
    model: { id: "model", word: MODEL_FILTER_WORDS.long, short: MODEL_FILTER_WORDS.short, count: model,
      sr: places(model) + " where the model band is above official, unofficial" },
    coastal: { id: "coastal", word: "Coastal alert", count: coastal, product: top && top.product ? top.product : null,
      sr: places(coastal) + " in an official coastal alert area" + (issuers.length ? ", issued by " + joinWords(issuers) : ", none listed here") }
  };
}

// What the filter buttons say after their word while the places are not
// loaded: the count is unknown, not 0.
export function filterUnknownText(sitesError) {
  return ", count not known: " + (sitesError ? "places not loaded" : "places loading");
}

// "57 of 92 in Alaska, earliest first."
export function countLine({ matched = 0, kept = 0, scopeCount = 0, region = "all", area = null, filter = null } = {}) {
  const where = area && area.label ? area.label : region && region !== "all" ? regionLabel(region) : "all regions";
  let s = matched === scopeCount
    ? scopeCount + (scopeCount === 1 ? " place" : " places") + " in " + where + ", earliest first."
    : matched + " of " + scopeCount + " in " + where + ", earliest first.";
  if (filter === "model") s += " Only places where the model band is above official.";
  if (filter === "coastal") s += " Only places inside an official coastal alert area.";
  if (kept) s += kept === 1 ? " The place you chose stays listed." : " The places you chose stay listed.";
  return s;
}

// What the list says when nothing is listed, and why.
export function emptyText({ loading = false, sitesLoaded = true, sitesError = null, total = 0, scopeCount = 0, text = "", filter = null, region = "all", area = null } = {}) {
  const where = area && area.label ? area.label : region && region !== "all" ? regionLabel(region) : "any region";
  if (!sitesLoaded && sitesError) return "The places could not be loaded (" + String(sitesError) + "). The official status still applies. Check tsunami.gov.";
  if (!sitesLoaded && loading) return "Loading the places and their arrival windows.";
  if (!sitesLoaded) return "No place data was received. Check tsunami.gov for the official status.";
  if (!total) return "No Tribal locations were received.";
  if (!scopeCount && String(text || "").trim()) return "No place name in " + where + " matches \"" + String(text).trim() + "\".";
  if (!scopeCount) return "No Tribal locations in " + where + ".";
  if (filter === "model") return "No place in " + where + " has a model band above official.";
  if (filter === "coastal") return "No place in " + where + " is inside an official coastal alert area.";
  return "No places to show.";
}

// The line under the regions when the list is cut to one area. The count is
// the count line's job, so it is not said twice. The button clears only the
// area: the region stays, and the button says so.
//   { text: "Showing Clallam County, WA.", button: "Show all of Washington" } | null
export function areaLine(area, region) {
  if (!area) return null;
  const where = area.label || area.name || "one area";
  const r = region && region !== "all" ? region : null;
  return { text: "Showing " + where + ".", button: r ? "Show all of " + regionLabel(r) : "Show all places" };
}

// Which clock the "in about" words follow, said once in the list's head in
// plain words (the full record times are in Details > About this copy). A
// withheld clock says nothing here: the reason sits above the rows.
export function clockLine(check) {
  if (!check || !check.ok) return "";
  if (check.kind === "server") return "Times from now follow the data service clock.";
  if (check.kind === "recorded") return "Times from now are measured from the recorded time, not the current time.";
  return "Times from now follow this device's clock.";
}

// Whether the head stays and only the rows scroll ("split", the desktop rail
// and a phone panel at normal text), or the whole list scrolls under its
// sticky label ("flow": large text, a short box, or any box where the head
// would take the larger share). Split while the rows keep three fifths of the
// box and room for eight rows; leaving flow needs 24 px more, so a box at the
// edge does not flip back and forth.
//   box, head, sticky: heights in px; fontPx: the list's font size in px
export function listFit({ box = 0, head = 0, sticky = 0, fontPx = 14, current = "split" } = {}) {
  if (!(box > 0)) return current === "flow" ? "flow" : "split";
  const need = Math.max(box * 0.6, 32 * fontPx) + (current === "flow" ? 24 : 0);
  return box - head - sticky >= need ? "split" : "flow";
}

// ---- what a row says ----------------------------------------------------------------

// The region's official level as sent (state.official.region_levels), or undefined.
export function regionLevelOf(state, regionId) {
  const rl = state && state.official && state.official.region_levels ? state.official.region_levels : null;
  if (!rl || !Object.prototype.hasOwnProperty.call(rl, regionId)) return undefined;
  return rl[regionId];
}

// An official level face on a row only when the place's level asks for action
// (watch or higher) or differs from its region's level. The level is the one
// the API sends for the place (display_level; the official one when the model
// stands in for an unranked official level).
export function rowBadge(view, regionLevel) {
  if (!view) return null;
  const lvl = view.displayIsModel ? view.officialLevel : view.displayLevel;
  const key = levelKey(lvl);
  const rank = levelRank(lvl);
  const action = rank !== null && rank >= levelRank("watch");
  const differs = key !== levelKey(regionLevel);
  if (!action && !differs) return null;
  return { key, short: levelShort(lvl), long: levelLong(lvl) };
}

// "Model: middle": the model's own band by class, never an official level's name
// (lib/levels.js MODEL_CLASS_WORDS; the row carries a mark in the class's colour
// and the panel one footnote, MODEL_FOOTNOTE). A band with no class is said as
// lib/levels.js modelBandLabel says it.
export function modelWords(view) {
  if (!isModelHigher(view)) return null;
  return modelLabel(view.modelBand) || MODEL_LABEL_LEAD + modelBandLabel(view.modelBand);
}

// "Coastal Flood Warning (NWS)", by event and issuer; "+1 more" when more than
// one alert covers the place.
export function coastalWords(entry) {
  if (!entry) return null;
  const n = typeof entry.count === "number" ? entry.count : 1;
  return String(entry.event || "Coastal alert (type not reported)") + " (" + String(entry.issuer || "issuer not reported") + ")" +
    (n > 1 ? ", +" + (n - 1) + " more" : "");
}

// Everything on a row that does not move with the clock.
//   ctx: { mode: "local"|"utc", qualifier, regionLevel, coastalEntry, dayRefMs }
export function rowBase(view, props, ctx) {
  const c = ctx || {};
  const win = c.win || arrivalWindow(props, c.dayRefMs);
  const on = windowOn(win, c.mode);
  const badge = rowBadge(view, c.regionLevel);
  // Each note: `text` is what the row shows; `more` is said after the
  // visible words to a screen reader (nothing that contradicts them).
  const notes = [];
  const model = modelWords(view);
  if (model) {
    const cls = levelClassOf(view.modelBand);
    // The fuller words after the visible ones: unofficial, and above which official level
    // (the visible "Model: middle" no longer says "unofficial"; the list's description
    // carries the footnote once). Beside an official level with no rank the model is not
    // above anything (whether or not it stands in on the map), so it says the model is
    // shown in its place.
    notes.push({ kind: "model", key: view.modelKey, cls, mark: cls === null ? null : MODEL_MARK_ALT[cls], text: model,
      more: levelRank(view.officialLevel) === null
        ? "Unofficial model estimate, shown in place of official " + String(view.officialShort)
        : "Unofficial model estimate, above official " + String(view.officialShort) });
  }
  const coastal = coastalWords(c.coastalEntry || null);
  if (coastal) {
    notes.push({ kind: "coastal", sub: String(c.coastalEntry.kind || "alert"), cz: c.coastalEntry.product || null, text: coastal,
      more: (c.coastalEntry.until ? String(c.coastalEntry.until) + ". " : "") + "Separate from the tsunami status" });
  }
  if (view.inconsistency) notes.push({ kind: "warn", text: "Inconsistent data: official level shown", more: String(view.inconsistency) });
  if (win.has && on.utc && c.mode !== "utc") notes.push({ kind: "info", text: LOCAL_NOT_REPORTED, more: "" });
  // The accessible name is the row's visible words in screen order, as one
  // run (name, qualifier, region, window; then the status words, the level
  // face and the notes), and only then the words a screen reader needs that
  // are not on screen (WCAG 2.5.3, label in name). The parts that do not move
  // with the clock are built here once, so a tick joins a few strings per row.
  const runHead = [view.name, c.qualifier || null, view.state || null].filter(Boolean).join(", ") + ", " + on.text;
  const runTail = (badge ? ", " + badge.short : "") + notes.map((n) => ", " + n.text).join("");
  const moreTail = (badge ? ["Official level: " + badge.long] : []).concat(notes.map((n) => n.more).filter(Boolean));
  const problem = windowProblemText(win);
  if (problem) moreTail.push(problem.replace(/\.$/, ""));
  return {
    id: view.id,
    name: view.name,
    qualifier: c.qualifier || null,
    region: view.state || null,
    win,
    on,
    badge,
    notes,
    runHead,
    runTail,
    moreTail
  };
}

// The row's accessible name: exactly the visible words first, in order, then
// "Modelled window, unofficial", a withheld clock, the official level and the
// notes' extra words. Sentences joined with ". ", no pipes.
export function rowAria(base, status, check) {
  const st = status && status.text ? ", " + status.text : "";
  const more = [];
  if (base.win && base.win.has) {
    more.push("Modelled window, unofficial");
    if (!st && check && !check.ok) more.push("Time from now hidden");
  }
  for (const m of base.moreTail || []) more.push(m);
  return base.runHead + st + base.runTail + (more.length ? ". " + more.join(". ") : "") + ".";
}

// ---- the now line ----------------------------------------------------------------------

// How many listed rows (in order) have a window that opened at or before now.
// Untimed rows are never counted.
export function openedCount(orderIds, winById, nowMs) {
  if (!finite(nowMs)) return null;
  let n = 0;
  for (const id of orderIds || []) {
    const w = winById.get(id);
    if (!w || !w.has) break;
    if (w.startMs <= nowMs) n += 1; else break;
  }
  return n;
}

// The distinct zones of the listed places, in list order: [{ zone, offsetMin }].
export function zonesOf(orderIds, winById) {
  const out = [];
  const seen = new Set();
  for (const id of orderIds || []) {
    const w = winById.get(id);
    if (!w || !w.has || w.zone === null) continue;
    const k = w.zone + "|" + w.offsetMin;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ zone: w.zone, offsetMin: w.offsetMin });
  }
  return out;
}

// The one zone the now line speaks in: that of the first place after it (the
// next window), else the last one before it; null when no listed place has a
// local time (the line then speaks UTC). orderIds: the listed ids in order.
export function nowZone(orderIds, winById, opened) {
  const ids = orderIds || [];
  const at = finite(opened) ? opened : 0;
  const zoneAt = (i) => { const w = winById.get(ids[i]); return w && w.has && w.zone !== null ? { zone: w.zone, offsetMin: w.offsetMin } : null; };
  for (let i = at; i < ids.length; i += 1) { const z = zoneAt(i); if (z) return z; }
  for (let i = Math.min(at, ids.length) - 1; i >= 0; i -= 1) { const z = zoneAt(i); if (z) return z; }
  return null;
}

// One line in ink between the windows that have opened and the rest. It
// follows the clock, never the wave slider, and it is not the map's front.
// One clock only, so the line stays one line: the next window's zone (zone),
// or UTC in UTC mode or when no zone is known. `zones` (older callers): the
// first is used.
//   { label: "Now 12:12 am PST", text: "Windows above have opened (model)." }
export function nowLineView(check, { mode = "local", zone = undefined, zones = [], opened = 0, timed = 0 } = {}) {
  if (!check || !check.ok) return null;
  const t = check.nowMs;
  const z = zone !== undefined ? zone : (zones && zones.length ? zones[0] : null);
  const clock = mode === "utc" || !z ? clock24(t, 0) + " UTC" : clock12(t, z.offsetMin) + " " + z.zone;
  const label = check.nowLabel + " " + clock;
  let text;
  if (!timed) text = "No window in this list is modelled.";
  else if (opened === 0) text = "No window in this list has opened yet (model).";
  else if (opened >= timed) text = "Every window in this list has opened (model). Waves can last hours.";
  else text = "Windows above have opened (model).";
  return { label, text, aria: label + ". " + text };
}

// ---- the head of the list ----------------------------------------------------------------

// Said once above the rows when the listed regions do not share one official
// level, so an unmarked row is never read as another region's level.
export function officialRegionsText(state, regionIds) {
  const rl = state && state.official && state.official.region_levels ? state.official.region_levels : null;
  const ids = (regionIds || []).filter((r) => rl && Object.prototype.hasOwnProperty.call(rl, r));
  if (!ids.length) return state && state.official ? null : "Official level: not reported. Check tsunami.gov.";
  const keys = new Set(ids.map((r) => levelKey(rl[r])));
  if (keys.size <= 1) return null;
  const byLevel = new Map();
  for (const r of ids) {
    const k = levelKey(rl[r]);
    if (!byLevel.has(k)) byLevel.set(k, { level: rl[r], ids: [] });
    byLevel.get(k).ids.push(r);
  }
  const rankOf = (k) => { const x = levelRank(k); return x === null ? -1 : x; };
  const parts = Array.from(byLevel.entries())
    .sort((a, b) => rankOf(b[0]) - rankOf(a[0]))
    .map(([, g]) => levelLong(g.level) + " in " + g.ids.join(", "));
  return "Official levels differ by region: " + parts.join("; ") + ".";
}

// The method, said once under the label above the rows, as the data names it.
export function methodLine(views) {
  const methods = [];
  for (const v of views || []) if (v.methodText && methods.indexOf(v.methodText) < 0) methods.push(v.methodText);
  return "Method: " + (methods.length ? methods.join("; ") : "not reported") + ".";
}

// ---- keyboard ------------------------------------------------------------------------------

// Next row index for a key, or null when the key does not move.
export function moveIndex(key, index, count, page = 10) {
  if (!count) return null;
  const clamp = (i) => Math.max(0, Math.min(count - 1, i));
  const i = index < 0 ? -1 : index;
  switch (key) {
    case "ArrowDown": return clamp(i + 1);
    case "ArrowUp": return clamp(i < 0 ? 0 : i - 1);
    case "PageDown": return clamp(i + page);
    case "PageUp": return clamp(i - page);
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

// Combining marks U+0300 to U+036F, built without non-ASCII source text.
const MARKS = new RegExp("[" + String.fromCharCode(0x300) + "-" + String.fromCharCode(0x36f) + "]", "g");
function fold(s) { return String(s || "").normalize("NFD").replace(MARKS, "").toLowerCase(); }

// Type-ahead: the next row after `from` (wrapping) whose name starts with what
// was typed; repeating one letter cycles through names with that letter; -1
// when none.
export function typeAhead(names, from, buffer) {
  const b = fold(buffer);
  if (!b || !names || !names.length) return -1;
  const n = names.length;
  const same = b.split("").every((ch) => ch === b[0]);
  const start = finite(from) && from >= 0 ? from : -1;
  // A longer buffer may still match the current row; one letter moves on.
  const first = b.length > 1 && !same ? 0 : 1;
  for (let k = first; k < n + first; k += 1) {
    const i = ((start + k) % n + n) % n;
    const name = fold(names[i]);
    if (name.startsWith(b) || (same && name.startsWith(b[0]))) return i;
  }
  return -1;
}

// ---- keep the reader's place ---------------------------------------------------------------

// rows: [{ id, top, height }] in order (offsetTop inside the scroller). The
// anchor is the first row whose bottom is below the top of the scroll box, and
// how far into it the box is.
export function scrollAnchor(rows, scrollTop) {
  for (const r of rows || []) {
    if (r.top + r.height > scrollTop) return { id: r.id, offset: scrollTop - r.top };
  }
  return null;
}

// After a change: the scrollTop that keeps the anchor row where it was, or null
// when that row is gone (the caller keeps its scrollTop).
export function anchoredScrollTop(anchor, rows) {
  if (!anchor) return null;
  for (const r of rows || []) if (r.id === anchor.id) return Math.max(0, r.top + anchor.offset);
  return null;
}

// ---- the place card ----------------------------------------------------------------------------

const M_TO_FT = 3.28084;

// One unit of a range, to `dp` decimals: "0.02 to 0.73 m". A low end under
// half a step says "less than 0.01"; both ends under one step say "less than
// 0.01 m at both ends". When the two ends would not read as two values ("0.01
// to 0.01", "less than 0.01 to 0.01") the range gets one more decimal, rounded
// outward (low down, high up), so the printed range still holds the model's.
// Ends that are equal in the data say "at both ends".
function unitRange(lo, hi, dp, unit) {
  const step = Math.pow(10, -dp);
  const s = step.toFixed(dp);
  const under = "less than " + s;
  if (hi < step) return under + " " + unit + " at both ends";
  const lowUnder = lo < step / 2;
  const a = lowUnder ? under : lo.toFixed(dp);
  const b = hi.toFixed(dp);
  if (a !== b && !(lowUnder && b === s)) return a + " to " + b + " " + unit;
  if (lo === hi) return b + " " + unit + " at both ends";
  const k = Math.pow(10, dp + 1);
  const a2 = lowUnder ? under : (Math.floor(lo * k + 1e-9) / k).toFixed(dp + 1);
  const b2 = (Math.ceil(hi * k - 1e-9) / k).toFixed(dp + 1);
  return a2 === b2 ? b + " " + unit + " at both ends" : a2 + " to " + b2 + " " + unit;
}

// What is wrong with a model wave range the data sent, or null when it is a
// range (both ends numbers, neither below zero, low not above high) or when
// an end is simply missing (that is "not estimated", not an error).
export function amplitudeProblem(low, high) {
  if (!isNumber(low) || !isNumber(high)) return null;
  if (low < 0 || high < 0) return "a height below zero";
  if (low > high) return "the low end is above the high end";
  return null;
}

// A model wave range in metres and feet that never prints 0.00 for a real
// low end, and never a single value: "less than 0.01 to 0.73 m (less than 0.1
// to 2.4 ft)", "0.010 to 0.015 m (less than 0.1 ft at both ends)". Without
// both ends, or with ends that cannot be right (below zero, low above high),
// "not estimated": an invalid range is never sorted or clipped into one.
export function amplitudeText(low, high) {
  if (!isNumber(low) || !isNumber(high) || amplitudeProblem(low, high)) return NOT_ESTIMATED;
  return unitRange(low, high, 2, "m") + " (" + unitRange(low * M_TO_FT, high * M_TO_FT, 1, "ft") + ")";
}

// The card's sentence for a range that cannot be right, in neutral words.
export function amplitudeProblemText(low, high) {
  const why = amplitudeProblem(low, high);
  return why ? "The data service sent a wave height range that cannot be right (" + why + ")." : null;
}

// The relation in words: "above official", "below official", "same as official", with
// the official level's own name, so they never collide with the model's class words
// ("Model: higher, above official ADVISORY"; the list filter says "Model above official").
function relationWords(site) {
  if (levelRank(site.officialLevel) === null) return "stands in: the official level has no rank";
  if (site.showBoth) return "above official " + String(site.officialShort);
  if (site.modelLower) return "below official " + String(site.officialShort) + "; the official level stands";
  if (site.relation === "same") return "same as official " + String(site.officialShort);
  return "compared with official: not reported";
}

// The card for one place: the window first (large), then the official line
// with the model line directly under it, then coastal alerts and the
// hazard-zone note.
//   ctx: { state, coastalItems, clockMode: "local" | "utc" (the list's Local |
//          UTC switch; "local" when absent), originMs (else read from state) }
// The large figure is on the chosen clock; the line under it gives the same
// window on the other clock, so a reader who switched to UTC reads UTC first.
export function placeCardView(site, props, ctx) {
  if (!site) return null;
  const c = ctx || {};
  const state = c.state || null;
  const origin = finite(c.originMs) ? c.originMs : originMsOf(state);
  const win = arrivalWindow(props, null, origin);
  const local = win.has ? win.local : null;
  const utcFirst = c.clockMode === "utc" || !local;
  const center = state && state.official && state.official.center ? String(state.official.center) : null;
  const context = officialContextView(state);
  let window;
  if (!win.has) {
    const problem = windowProblemText(win);
    window = { has: false, mode: utcFirst ? "utc" : "local", fig: null, day: null, figAria: null, second: null, method: null,
      text: NOT_ESTIMATED_ROW + "." + (problem ? " " + problem : " The data has no modelled arrival time for this place."), problem, label: null };
  } else if (utcFirst) {
    window = {
      has: true, mode: "utc",
      fig: win.utc.text,
      day: win.utcDay,
      dayAria: dayLong(win.startMs, 0) + ", UTC",
      figAria: win.utc.aria + ", " + dayLong(win.startMs, 0),
      second: local ? "Local: " + local.text + ", " + dayLong(win.startMs, win.offsetMin, true) + "." : "Local time not reported.",
      method: "Method: " + site.methodText + ".",
      label: UNOFFICIAL_LABEL
    };
  } else {
    window = {
      has: true, mode: "local",
      fig: local.text,
      day: dayLong(win.startMs, win.offsetMin, true),
      dayAria: win.dayLong,
      figAria: local.aria + ", " + win.dayLong,
      second: win.utc.text + ", " + win.utcDay + ".",
      method: "Method: " + site.methodText + ".",
      label: UNOFFICIAL_LABEL
    };
  }
  const otherQuake = context.eventMatch === false ? "This official message is for another earthquake." : null;
  const official = {
    key: site.officialKey,
    short: site.officialShort,
    long: site.officialLong,
    words: site.officialLong + ", official" + (center ? " (" + center + ")" : ""),
    head: "Official" + (center ? " (" + center + ")" : ""),
    sub: site.officialLong + "." + (otherQuake ? " " + otherQuake : ""),
    otherQuake
  };
  let model = null;
  if (site.modelBand !== null && site.modelBand !== undefined) {
    const lo = props && props.amplitude_low_m;
    const hi = props && props.amplitude_high_m;
    const range = amplitudeText(lo, hi);
    const problem = amplitudeProblemText(lo, hi);
    const relation = relationWords(site);
    const higher = !!(site.showBoth || site.displayIsModel);
    model = {
      key: site.modelKey,
      // One wording and one colour rule everywhere (art-21): the dashed badge
      // "Model: middle" (the band by class, never an official level's name;
      // lib/levels.js MODEL_CLASS_WORDS), in the model's ink (tsunami.css
      // --tsu-model-ink) when the model is higher than official or stands in for
      // it, in ink when it is the same or lower.
      badge: modelLabel(site.modelBand) || MODEL_LABEL_LEAD + site.modelBandText,
      tone: higher ? "model" : "ink",
      band: site.modelBandText.charAt(0).toUpperCase() + site.modelBandText.slice(1),
      words: relation + ".",
      relation,
      higher,
      range: "Wave height range " + range + (range === NOT_ESTIMATED ? "." + (problem ? " " + problem : "")
        : ", " + fmtAmplitudeMethods(props && props.amplitude_methods) + "."),
      label: UNOFFICIAL_LABEL
    };
  }
  const coastal = (c.coastalItems || []).map((a) => ({
    kind: String(a.kind || "alert"),
    product: a.product || null,
    text: String(a.event || "Coastal alert (type not reported)") + " (" + String(a.issuer || "issuer not reported") + ") for this area, " +
      String(a.until || "end time not reported") + "."
  }));
  // A short area type ("Reservation", "Trust land") tells a reservation from
  // its trust land of the same name; a long one is left to More.
  const type = shortAreaType(site.areaType);
  const where = [type && type.length <= 16 ? type : null,
    site.state ? regionLabel(site.state) : null, site.adminArea].filter(Boolean).join(", ");
  return {
    id: site.id,
    title: site.name,
    where: where || "Area not reported",
    win,
    window,
    official,
    model,
    modelMissing: model ? null : "Model band: not estimated.",
    coastal,
    inconsistency: site.inconsistency || null
  };
}

// The status words a card shows under its window, with where "now" comes from.
export function cardStatus(win, check) {
  if (!win || !win.has) return { key: "none", text: "", sub: "" };
  if (!check || !check.ok) return { key: "withheld", text: "Time from now hidden.", sub: check ? check.reason : "" };
  const s = windowStatus(win, check.nowMs);
  return { key: s.key, text: s.text.charAt(0).toUpperCase() + s.text.slice(1), sub: check.source };
}

// The hazard-zone note under the levels. The toggle is offered only when
// official hazard-zone polygons are loaded.
export function hazardNote(site, hazardCount) {
  const s = site || {};
  const low = s.lowLying === true ? "Flagged low-lying. " : s.lowLying === false ? "Not flagged low-lying. " : "Low-lying: not evaluated. ";
  if (hazardCount > 0) {
    return { canToggle: true, text: low + "Official hazard zones are published planning zones, " + HAZARD_ZONE_CAVEAT + "." };
  }
  return { canToggle: false, text: low + "Official hazard zone: " + NOT_LOADED + "." };
}

// The window's ends in UTC as the card prints them everywhere (arrivalWindow's
// rule: start down, end up): "earliest 04:15 UTC, latest 04:36 UTC", or null
// without a range.
export function windowEndsText(win) {
  if (!win || !win.has || !win.ranged) return null;
  return "earliest " + clock24(win.fromMs, 0) + " UTC, latest " + clock24(win.toMs, 0) + " UTC";
}

// Everything the old sheet's "More" showed (lib/tracking.js trackingView and
// the site facts) except the arrival itself: the card's head states the
// window once, on the reader's clock, with its status words, the other
// clock, the method and the label, so More never restates it as a single
// central time, a second clock or a second format (art-08, desk-8). Where
// the arrival was measured stays as a fact. Amplitude ranges use
// amplitudeText (never "0.00", never one value; "not estimated" with the
// reason when the data's range cannot be right).
//   { tiles: [{ key, label, levelKey, model, value, sub[], stationId, unofficial }], facts: [[term, value]], whatToDo, link }
export function moreView(site, props, ctx) {
  if (!site) return null;
  const c = ctx || {};
  const p = props || {};
  const t = trackingView(site, { state: c.state || null, stations: c.stations || [], hazard: c.hazard || null, nowMs: null });
  const amp = amplitudeText(p.amplitude_low_m, p.amplitude_high_m);
  const ampProblem = amplitudeProblemText(p.amplitude_low_m, p.amplitude_high_m);
  const swap = (s, from, to) => (from && to && from !== to ? s.split(from).join(to) : s);
  const fix = (s) => (typeof s === "string" && site.hasAmplitude && site.amplitudeText ? swap(s, site.amplitudeText, amp) : s);
  const tiles = [t.official, t.modelBeside].concat(t.tiles).filter((x) => x && x.key !== "arrival").map((x) => {
    const sub = (x.sub || []).map(fix);
    if (x.key === "model" && ampProblem) sub.push(ampProblem);
    return {
      key: x.key, label: x.label, levelKey: x.levelKey || null, model: x.key === "model_beside",
      value: fix(x.value), sub, unofficial: !!x.unofficial,
      stationId: x.key === "gauge" && x.stationId !== null && x.stationId !== undefined ? String(x.stationId) : null
    };
  });
  const facts = [];
  if (site.showBoth || site.displayIsModel) facts.push(["Official and model", "Model estimate is above, or stands in for, the official level. Both are shown. " + UNOFFICIAL_LABEL]);
  if (site.modelLower) facts.push(["Model band", "Below official. The official level stands."]);
  facts.push(
    ["Name in the site layer", site.nameFull],
    ["Area type", site.areaType],
    ["Area", site.adminArea === null ? "not reported" : site.adminArea + (site.adminAreaType ? " (" + site.adminAreaType + ")" : "")],
    ["Official level", site.officialLong + ". Basis: " + site.officialBasis + "."],
    ["NWS forecast zone", site.zoneNote],
    ["Arrival measured at", site.etaScope === null ? "not reported" : site.etaScope],
    ["Arrival method", site.methodText],
    ["Model band", site.modelBand === null ? "not estimated" : site.modelBandText + " (set by the high end of the range)"],
    ["Model amplitude", site.hasAmplitude ? amp + ", " + site.amplitudeMethodText : "not estimated" + (ampProblem ? ". " + ampProblem : "")],
    ["Official and model", site.relationText],
    ["Water", site.waterClass + "; nearest tidal-water cell " + site.wetCellText + " from the site boundary"],
    ["Notes", site.notes.length ? site.notes.join(" | ") : "none"],
    ["Label", UNOFFICIAL_LABEL]
  );
  return { tiles, facts, whatToDo: t.whatToDo, link: t.link };
}
