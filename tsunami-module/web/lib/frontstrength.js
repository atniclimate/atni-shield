// Strength on the line (slice I5; STRENGTH_ON_LINE.md section 2, one front;
// W5, palette D2, owner's answer of 2026-12-02).
//
// The wave-front line is drawn stronger (rose and wider) where the coast that
// part of the line is heading to is under a higher class, and greyer and
// thinner where lower. A place's class is the higher of (i) the class of its
// official level (NTWC, read through the same ledger readings the band and
// Details use: lib/status.js ledgerView and shownReading) and (ii) the class of
// this page's own model band for that place (sites.json model_band, mapped to a
// class exactly as an official level is, CLASS_OF). Each vertex of the line
// takes the highest class among the places in reach (REACH_KM below), so (ii)
// finds "the coast the piece is heading to" by the same rule as (i). The line
// and its strength stay this page's model estimate, unofficial.
//
// Rules kept here:
// - Rule 1: a place's official level is the higher of its own official level
//   and the level the page shows for its region, and the model band can only
//   raise a class, so no part of the line is ever drawn below the official
//   level ahead. Smoothing only ever raises.
// - Rule 3: when a level was not read (no ledger, history incomplete, a
//   region not reported or under evaluation, places or lines not loaded) no
//   weight is drawn at all: every piece is the fallback width, and the words
//   say "line weight not shown". Nothing is guessed.
// - Rules 1 and 3: the same holds whenever the page's own tsunami box could
//   not confirm the quiet status (lib/statusnotes.js tsunamiBoxView): the
//   official feed was not read, the NWS alert list was not read, or another
//   official source lists a tsunami alert (an NWS zone at Watch or higher, a
//   tsunami-named NWS or ECCC alert). The line never says "no alert" for a
//   coast the box says is not confirmed.
// - Whether a place's window has opened is never read, so a weight never
//   falls because the line has passed a coast. No window, decay stage, fade
//   or clock enters the strength: the fade is only a paint argument
//   (frontColours) that picks the faint colours, never a class or a width.
//
// Design values (not fitted to real isochrones):
// - REACH_KM = 250: the places in reach of a vertex are every listed place
//   within d0 + 250 km of it, d0 the distance to the nearest listed place.
//   The vertex takes the highest class among them.
// - SHORT_RUN: a run of one class shorter than 8 vertices, or shorter than
//   5 percent of its line, takes its higher neighbour's class when that class
//   is higher (a run is never lowered).
// Distances are equirectangular: each place's longitude is taken on the copy
// nearest the vertex (as lib/mapview.js wrapNear picks it), scaled by the
// cosine of the vertex latitude.
//
// Pure: no DOM, no map object, no clock. Computed once per payload.

import { LEDGER_REGIONS, ledgerRank, ledgerView, regionWords, shownReading } from "./status.js";
import { LEVEL_CLASS, MODEL_CLASS_COLOURS, MODEL_CLASS_FAINT, MODEL_CLASS_WORDS, levelRank } from "./levels.js";
import { tsunamiNamedView } from "./ui.js";
import { lon360 } from "./wavefront.js";

export const REACH_KM = 250;
export const SHORT_RUN = { vertices: 8, share: 0.05 };

// CSS px. Index = class (0 lower, 1 middle, 2 higher: CLASS_OF). The casing is
// the line width plus caseAdd (2 px, so every class keeps a casing edge). Not
// shown (the strength was not read): the class-1 width of the set, dashed.
// Class 2 stays the widest: palette D2's head is told apart from the official
// Warning red only while it is wide (checks/w5-official-colour-check.md).
export const FRONT_WIDTHS = { phone: [2, 3, 5.5], desk: [2, 3.5, 6.5], caseAdd: 2 };

// Palette D2 (checks/w5-palettes.md): the line by class, index = class; the
// fallback (strength not read) dashed in the class-1 colour of the set at the class-1 width
// (dashed, so it does not claim a class; not the head colour, which is clear of
// the official Warning red only while wide); the casing under every piece. The faint set
// (marks drawn faint, lib/winddown.js) is opaque; the page scales only the casing. The light
// theme's values for the Key and the banner are in tsunami.css (print), not on the map.
export const FRONT_COLOURS = {
  cls: MODEL_CLASS_COLOURS.slice(),
  faint: MODEL_CLASS_FAINT.slice(),
  // Narrow and dashed, so the class-1 colour: the head colour is told apart from the
  // official Warning red only while it is wide (checks/w5-official-colour-check.md).
  fallback: MODEL_CLASS_COLOURS[1],
  fallbackDash: [2, 1],
  casing: "#09141E",
  casingOpacity: 0.85
};

// The map's own width (CSS px) from which the desktop widths are drawn.
export const DESK_MAP_MIN_PX = 768;

const KM_PER_DEG = 6371.0088 * Math.PI / 180;
const RAD = Math.PI / 180;

// The one class table (lib/levels.js), shared with the model's words in the place list.
const CLASS_OF = LEVEL_CLASS;
const has = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// Class of an official level, or null when the level carries none
// (not reported, under evaluation, unknown).
function levelClass(level) {
  return has(CLASS_OF, level) ? CLASS_OF[level] : null;
}

// The higher of two levels by the ledger's order; at a tie the first stands.
function higherLevel(a, b) {
  return ledgerRank(b) > ledgerRank(a) ? b : a;
}

function emptyCollection() {
  return { type: "FeatureCollection", features: [] };
}

// Not shown: the pieces are the plain isochrones, drawn at the fallback width.
function notShown(reason, isochrones) {
  const plain = isochrones && typeof isochrones === "object" && Array.isArray(isochrones.features)
    ? isochrones : emptyCollection();
  return { shown: false, reason, pieces: plain, regions: {}, levels: {} };
}

// "phone" below 768 CSS px of map width, "desk" from 768. Read from the map's
// own width, never from the rail's display or the text size.
export function frontWidthSet(mapWidthPx) {
  return finite(mapWidthPx) && mapWidthPx >= DESK_MAP_MIN_PX ? "desk" : "phone";
}

// Line and casing widths for the two front layers: a ["match"] on the piece's
// class when shown, the set's class-1 width (and its casing) when not.
export function frontWidths(result, set) {
  const w = FRONT_WIDTHS[set === "desk" ? "desk" : "phone"];
  if (!result || result.shown !== true) {
    return { line: w[1], casing: w[1] + FRONT_WIDTHS.caseAdd };
  }
  const expr = (add) => ["match", ["get", "cls"], 2, w[2] + add, 1, w[1] + add, w[0] + add];
  return { line: expr(0), casing: expr(FRONT_WIDTHS.caseAdd) };
}

// The line's colour and dash: a ["match"] on the piece's class and no dash when
// shown; the class-1 colour dashed 2-1 when not. `faint` (lib/winddown.js fadeView)
// takes the faint set, opaque too: the line's opacity is 1 in every state. The casing's
// colour and opacity are FRONT_COLOURS.casing and casingOpacity at every class (the
// page scales the casing's opacity by the fade).
export function frontColours(result, faint = false) {
  const c = faint === true ? FRONT_COLOURS.faint : FRONT_COLOURS.cls;
  if (!result || result.shown !== true) return { line: c[1], dash: FRONT_COLOURS.fallbackDash.slice() };
  return { line: ["match", ["get", "cls"], 2, c[2], 1, c[1], c[0]], dash: null };
}

// Runs of equal values: [{ start, end, value }], end inclusive.
function runsOf(values) {
  const runs = [];
  let start = 0;
  for (let i = 1; i <= values.length; i++) {
    if (i === values.length || values[i] !== values[start]) {
      runs.push({ start, end: i - 1, value: values[start] });
      start = i;
    }
  }
  return runs;
}

// Vertex classes of one line after smoothing: a run shorter than
// SHORT_RUN.vertices, or than SHORT_RUN.share of the line, takes its higher
// neighbour's class when that is higher than its own. Repeated until nothing
// changes. A run is never lowered, so no vertex falls below the class it was
// given (rule 1). A line of one run is left as it is.
export function smoothClasses(classes) {
  const out = Array.from(classes || []);
  const n = out.length;
  const isShort = (len) => len < SHORT_RUN.vertices || len < SHORT_RUN.share * n;
  for (;;) {
    const runs = runsOf(out);
    if (runs.length <= 1) break;
    let changed = false;
    for (let k = 0; k < runs.length; k++) {
      const r = runs[k];
      if (!isShort(r.end - r.start + 1)) continue;
      const prev = k > 0 ? runs[k - 1].value : -1;
      const next = k < runs.length - 1 ? runs[k + 1].value : -1;
      const up = Math.max(prev, next);
      if (up > r.value) {
        for (let i = r.start; i <= r.end; i++) out[i] = up;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

// The parts of a line geometry, each split where a position is not a finite
// [lon, lat]; parts under two positions are left out (nothing to draw).
function lineParts(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return [];
  const raw = geometry.type === "LineString" ? [geometry.coordinates]
    : geometry.type === "MultiLineString" ? geometry.coordinates : [];
  const parts = [];
  for (const line of raw) {
    if (!Array.isArray(line)) continue;
    let cur = [];
    for (const p of line) {
      if (Array.isArray(p) && finite(p[0]) && finite(p[1])) cur.push(p);
      else {
        if (cur.length >= 2) parts.push(cur);
        cur = [];
      }
    }
    if (cur.length >= 2) parts.push(cur);
  }
  return parts;
}

// Why the official level by coast cannot be confirmed, in the same tests as
// the tsunami box (lib/statusnotes.js tsunamiBoxView), or null when nothing
// stands against it: "feed_not_read" (official.status is not "ok"),
// "other_alert" (an NWS zone at Watch or higher, or a tsunami-named NWS or
// ECCC alert), "zones_not_read" (the ledger says the NWS alert list was not
// read at this build).
function unconfirmedReason(state, L) {
  const off = state && state.official && typeof state.official === "object" ? state.official : null;
  if (!off || off.status !== "ok") return "feed_not_read";
  const zones = off.zones && typeof off.zones === "object" ? Object.values(off.zones) : [];
  const watch = levelRank("watch");
  if (zones.some((z) => { const r = levelRank(z); return r !== null && r >= watch; })) return "other_alert";
  if (tsunamiNamedView(state).show) return "other_alert";
  if (L && L.zonesRead === false) return "zones_not_read";
  return null;
}

// frontInputKey(views, state): a string that changes whenever anything
// frontStrength reads from the views or the state changes (the isochrones are
// compared by identity by the caller). A payload with the same key gives the
// same result, so the page keeps the result it has and sends the map nothing.
export function frontInputKey(views, state) {
  const L = ledgerView(state);
  const parts = [L ? 1 : 0];
  if (L) {
    parts.push(L.history.state, unconfirmedReason(state, L));
    for (const r of LEDGER_REGIONS) parts.push(shownReading(state, r, L).level);
  }
  for (const v of Array.isArray(views) ? views : []) {
    if (v) parts.push([v.lon, v.lat, v.state, v.officialLevel, v.modelBand === undefined ? null : v.modelBand]);
  }
  return JSON.stringify(parts);
}

// frontStrength(isochrones, views, state):
// - isochrones: the model's isochrone FeatureCollection (minutes, major).
// - views: the page's site views (lib/sites.js siteViews): lon, lat, state,
//   officialLevel and modelBand are read; nothing else (no window, no model
//   amplitude).
// - state: the payload's state (official, official_ledger).
// Returns { shown, reason, pieces, regions, levels }:
// - reason: null when shown, else "no_ledger" | "history_incomplete" |
//   "feed_not_read" | "other_alert" | "zones_not_read" | "level_not_read" |
//   "under_evaluation" | "no_sites" ("no_sites": the places or the model
//   lines are not loaded).
// - pieces: LineString features { minutes, major, cls } when shown; the plain
//   isochrone collection when not (drawn at the fallback width).
// - regions: { AK: cls, ... } and levels: { AK: level, ... } for the five
//   regions: the level the page shows for the region, raised to any listed
//   place's own official level in it ({} when not shown); official only.
// - strength: { AK: cls, ... }: the region's official class raised to the
//   highest place class in it (model bands included), for the words.
export function frontStrength(isochrones, views, state) {
  const L = ledgerView(state);
  if (!L) return notShown("no_ledger", isochrones);
  if (L.history.state === "incomplete") return notShown("history_incomplete", isochrones);
  const unconfirmed = unconfirmedReason(state, L);
  if (unconfirmed) return notShown(unconfirmed, isochrones);

  const shownLevels = {};
  for (const r of LEDGER_REGIONS) shownLevels[r] = shownReading(state, r, L).level;
  if (LEDGER_REGIONS.some((r) => levelClass(shownLevels[r]) === null && shownLevels[r] !== "under_evaluation")) {
    return notShown("level_not_read", isochrones);
  }
  if (LEDGER_REGIONS.some((r) => shownLevels[r] === "under_evaluation")) return notShown("under_evaluation", isochrones);

  // Every listed place with a position, at the higher of its own official
  // level and its region's shown level; its class the higher of that level's
  // class and its model band's class (a band with no class raises nothing).
  const levels = Object.assign({}, shownLevels);
  const strength = {};
  for (const r of LEDGER_REGIONS) strength[r] = levelClass(shownLevels[r]);
  const pLon = [];
  const pLat = [];
  const pCls = [];
  for (const v of Array.isArray(views) ? views : []) {
    if (!v || !finite(v.lon) || !finite(v.lat)) continue;
    const region = LEDGER_REGIONS.indexOf(v.state) >= 0 ? v.state : null;
    const level = higherLevel(region ? shownLevels[region] : "not_reported", v.officialLevel);
    const official = levelClass(level);
    if (official === null) return notShown(level === "under_evaluation" ? "under_evaluation" : "level_not_read", isochrones);
    const band = levelClass(v.modelBand);
    const cls = band !== null && band > official ? band : official;
    if (region && ledgerRank(level) > ledgerRank(levels[region])) levels[region] = level;
    if (region && cls > strength[region]) strength[region] = cls;
    pLon.push(lon360(v.lon));
    pLat.push(v.lat);
    pCls.push(cls);
  }
  const features = isochrones && Array.isArray(isochrones.features) ? isochrones.features : [];
  if (!pCls.length || !features.length) return notShown("no_sites", isochrones);

  // The places of each class, sorted by latitude, so the search for the
  // nearest one can stop once the latitude gap alone is larger than the best
  // distance found (the result is the same as a full scan).
  const byClass = [0, 1, 2].map((c) => {
    const idx = [];
    for (let j = 0; j < pCls.length; j++) if (pCls[j] === c) idx.push(j);
    idx.sort((a, b) => pLat[a] - pLat[b]);
    return { lon: Float64Array.from(idx.map((j) => pLon[j])), lat: Float64Array.from(idx.map((j) => pLat[j])) };
  });
  const lo = Math.min(...pCls);
  const hi = Math.max(...pCls);

  // Squared distance, in degrees of latitude, from a vertex to the nearest
  // place of one class (Infinity with none). lv on the 0..360 axis, k the
  // cosine of the vertex latitude.
  const nearest2 = (P, lv, y, k) => {
    const lat = P.lat;
    const lon = P.lon;
    let a = 0;
    let b = lat.length;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (lat[mid] < y) a = mid + 1; else b = mid;
    }
    let m = Infinity;
    // Northward from the vertex's latitude, then southward.
    for (let pass = 0; pass < 2; pass++) {
      const step = pass === 0 ? 1 : -1;
      for (let j = pass === 0 ? a : a - 1; j >= 0 && j < lat.length; j += step) {
        const dy = lat[j] - y;
        if (dy * dy >= m) break;
        let dl = lon[j] - lv;
        if (dl > 180) dl -= 360;
        else if (dl < -180) dl += 360;
        const dx = dl * k;
        const d2 = dx * dx + dy * dy;
        if (d2 < m) m = d2;
      }
    }
    return m;
  };

  // The class of one vertex: the highest class among the places in reach.
  // With one class among all places, every vertex has it.
  const vertexClass = (x, y) => {
    if (lo === hi) return lo;
    const lv = lon360(x);
    const k = Math.cos(y * RAD);
    const d0 = Math.sqrt(nearest2(byClass[0], lv, y, k)) * KM_PER_DEG;
    const d1 = Math.sqrt(nearest2(byClass[1], lv, y, k)) * KM_PER_DEG;
    const d2 = Math.sqrt(nearest2(byClass[2], lv, y, k)) * KM_PER_DEG;
    const reach = Math.min(d0, d1, d2) + REACH_KM;
    if (d2 <= reach) return 2;
    if (d1 <= reach) return 1;
    return 0;
  };

  const out = [];
  for (const f of features) {
    const p = f && f.properties ? f.properties : {};
    const minutes = finite(p.minutes) ? p.minutes : null;
    const major = p.major === true;
    for (const part of lineParts(f && f.geometry)) {
      const vc = smoothClasses(part.map((q) => vertexClass(q[0], q[1])));
      // A segment takes the higher class of its two ends.
      const seg = [];
      for (let i = 0; i < part.length - 1; i++) seg.push(Math.max(vc[i], vc[i + 1]));
      for (const r of runsOf(seg)) {
        out.push({
          type: "Feature",
          properties: { minutes, major, cls: r.value },
          geometry: { type: "LineString", coordinates: part.slice(r.start, r.end + 2) }
        });
      }
    }
  }

  const regions = {};
  for (const r of LEDGER_REGIONS) regions[r] = levelClass(levels[r]);
  return { shown: true, reason: null, pieces: { type: "FeatureCollection", features: out }, regions, levels, strength };
}

// ---- words ---------------------------------------------------------------------------

// The Key's swatch words name the model's estimate, never an official level
// (rule 1): the class mixes the official level with the model's own band.
// The same three words as the model labels in the place list (lib/levels.js MODEL_CLASS_WORDS).
const KEY_SWATCHES = [2, 1, 0].map((cls) => ({ cls, text: MODEL_CLASS_WORDS[cls] }));
const KEY_LINE2 = "Modelled wave front, unofficial: rose and wide where the model estimates more, greyer and thinner where less. " +
  "Grey-rose still means a wave may arrive.";
const KEY_FULL = "Strength on the line: the higher of the official level for the coast that part of the line is heading to (NTWC) " +
  "and this page's model band for that coast, never weaker than the official level. Not a wave height. " +
  "The line and its strength are this page's model estimate, unofficial.";
const KEY_FALLBACK = "Dashed dusty rose: strength not read.";
const NOT_SHOWN_KEY = "Line weight not shown: official levels by coast were not read.";
const NOT_SHOWN_KEY_EVALUATING = "Line weight not shown: an official level is being evaluated.";
const NOT_SHOWN_KEY_UNCONFIRMED = "Line weight not shown: the official level by coast could not be confirmed.";
const NOT_SHOWN_KEY_OTHER = "Line weight not shown: another official source lists a tsunami alert.";
const NOT_SHOWN_KEY_NO_SITES = "Line weight not shown: the place list or the model lines were not loaded.";
// The not-shown sentence for each reason; any other reason takes NOT_SHOWN_KEY.
const NOT_SHOWN_BY_REASON = {
  under_evaluation: NOT_SHOWN_KEY_EVALUATING,
  feed_not_read: NOT_SHOWN_KEY_UNCONFIRMED,
  zones_not_read: NOT_SHOWN_KEY_UNCONFIRMED,
  other_alert: NOT_SHOWN_KEY_OTHER,
  no_sites: NOT_SHOWN_KEY_NO_SITES
};
const NOT_SHOWN_TIME = "line weight not shown";
const SR_LEAD = "Wave-front line for this earthquake: ";
const SR_TAIL = " Strength is the higher of the official level for the coast ahead and this page's model band for it, " +
  "not a wave height. The line and its strength are a model estimate, unofficial.";

// Screen-reader groups by class, strongest first.
const SR_GROUPS = [
  { cls: 2, word: "strongest" },
  { cls: 1, word: "middle" },
  { cls: 0, word: "weakest" }
];

// frontWords(result, ev): the words that go with frontStrength's result.
// - keyLine1: the Key's swatch row, [{ cls, text }] strongest first ([] when
//   not shown); the swatch colour and width are FRONT_COLOURS.cls[cls] and
//   FRONT_WIDTHS[set][cls].
// - keyLine2: the Key's sentence (the not-shown reason when not shown).
// - keyFull: the Key panel's full sentence.
// - keyFallback: the dashed row's words when not shown, else null.
// - sr: the screen-reader sentence (part 4 of .wave-sub, tsu-sr-only).
// - timeNote: timeBarClock's weightNote: "line weight not shown" whenever the
//   strength is not shown, else null.
// `ev` is accepted for the earthquake's name; no payload field carries a
// short name yet (events[].tag), so the line is "this earthquake".
export function frontWords(result, ev) {
  void ev;
  if (!result || result.shown !== true) {
    const line = result && has(NOT_SHOWN_BY_REASON, result.reason) ? NOT_SHOWN_BY_REASON[result.reason] : NOT_SHOWN_KEY;
    return { keyLine1: [], keyLine2: line, keyFull: line, keyFallback: KEY_FALLBACK, sr: line, timeNote: NOT_SHOWN_TIME };
  }
  const strength = result.strength || {};
  const parts = [];
  for (const g of SR_GROUPS) {
    const codes = LEDGER_REGIONS.filter((r) => strength[r] === g.cls);
    if (codes.length) parts.push(g.word + " toward " + regionWords(codes));
  }
  return {
    keyLine1: KEY_SWATCHES.map((s) => ({ cls: s.cls, text: s.text })),
    keyLine2: KEY_LINE2,
    keyFull: KEY_FULL,
    keyFallback: null,
    sr: SR_LEAD + parts.join("; ") + "." + SR_TAIL,
    timeNote: null
  };
}
