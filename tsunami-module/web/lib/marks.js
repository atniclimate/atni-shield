// Map marks (decision C, "fewest marks"): what each place and gauge mark
// says, the MapLibre layer specs that draw them, an audit of those specs, the
// map key, what a pointer or finger picks, and the words of the hover
// read-out. Pure functions: no DOM, no MapLibre object, no clock.
//
// The grammar in one line: a place whose official level is below watch is a
// small neutral grain; level colour appears only for an official watch,
// advisory or warning; a model band higher than a ranked official level is a
// dusty rose ring outside a dark gap, never a filled dot; a model stand-in for an
// unranked official level is hollow in the model's colour of its band's class
// (lib/levels.js MODEL_CLASS_COLOURS; no official colour on a model-only mark, and
// no model ring: there is no official level for it to be above); an official coastal alert
// is a sea-green ring; place marks carry no time state (the red front and the
// hour lines carry time).
//
// Rule 1: marks follow display_level as the API sends it (siteView already
// refuses a display level below the official one). Rule 2: every modelled
// time in a read-out carries its range, its method and UNOFFICIAL_LABEL.
// Rule 3: a missing time or level reads "not reported", never a stand-in.

import { MODEL_CLASS_COLOURS, UNOFFICIAL_LABEL, compareLevels, levelClassOf, levelKey, levelLong, levelRank, modelLabel } from "./levels.js";
import { NWS_COASTAL, coastalRowText } from "./coastal.js";
import { fmtUtcClock } from "./time.js";
import { WINDOW_LEAD, arrivalWindow, clockCheck, modelWords, windowOn, windowStatus } from "./arrivals.js";

// Zoom bands (MapLibre zoom): level rings from `rings`, gauges from
// `gauges`; a touch pick below `basin` moves the map toward `tapTarget`.
export const MARK_ZOOM = { rings: 4.5, gauges: 5, basin: 4.5, tapTarget: 6 };

// The map's colour constants (MapLibre cannot read CSS custom properties).
// Values are the frozen A-calm tokens. Land is one flat grey with no texture
// and the sea is the shaded depth, so the red front never seems to cross land.
// With the depth ramp of the tile sets (G1) shallow water may be lighter than
// land: the coast is told by texture and tone together, not by land being the
// lightest surface. `ocean` is the map's background: it shows only where no
// depth tile is drawn (before the first tiles arrive, or with no depth list).
export const MAP_COLOURS = {
  ocean: "#09141E",
  land: "#2A3138",
  base: "#010B13",
  ink: "#E8ECF0",
  grain: "#C6CBD4",
  inkFaint: "#8A94A6",
  white: "#FFFFFF",
  // The wave-front line's head (W5 palette D2; the line's colours by strength are
  // lib/frontstrength.js FRONT_COLOURS): kept here so auditLayers keeps every mark
  // layer off it.
  wave: MODEL_CLASS_COLOURS[2],
  amber: "#FFB454",
  coastal: "#2DD4BF",
  hazard: "#E8ECF0",
  level: {
    warning: "#EF4444",
    advisory: "#F97316",
    watch: "#EAB308",
    information: "#9DB4FF",
    no_threat: "#22C55E",
    under_evaluation: "#A855F7",
    not_reported: "#2A3138",
    unknown: "#2A3138"
  }
};

const ACTION = ["watch", "advisory", "warning"];
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// ---- the shaded sea-floor depth (raster tile sets, G1_CONTRACT section 3) ------------

// The depth under the marks. The tile colour is the final colour on screen (the
// tiles are opaque and the sets do not overlap in zoom), so opacity is 1. It stays
// on at every zoom; the marks carry their own dark casings. A new tile fades in
// over MapLibre's default 300 ms, or appears at once when the reader asks for
// reduced motion.
export function depthPaint(reducedMotion) {
  return { "raster-opacity": 1, "raster-fade-duration": reducedMotion ? 0 : 300 };
}

// [west, south, east, north] in degrees as a raster source takes it, or null.
function depthBounds(b) {
  if (!Array.isArray(b) || b.length !== 4 || !b.every(finite)) return null;
  const [w, s, e, n] = b;
  if (!(w >= -180 && w < e && e <= 180 && s >= -90 && s < n && n <= 90)) return null;
  return [w, s, e, n];
}

// One raster source and one raster layer per entry of the basemap's "depth" list,
// in list order (the first is drawn lowest): [{ id, source, layer }], ids
// "depth-0", "depth-1", ... An entry is { tiles, tileSize, minzoom, maxzoom,
// bounds? } with "tiles" an address template relative to the data folder;
// `resolve(tiles)` gives the absolute template, or null when the page must not ask
// for it (another host), and then the entry is left out. An entry with no tiles,
// a zoom range that is not one, or a "bounds" that is not a box is left out too:
// without its bounds a set asks for tiles it does not have. No list or an empty
// one gives [] (nothing drawn), as an empty "bathymetry" did.
//   opts: { reducedMotion }
export function depthLayerSpecs(basemap, resolve, opts = {}) {
  const list = basemap && typeof basemap === "object" && Array.isArray(basemap.depth) ? basemap.depth : [];
  const credit = basemap && typeof basemap.attribution === "string" && basemap.attribution.trim() ? basemap.attribution.trim() : null;
  const out = [];
  if (typeof resolve !== "function") return out;
  for (const d of list) {
    if (!d || typeof d !== "object" || typeof d.tiles !== "string" || !d.tiles.trim()) continue;
    const source = { type: "raster" };
    if (finite(d.tileSize) && d.tileSize > 0) source.tileSize = d.tileSize;
    if (finite(d.minzoom)) source.minzoom = d.minzoom;
    if (finite(d.maxzoom)) source.maxzoom = d.maxzoom;
    if (source.minzoom !== undefined && source.maxzoom !== undefined && source.minzoom > source.maxzoom) continue;
    if (d.bounds !== undefined && d.bounds !== null) {
      const b = depthBounds(d.bounds);
      if (!b) continue;
      source.bounds = b;
    }
    let url = null;
    try {
      url = resolve(d.tiles.trim());
    } catch (err) {
      url = null;
    }
    if (typeof url !== "string" || !url) continue;
    source.tiles = [url];
    if (credit) source.attribution = credit;
    const id = "depth-" + out.length;
    out.push({ id, source, layer: { id, type: "raster", source: id, paint: depthPaint(!!opts.reducedMotion) } });
  }
  return out;
}

// ---- what each mark says ---------------------------------------------------------

// Is the model band higher than the official level? Only a RANKED official
// level can be compared with (no threat, information, watch, advisory,
// warning). The relation the API sends is used as sent ("model_higher"); the
// two levels are compared here only when no relation came with the place (as
// lib/sites.js siteView does). An unranked official level (under evaluation,
// not reported) is never "lower than the model": siteView still shows both
// (showBoth), but there is nothing to compare, so no amber ring and no
// "higher than official" words.
export function modelHigher(view) {
  const v = view || {};
  if (v.modelBand === null || v.modelBand === undefined || v.modelBand === "") return false;
  if (levelRank(v.officialLevel) === null) return false;
  const rel = v.relation === null || v.relation === undefined || v.relation === "" ? null : v.relation;
  if (rel !== null) return rel === "model_higher";
  const c = compareLevels(v.modelBand, v.officialLevel);
  return c !== null && c > 0;
}

// Feature properties for one place. `view` is a lib/sites.js siteView;
// `coastalEntry` is its lib/coastal.js coastalSiteIndex entry or null.
//   kind    "grain" (display level below watch, or none) | "level" (watch,
//           advisory, warning, or under evaluation)
//   lvl     the display level key, as sent (levelKey(display_level))
//   hollow  1 when the level is not an official one in force: a model band
//           standing in for an unranked official level, under evaluation,
//           not reported or unrecognised
//   standin 1 when the mark is a model band standing in (displayIsModel)
//   model   1 when the model band is higher than a ranked official level
//           (modelHigher): the dusty rose ring (mk-model) with its dark gap
//   coastal the kind of the most serious official coastal alert, or ""
//   rank    draw order inside a layer (higher on top)
export function markProps(view, coastalEntry) {
  const v = view || {};
  const lvl = levelKey(v.displayLevel);
  const stand = v.displayIsModel === true;
  let kind = "grain";
  let hollow = 0;
  if (ACTION.includes(lvl)) { kind = "level"; hollow = stand ? 1 : 0; }
  else if (lvl === "under_evaluation") { kind = "level"; hollow = 1; }
  else if (lvl === "information" || lvl === "no_threat") { hollow = stand ? 1 : 0; }
  else hollow = 1;
  const r = levelRank(lvl);
  return {
    site_id: v.id === undefined || v.id === null ? "" : String(v.id),
    kind,
    lvl,
    hollow,
    // 1 for a model stand-in (the model's band shown where no official level is
    // ranked): drawn in the model's own colour, never an official one (mk-standin).
    standin: stand ? 1 : 0,
    model: modelHigher(v) ? 1 : 0,
    coastal: coastalEntry ? String(coastalEntry.kind || "alert") : "",
    // The NWS hazard map colour of the place's most serious coastal alert.
    cz: coastalEntry && NWS_COASTAL[coastalEntry.product] ? NWS_COASTAL[coastalEntry.product].colour : "",
    rank: r === null ? (lvl === "under_evaluation" ? 2.5 : -1) : r
  };
}

// The "sites" source data. Each feature carries site_id for promoteId; a
// place with no position is left off the map (it stays in the list).
export function markFeatures(views, coastalIndex) {
  const idx = coastalIndex && typeof coastalIndex.get === "function" ? coastalIndex : null;
  return {
    type: "FeatureCollection",
    features: (views || []).filter((v) => v && finite(v.lon) && finite(v.lat)).map((v) => ({
      type: "Feature",
      properties: markProps(v, idx ? idx.get(v.id) || null : null),
      geometry: { type: "Point", coordinates: [v.lon, v.lat] }
    }))
  };
}

// The "gauges" source data from lib/status.js stationViews (station_id for
// promoteId). A station with no position is not drawn.
export function gaugeFeatures(stations) {
  return {
    type: "FeatureCollection",
    features: (stations || []).filter((s) => s && finite(s.lon) && finite(s.lat)).map((s) => ({
      type: "Feature",
      properties: { station_id: String(s.id), status: s.statusKey || "not_reported" },
      geometry: { type: "Point", coordinates: [s.lon, s.lat] }
    }))
  };
}

// Counts for the key, from markFeatures features (or bare properties).
// standInBy counts the model stand-ins by the band drawn (its colour on the map).
export function markCounts(features) {
  const c = { places: 0, grain: 0, watch: 0, advisory: 0, warning: 0, standIn: 0, standInBy: {}, evaluating: 0, unreported: 0, model: 0, coastalWarning: 0, coastalOther: 0 };
  for (const f of features || []) {
    const p = f && f.properties ? f.properties : f;
    if (!p) continue;
    c.places += 1;
    if (p.kind === "level" && p.hollow === 0 && ACTION.includes(p.lvl)) c[p.lvl] += 1;
    else if (p.lvl === "under_evaluation") c.evaluating += 1;
    else if (p.hollow === 1 && (p.lvl === "not_reported" || p.lvl === "unknown")) c.unreported += 1;
    else if (p.hollow === 1) { c.standIn += 1; c.standInBy[p.lvl] = (c.standInBy[p.lvl] || 0) + 1; }
    else c.grain += 1;
    if (p.model === 1) c.model += 1;
    if (p.coastal === "warning") c.coastalWarning += 1;
    else if (p.coastal) c.coastalOther += 1;
  }
  return c;
}

// Regions whose coastal alert issuer could not be checked in this copy
// (state.coastal_alerts.sources with a status other than "ok").
const ISSUER_REGIONS = { nws: ["AK", "WA", "OR", "CA"], eccc: ["BC"] };
export function uncheckedRegions(state) {
  const c = state && state.coastal_alerts ? state.coastal_alerts : null;
  if (!c || !Array.isArray(c.sources)) return [];
  const out = [];
  for (const s of c.sources) {
    if (!s || s.status === "ok") continue;
    for (const r of ISSUER_REGIONS[s.id] || []) if (!out.includes(r)) out.push(r);
  }
  return out;
}

// A model stand-in's form on the map, in words: hollow in the model's colour of
// the band's class for an action band (mk-standin: rose at the top class, dusty
// rose in the middle), a small hollow ring in the class-0 grey-rose below it (mk-grain).
const STAND_IN_ORDER = ["warning", "advisory", "watch", "information", "no_threat"];
const COLOUR_WORD = { warning: "rose", advisory: "dusty rose", watch: "dusty rose" };
function standInForm(lvl) {
  return ACTION.includes(lvl) ? "hollow " + COLOUR_WORD[lvl] + " ring" : "small hollow grey-rose ring";
}

// The map key as rows: what each mark means in words and how many are on
// the map now. Official action levels are always listed ("none now") so the
// vocabulary is there before it is needed; rare marks appear only when used.
//   counts: markCounts(); opts: { gauges: number, unchecked: ["BC"] }
// Row: { key, group, swatch, text, count (number | null), countText }
export function keyRows(counts, { gauges = null, unchecked = [], coastal = null } = {}) {
  const c = Object.assign(markCounts([]), counts || {});
  const row = (key, group, text, count) => ({
    key, group, swatch: key, text,
    count: count === undefined ? null : count,
    countText: count === undefined || count === null ? null : count ? String(count) : "none now"
  });
  const WAVE = "Modelled wave (unofficial)";
  const PLACES = "Tribal places";
  const COAST = "Other official coastal alerts (not tsunami levels)";
  const INSTR = "Instruments";
  const rows = [
    row("front", WAVE, "Wave-front line: where a wave would be at the time shown, if a tsunami was generated"),
    row("hour", WAVE, "Grey lines: one hour of travel time apart"),
    row("epicentre", WAVE, "Cross: the epicentre"),
    row("grain", PLACES, "Small grey dot: official level below watch", c.grain),
    row("watch", PLACES, "Yellow dot: official Tsunami Watch", c.watch),
    row("advisory", PLACES, "Orange dot, one ring when zoomed in: official Tsunami Advisory", c.advisory),
    row("warning", PLACES, "Red dot, two rings when zoomed in: official Tsunami Warning", c.warning),
    row("model", PLACES, "Dusty rose ring around the official mark: the model estimate is above the official level. Unofficial", c.model)
  ];
  // A stand-in is drawn hollow in its band's colour, so the key has one row per
  // band in use, each with that colour's swatch (swatchCircles("stand-in-<lvl>")).
  const by = c.standInBy || {};
  for (const lvl of STAND_IN_ORDER) {
    if (!by[lvl]) continue;
    // The band by class, never an official level's name (lib/levels.js modelLabel).
    rows.push(row("stand-in-" + lvl, PLACES, cap(standInForm(lvl)) + ": no official level for this place; the unofficial model estimate (" +
      (modelLabel(lvl) || "Model: " + lvl) + ") is shown in its place", by[lvl]));
  }
  if (c.evaluating) rows.push(row("evaluating", PLACES, "Purple ring: official level under evaluation", c.evaluating));
  if (c.unreported) rows.push(row("unreported", PLACES, "Hollow grey dot: official level not reported", c.unreported));
  // One row per NWS product on the map, in its NWS hazard map colour.
  if (Array.isArray(coastal)) {
    for (const k of coastal) {
      rows.push(Object.assign(row("cz:" + k.product, COAST, k.text), { cz: k.product, countText: k.countText || null }));
    }
  } else {
    if (c.coastalWarning) rows.push(row("coastal-warning", COAST, "Ring, two when zoomed in: inside a coastal warning area (NWS or Environment Canada)", c.coastalWarning));
    if (c.coastalOther) rows.push(row("coastal", COAST, "One ring: inside a coastal advisory, watch or statement area", c.coastalOther));
  }
  if (Array.isArray(unchecked) && unchecked.length) {
    rows.push(row("coastal-unchecked", COAST, "Coastal alerts not checked for " + unchecked.join(", ") + ": an alert may be in force there"));
  }
  rows.push(row("gauge", INSTR, "Ring with a dot: tide gauge (observed), shown when zoomed in to a coast", finite(gauges) ? gauges : undefined));
  rows.push(row("selected", INSTR, "White ring: the place you opened"));
  return rows;
}

// ---- radii -------------------------------------------------------------------------

// Grain radius by zoom (CSS px). A coarse pointer (touch) adds COARSE_ADD and
// a casing at every zoom, so the grain is at least 2.5 px and holds on glare.
const GRAIN_R = [[2, 2.0], [4, 2.4], [5, 2.8], [7, 3.6], [9, 4.6], [12, 6.0]];
export const COARSE_ADD = 0.8;
const STOPS = [2, 4, 4.49, 4.5, 5, 7, 9, 12];
const DISC = { watch: 2.5, advisory: 2.5, warning: 3 };
const RING1 = 3;
const RING2 = 6.5;

export function grainRadius(zoom, coarse) {
  const add = coarse ? COARSE_ADD : 0;
  if (zoom <= GRAIN_R[0][0]) return GRAIN_R[0][1] + add;
  for (let i = 1; i < GRAIN_R.length; i++) {
    const [z1, r1] = GRAIN_R[i];
    const [z0, r0] = GRAIN_R[i - 1];
    if (zoom <= z1) return r0 + (r1 - r0) * (zoom - z0) / (z1 - z0) + add;
  }
  return GRAIN_R[GRAIN_R.length - 1][1] + add;
}

const round2 = (n) => Math.round(n * 100) / 100;

// ["interpolate", ["linear"], ["zoom"], z, f(z, ringsDrawn), ...]
function byZoom(f) {
  const out = ["interpolate", ["linear"], ["zoom"]];
  for (const z of STOPS) out.push(z, f(z, z >= MARK_ZOOM.rings));
  return out;
}

const KIND_LEVEL = ["==", ["get", "kind"], "level"];
const HOLLOW = ["==", ["get", "hollow"], 1];
const MODEL = ["==", ["get", "model"], 1];
const HAS_COASTAL = ["!=", ["get", "coastal"], ""];
const COASTAL_WARNING = ["==", ["get", "coastal"], "warning"];
const HOVER = ["boolean", ["feature-state", "hover"], false];

// Outer edge of a place mark beyond its centre, at grain radius r. A model stand-in's
// edge is mk-standin-case's: ring radius 2.2, its stroke (3 px at a warning band, else 2)
// and 1.5 px beyond.
const STANDIN = ["==", ["get", "standin"], 1];
function outer(r, rings) {
  return ["case", KIND_LEVEL,
    ["case", HOLLOW,
      ["case", STANDIN, ["match", ["get", "lvl"], "warning", round2(r + 6.7), round2(r + 5.7)], round2(r + 3.2)],
      ["match", ["get", "lvl"],
        "warning", round2(r + DISC.warning + (rings ? RING2 + 0.75 : 0.5)),
        "advisory", round2(r + DISC.advisory + (rings ? RING1 + 0.75 : 0.5)),
        round2(r + DISC.watch + 0.5)]],
    round2(r + 0.5)];
}
// Room taken by the model ring and the coastal rings outside the mark.
// The model ring is tight and thin: at the phone opening view the 57 rings
// were 46 percent of all mark ink (scratch/build/M/inkparts.mjs), and the
// unofficial model must stay the quieter voice.
// The model-above-official ring's radius is this far outside the official mark (CSS
// px). MapLibre draws a circle's stroke outward from its radius, so the ring lies
// wholly outside it and the dark gap (mk-model-gap) between the official mark and the
// ring is MODEL_GAP wide. The stroke is 2.5 px from the coast band and thins to 1 px at
// basin zoom, where neighbouring rings overlap.
const MODEL_GAP = 3.0;
const MODEL_RING_W = 2.5;
const MODEL_RING_STROKE = ["interpolate", ["linear"], ["zoom"], 2, 1, MARK_ZOOM.rings, MODEL_RING_W];
// The model ring's outer ink edge beyond the official mark: the gap and the whole stroke
// at its widest. The same room is kept at basin zoom, so the official coastal rings
// outside it keep their size.
const MODEL_EDGE = MODEL_GAP + MODEL_RING_W;
// At basin zoom the coastal ring is single, thin and close: 49 places in the
// Salish Sea made a bright sea-green mass with double rings (harness crop
// crop-salish). The second ring of a warning comes with the level rings.
// With a model ring, the coastal ring sits 1 px (basin) or 2 px (coast band)
// outside that edge.
const coastalGap = (rings) => ["case", MODEL, rings ? MODEL_EDGE + 2 : MODEL_EDGE + 1, rings ? 2.8 : 2.0];
const COASTAL_STEP = 3;
const ringsOut = (rings) => ["case", HAS_COASTAL, ["+", coastalGap(rings), ["case", COASTAL_WARNING, rings ? COASTAL_STEP : 0, 0]], ["case", MODEL, MODEL_EDGE, 0]];

// How far a place's ink reaches from its centre (CSS px) at a zoom: the same
// arithmetic as outer() and ringsOut() above, plus half the widest stroke of
// the outermost coastal ring (0.75 px; the model ring's edge, MODEL_EDGE,
// already counts its whole stroke), or the selected ring and its 5 px casing
// (outer + ringsOut + 7, plus 2.5). props: markProps' kind, lvl, hollow,
// standin, model and coastal. Used by the earthquake's name plate to keep clear of a
// place's rings, not only its disc.
export function markReach(zoom, coarse, props, selected = false) {
  const p = props || {};
  const r = grainRadius(zoom, coarse);
  const rings = zoom >= MARK_ZOOM.rings;
  let o = r + 0.5;
  if (p.kind === "level") {
    if (p.hollow === 1 && p.standin === 1) o = r + (p.lvl === "warning" ? 6.7 : 5.7);
    else if (p.hollow === 1) o = r + 3.2;
    else if (p.lvl === "warning") o = r + DISC.warning + (rings ? RING2 + 0.75 : 0.5);
    else if (p.lvl === "advisory") o = r + DISC.advisory + (rings ? RING1 + 0.75 : 0.5);
    else o = r + DISC.watch + 0.5;
  }
  const model = p.model === 1;
  let out = 0;
  let half = 0;
  if (p.coastal) {
    out = (model ? (rings ? MODEL_EDGE + 2 : MODEL_EDGE + 1) : (rings ? 2.8 : 2.0)) + (p.coastal === "warning" && rings ? COASTAL_STEP : 0);
    half = 0.75;
  } else if (model) {
    // The model ring's outer edge already includes its whole stroke.
    out = MODEL_EDGE;
  }
  if (selected) return round2(o + out + 7 + 2.5);
  return round2(o + out + half);
}

function levelColour(C) {
  return ["match", ["get", "lvl"], "warning", C.level.warning, "advisory", C.level.advisory, "watch", C.level.watch,
    "under_evaluation", C.level.under_evaluation, C.inkFaint];
}

// A model stand-in's colour by its band's class (lib/levels.js LEVEL_CLASS and
// MODEL_CLASS_COLOURS): warning 2, advisory and watch 1, below 0.
function standInColour() {
  const K = MODEL_CLASS_COLOURS;
  return ["match", ["get", "lvl"], "warning", K[2], ["advisory", "watch"], K[1], K[0]];
}

// The colour a stand-in of band `lvl` is drawn in (the Key's swatch), or null.
export function standInColourOf(lvl) {
  const c = levelClassOf(lvl);
  return c === null ? null : MODEL_CLASS_COLOURS[c];
}

// ---- the layer specs ----------------------------------------------------------------

// Layers that sit UNDER the red front (insert each before "iso-front-case")
// and layers that sit over everything else, in order. Every layer is a circle
// layer on the "sites" or "gauges" source; `metadata["tsu:role"]` names its
// job for auditLayers.
//   opts: { C = MAP_COLOURS, coarse = false (touch), selectedId = "", part }
//   part: "under" | "over" | undefined (both, under first)
export const UNDER_FRONT = "iso-front-case";
export const HOVER_LAYERS = ["mk-hover-lift", "mk-hover-ring"];
export const GAUGE_HOVER_LAYERS = ["mk-gauge-hover"];
export const SELECTED_LAYERS = ["mk-sel-case", "mk-sel"];
// Layers a pointer or finger can land on (for queryRenderedFeatures).
export const PICK_LAYERS = { place: ["mk-grain", "mk-level", "mk-level-hollow", "mk-standin"], gauge: ["mk-gauge"] };

// The model marks drawn faint (lib/winddown.js fadeView): the hour lines, the domain edge,
// the model ring and its dark gap and the wave-front line's casing take this factor, the
// same as the page's --tsu-pending-opacity. The wave-front line itself does not: it takes
// the faint colour set (lib/frontstrength.js FRONT_COLOURS.faint), opaque. The dusty rose
// model-above-official ring keeps its zoom stops; only its outputs are scaled.
export const FADE = 0.45;
const RING_FULL = ["interpolate", ["linear"], ["zoom"], 2, 0.55, 4.5, 1];
export const MODEL_RING_OPACITY = {
  full: RING_FULL,
  faint: RING_FULL.map((v, i) => (i >= 3 && i % 2 === 0 ? v * FADE : v))
};
// The dark gap disc under that ring (mk-model-gap) fades with it.
const GAP_FULL = 0.85;
export const MODEL_GAP_OPACITY = { full: GAP_FULL, faint: GAP_FULL * FADE };

export function selectedFilter(id) {
  return ["==", ["get", "site_id"], id === null || id === undefined ? "" : String(id)];
}

export function markLayers(opts = {}) {
  const C = opts.C || MAP_COLOURS;
  const coarse = !!opts.coarse;
  const R = (z) => grainRadius(z, coarse);
  const role = (r) => ({ "tsu:role": r });
  const clear = "rgba(0,0,0,0)";
  const coastalR = (extra) => byZoom((z, rings) => ["+", outer(R(z), rings), coastalGap(rings), extra]);
  // Each ring wears its alert's NWS colour (markProps cz); sea green only if none is known.
  const czInk = ["case", ["!=", ["get", "cz"], ""], ["get", "cz"], C.coastal];
  const under = [
    // Official coastal alerts: a ring per place in its NWS colour, a second
    // for a warning. Under the front, so the wave stays the figure.
    { id: "mk-coastal-2", type: "circle", source: "sites", minzoom: MARK_ZOOM.rings, metadata: role("coastal"), filter: COASTAL_WARNING,
      paint: { "circle-radius": coastalR(COASTAL_STEP), "circle-color": clear, "circle-stroke-color": czInk, "circle-stroke-width": 1.25 } },
    { id: "mk-coastal-1", type: "circle", source: "sites", metadata: role("coastal"), filter: HAS_COASTAL,
      paint: { "circle-radius": coastalR(0), "circle-color": clear, "circle-stroke-color": czInk,
        "circle-stroke-width": ["step", ["zoom"], 1, MARK_ZOOM.rings, ["case", COASTAL_WARNING, 1.5, 1.25]] } }
  ];
  const gaugeR = ["interpolate", ["linear"], ["zoom"], 5, 3.5, 9, 4.5, 12, 5.5];
  const gaugeInk = ["match", ["get", "status"], "ok", C.ink, C.inkFaint];
  const grainFill = ["case", HOLLOW, C.base, C.grain];
  // A model stand-in below Watch (standin 1): a hollow ring in the model's class-0
  // colour (lib/levels.js MODEL_CLASS_COLOURS[0]), never the official grain grey.
  const grainStroke = ["case", HOLLOW, ["case", ["==", ["get", "standin"], 1], MODEL_CLASS_COLOURS[0],
    ["match", ["get", "lvl"], ["not_reported", "unknown"], C.inkFaint, C.grain]], C.base];
  const grainStrokeW = coarse ? ["case", HOLLOW, 1.25, 0.75] : ["step", ["zoom"], ["case", HOLLOW, 1, 0], MARK_ZOOM.gauges, ["case", HOLLOW, 1, 0.75]];
  const over = [
    // The model's own marks come first, grounds under rings: under every gauge, grain and
    // official level mark, so a model ring or disc never dims an instrument or an official
    // level. (A stand-in below Watch is a small ring drawn with the grains, mk-grain.)
    // Model above official: a dark disc out to the model ring, so a dark gap parts the
    // official disc (drawn over it, unchanged) from the ring.
    { id: "mk-model-gap", type: "circle", source: "sites", metadata: role("model"), filter: MODEL,
      paint: { "circle-radius": byZoom((z, rings) => ["+", outer(R(z), rings), MODEL_GAP]), "circle-color": C.base, "circle-opacity": MODEL_GAP_OPACITY.full } },
    // A stand-in's dark edge: a disc 1.5 px beyond its ring's outer ink (ring radius + 2.2,
    // stroke 3 px at a warning band, else 2), so the ring holds on the bright shelf.
    { id: "mk-standin-case", type: "circle", source: "sites", metadata: role("standin"), filter: ["all", KIND_LEVEL, HOLLOW, STANDIN],
      paint: { "circle-radius": byZoom((z) => ["+", round2(R(z) + 2.2), ["match", ["get", "lvl"], "warning", 3, 2], 1.5]), "circle-color": C.base, "circle-opacity": 0.85 } },
    // Model above official: a ring in the model's class-1 colour (lib/levels.js
    // MODEL_CLASS_COLOURS[1], dusty rose) outside the dark gap; never a filled dot, never
    // amber (which sat between the official Watch and Advisory colours and merged with an
    // Advisory disc into one larger orange mark).
    { id: "mk-model", type: "circle", source: "sites", metadata: role("model"), filter: MODEL,
      paint: { "circle-radius": byZoom((z, rings) => ["+", outer(R(z), rings), MODEL_GAP]), "circle-color": clear,
        "circle-stroke-color": MODEL_CLASS_COLOURS[1],
        "circle-stroke-width": MODEL_RING_STROKE,
        // Softer at basin zoom, where 57 rings would otherwise outweigh the wave and an
        // official warning; full strength from the coast band.
        "circle-stroke-opacity": MODEL_RING_OPACITY.full } },
    // A model stand-in at an action band (no official level is ranked for the place):
    // the same hollow form as mk-level-hollow, in the model's own colour of the band's class
    // (lib/levels.js MODEL_CLASS_COLOURS, palette D2, as the wave-front line and the list's
    // mark), never an official level's colour (rule 1: the model never looks official).
    { id: "mk-standin", type: "circle", source: "sites", metadata: role("standin"), filter: ["all", KIND_LEVEL, HOLLOW, STANDIN],
      layout: { "circle-sort-key": ["get", "rank"] },
      paint: { "circle-radius": byZoom((z) => round2(R(z) + 2.2)), "circle-color": C.base,
        // The class-2 head colour is told apart from the official Warning red only while it
        // is wide (checks/w5-official-colour-check.md): a warning-size band's ring is 3 px,
        // on the mark's dark centre.
        "circle-stroke-color": standInColour(), "circle-stroke-width": ["match", ["get", "lvl"], "warning", 3, 2] } },
    // Tide gauges: an ink ring with a dot, from the coast band only (at basin
    // zoom most sit within 30 km of a place and cannot be told apart).
    { id: "mk-gauge", type: "circle", source: "gauges", minzoom: MARK_ZOOM.gauges, metadata: role("gauge"),
      paint: { "circle-radius": gaugeR, "circle-color": C.base, "circle-stroke-color": gaugeInk, "circle-stroke-width": 1.5 } },
    { id: "mk-gauge-dot", type: "circle", source: "gauges", minzoom: MARK_ZOOM.gauges, metadata: role("gauge"),
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 1.2, 12, 1.6], "circle-color": gaugeInk } },
    { id: "mk-gauge-hover", type: "circle", source: "gauges", minzoom: MARK_ZOOM.gauges, metadata: role("hover"),
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 8, 12, 10], "circle-color": clear,
        "circle-stroke-color": C.white, "circle-stroke-width": 1.5, "circle-stroke-opacity": ["case", HOVER, 1, 0] } },
    // The grain: every place below an official action level.
    { id: "mk-grain", type: "circle", source: "sites", metadata: role("grain"), filter: ["==", ["get", "kind"], "grain"],
      layout: { "circle-sort-key": ["get", "model"] },
      paint: { "circle-radius": byZoom((z) => round2(R(z))), "circle-color": grainFill, "circle-stroke-color": grainStroke, "circle-stroke-width": grainStrokeW } },
    // Official action levels: rings by level from the coast band, so a
    // warning place is never read as a piece of the red wavefront.
    { id: "mk-level-ring2", type: "circle", source: "sites", minzoom: MARK_ZOOM.rings, metadata: role("level"),
      filter: ["all", KIND_LEVEL, ["==", ["get", "hollow"], 0], ["==", ["get", "lvl"], "warning"]],
      paint: { "circle-radius": byZoom((z) => round2(R(z) + DISC.warning + RING2)), "circle-color": clear,
        "circle-stroke-color": levelColour(C), "circle-stroke-width": 1.5 } },
    { id: "mk-level-ring1", type: "circle", source: "sites", minzoom: MARK_ZOOM.rings, metadata: role("level"),
      filter: ["all", KIND_LEVEL, ["==", ["get", "hollow"], 0], ["match", ["get", "lvl"], ["advisory", "warning"], true, false]],
      paint: { "circle-radius": byZoom((z) => ["+", round2(R(z) + RING1), ["match", ["get", "lvl"], "warning", DISC.warning, DISC.advisory]]),
        "circle-color": clear, "circle-stroke-color": levelColour(C), "circle-stroke-width": 1.5 } },
    { id: "mk-level", type: "circle", source: "sites", metadata: role("level"), filter: ["all", KIND_LEVEL, ["==", ["get", "hollow"], 0]],
      layout: { "circle-sort-key": ["get", "rank"] },
      paint: { "circle-radius": byZoom((z) => ["+", round2(R(z)), ["match", ["get", "lvl"], "warning", DISC.warning, DISC.advisory]]),
        // The dark casing carries the disc on the bright shelf: warning red is 1.9:1
        // to the brightest shelf by luminance, 5.3:1 to its casing (measure.mjs).
        "circle-color": levelColour(C), "circle-stroke-color": C.base, "circle-stroke-width": 1.5 } },
    // An unresolved official level (under evaluation): hollow, in its official colour.
    { id: "mk-level-hollow", type: "circle", source: "sites", metadata: role("level"), filter: ["all", KIND_LEVEL, HOLLOW, ["==", ["get", "standin"], 0]],
      layout: { "circle-sort-key": ["get", "rank"] },
      paint: { "circle-radius": byZoom((z) => round2(R(z) + 2.2)), "circle-color": C.base,
        "circle-stroke-color": levelColour(C), "circle-stroke-width": 2 } },
    // Hover (a mouse, a focused list row, the keyboard cross): feature-state,
    // paint only. A grain turns white and grows; every mark gets a thin white
    // ring outside it, so a coloured official mark keeps its colour.
    { id: "mk-hover-lift", type: "circle", source: "sites", metadata: role("hover"),
      paint: { "circle-radius": byZoom((z) => round2(R(z) + 1.6)), "circle-color": C.white,
        "circle-opacity": ["case", ["all", HOVER, ["==", ["get", "kind"], "grain"]], 1, 0],
        "circle-stroke-color": C.base, "circle-stroke-width": 1.5,
        "circle-stroke-opacity": ["case", ["all", HOVER, ["==", ["get", "kind"], "grain"]], 1, 0] } },
    { id: "mk-hover-ring", type: "circle", source: "sites", metadata: role("hover"),
      paint: { "circle-radius": byZoom((z, rings) => ["+", outer(R(z), rings), ringsOut(rings), 3.5]), "circle-color": clear, "circle-opacity": 0,
        "circle-stroke-color": C.white, "circle-stroke-width": 1.5, "circle-stroke-opacity": ["case", HOVER, 1, 0] } },
    // Selected: a white ring over a dark casing, outside whatever the mark is.
    { id: "mk-sel-case", type: "circle", source: "sites", metadata: role("selected"), filter: selectedFilter(opts.selectedId),
      paint: { "circle-radius": byZoom((z, rings) => ["+", outer(R(z), rings), ringsOut(rings), 7]), "circle-color": clear,
        "circle-stroke-color": C.base, "circle-stroke-width": 5, "circle-stroke-opacity": 0.85 } },
    { id: "mk-sel", type: "circle", source: "sites", metadata: role("selected"), filter: selectedFilter(opts.selectedId),
      paint: { "circle-radius": byZoom((z, rings) => ["+", outer(R(z), rings), ringsOut(rings), 7]), "circle-color": clear,
        "circle-stroke-color": C.white, "circle-stroke-width": 2.5 } }
  ];
  if (opts.part === "under") return under;
  if (opts.part === "over") return over;
  return under.concat(over);
}

// ---- the audit ------------------------------------------------------------------------

const COLOUR_RE = /^(#[0-9a-f]{3,8}|rgba?\()/i;

// A colour string as "#RRGGBB" in capitals, so "#2dd4bf", "#2DD4BF" and
// "rgba(45,212,191,1)" are one colour to the audit. A fully transparent
// colour paints nothing (null), and so does anything that is not a colour.
function hexOf(s) {
  const t = String(s).trim();
  let m = /^#([0-9a-f]{3})$/i.exec(t);
  if (m) return ("#" + m[1].split("").map((ch) => ch + ch).join("")).toUpperCase();
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(t);
  if (m) return m[2] && parseInt(m[2], 16) === 0 ? null : ("#" + m[1]).toUpperCase();
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(t);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) === 0) return null;
    return ("#" + [m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, "0")).join("")).toUpperCase();
  }
  return null;
}

function walk(x, visit, path) {
  if (Array.isArray(x)) { visit(x, path); x.forEach((y, i) => walk(y, visit, path.concat(i))); }
  else if (x && typeof x === "object") Object.keys(x).forEach((k) => walk(x[k], visit, path.concat(k)));
  else visit(x, path);
}

// ["zoom"] may only be the input of a top-level interpolate or step.
function zoomMisplaced(value) {
  let bad = false;
  const check = (expr, top) => {
    if (!Array.isArray(expr)) return;
    if (expr.length === 1 && expr[0] === "zoom") { bad = true; return; }
    const head = expr[0];
    if (top && (head === "interpolate" || head === "interpolate-hcl" || head === "interpolate-lab")) {
      expr.forEach((e, i) => { if (!(i === 2 && Array.isArray(e) && e[0] === "zoom")) check(e, false); });
      return;
    }
    if (top && head === "step") {
      expr.forEach((e, i) => { if (!(i === 1 && Array.isArray(e) && e[0] === "zoom")) check(e, false); });
      return;
    }
    expr.forEach((e) => check(e, false));
  };
  check(value, true);
  return bad;
}

// Problems in a list of layer specs (empty when clean). Each problem is
// { id, rule, detail }. Rules: "symbol" (any symbol layer), "text" (map
// text or glyphs), "not-circle" (a mark layer of another type),
// "feature-state" (in a filter or a layout property), "zoom" (zoom not the
// input of a top-level interpolate or step), "wave" (the wave red on a mark),
// "level-colour" (a level colour outside a level layer, or on the wrong
// level), "sea-green" (outside a coastal mark), "amber" (outside the model
// ring), "duplicate" (an id used twice).
export function auditLayers(specs, C = MAP_COLOURS) {
  const problems = [];
  const add = (id, rule, detail) => problems.push({ id, rule, detail });
  const levelOf = new Map();
  for (const k of ["warning", "advisory", "watch", "information", "no_threat", "under_evaluation"]) levelOf.set(hexOf(C.level[k]), k);
  const seen = new Set();
  for (const s of specs || []) {
    const id = s && s.id ? s.id : "(no id)";
    if (!s || typeof s !== "object") { add(id, "spec", "not an object"); continue; }
    if (seen.has(id)) add(id, "duplicate", "id used twice");
    seen.add(id);
    const roleName = s.metadata && s.metadata["tsu:role"] ? String(s.metadata["tsu:role"]) : "";
    if (s.type === "symbol") add(id, "symbol", "symbol layers are not used (no glyph server, hygiene test)");
    else if (roleName && s.type !== "circle") add(id, "not-circle", "mark layers are circle layers, not " + s.type);
    const layout = s.layout || {};
    for (const k of Object.keys(layout)) if (k.indexOf("text-") === 0 || k.indexOf("icon-") === 0) add(id, "text", "layout property " + k);
    if (Object.prototype.hasOwnProperty.call(s, "glyphs")) add(id, "text", "glyphs");
    const fs = (x) => JSON.stringify(x === undefined ? null : x).indexOf("\"feature-state\"") >= 0;
    if (fs(s.filter)) add(id, "feature-state", "feature-state in the filter");
    if (fs(s.layout)) add(id, "feature-state", "feature-state in a layout property");
    for (const [k, v] of Object.entries(Object.assign({}, s.layout || {}, s.paint || {}))) {
      if (zoomMisplaced(v)) add(id, "zoom", k + ": zoom is not the input of a top-level interpolate or step");
    }
    const paint = s.paint || {};
    walk(paint, (x, path) => {
      if (Array.isArray(x)) {
        // A match on the level key must give each level its own colour.
        if (x[0] === "match" && Array.isArray(x[1]) && x[1][0] === "get" && x[1][1] === "lvl") {
          for (let i = 2; i + 1 < x.length; i += 2) {
            const labels = Array.isArray(x[i]) ? x[i] : [x[i]];
            const out = x[i + 1];
            if (typeof out !== "string" || !COLOUR_RE.test(out)) continue;
            const meaning = levelOf.get(hexOf(out));
            if (meaning && labels.some((l) => l !== meaning)) add(id, "level-colour", path.join(".") + ": " + out + " is " + meaning + ", given to " + labels.join("/"));
          }
        }
        return;
      }
      if (typeof x !== "string" || !COLOUR_RE.test(x)) return;
      const c = hexOf(x);
      if (!c) return;
      // The model's head colour is the wave-front line's, and a model stand-in's at the
      // top class (role "standin"); no other mark layer may use it.
      if (c === hexOf(C.wave) && roleName !== "standin") add(id, "wave", path.join(".") + ": the wave-front colour is only for the wave-front line and a model stand-in");
      if (levelOf.has(c) && roleName !== "level") add(id, "level-colour", path.join(".") + ": " + x + " (" + levelOf.get(c) + ") outside a level layer");
      if (c === hexOf(C.coastal) && roleName !== "coastal") add(id, "sea-green", path.join(".") + ": sea green is only for coastal alert marks");
      if (c === hexOf(C.amber) && roleName !== "model") add(id, "amber", path.join(".") + ": amber is only for the unofficial model ring");
    }, [id]);
  }
  return problems;
}

// What to draw for a key swatch so the key matches the map: circles centred
// in a 28 x 18 box, innermost last. Ring and stroke widths in CSS px.
export function swatchCircles(key, C = MAP_COLOURS) {
  const r = grainRadius(4, false);
  const dot = (fill, stroke, w, rad) => ({ r: rad, fill, stroke, strokeWidth: w });
  const ring = (stroke, w, rad) => ({ r: rad, fill: "none", stroke, strokeWidth: w });
  // A stand-in, as mk-standin (an action band, in the model's colour of its class; 3 px
  // at the top class) or mk-grain (below Watch: hollow, in the class-0 colour) draws it.
  if (typeof key === "string" && key.indexOf("stand-in-") === 0) {
    const lvl = key.slice("stand-in-".length);
    if (ACTION.includes(lvl)) return [dot(C.base, standInColourOf(lvl), lvl === "warning" ? 3 : 2, r + 2.2)];
    return levelClassOf(lvl) === null ? [] : [dot(C.base, MODEL_CLASS_COLOURS[0], 1, r)];
  }
  switch (key) {
    case "grain": return [dot(C.grain, C.base, 0.75, r)];
    case "watch": return [dot(C.level.watch, C.base, 1.5, r + DISC.watch)];
    case "advisory": return [ring(C.level.advisory, 1.5, r + DISC.advisory + RING1), dot(C.level.advisory, C.base, 1.5, r + DISC.advisory)];
    case "warning": return [ring(C.level.warning, 1.5, r + DISC.warning + RING2), ring(C.level.warning, 1.5, r + DISC.warning + RING1), dot(C.level.warning, C.base, 1.5, r + DISC.warning)];
    // As the map: the dark gap out to r + 0.5 + MODEL_GAP, the ring wholly outside it
    // (an SVG stroke is centred on its radius, so the ring's radius adds half its width).
    case "model": return [ring(MODEL_CLASS_COLOURS[1], MODEL_RING_W, r + 0.5 + MODEL_GAP + MODEL_RING_W / 2),
      dot(C.base, "none", 0, r + 0.5 + MODEL_GAP), dot(C.grain, C.base, 0.75, r)];
    case "evaluating": return [dot(C.base, C.level.under_evaluation, 2, r + 2.2)];
    case "unreported": return [dot(C.base, C.inkFaint, 1, r)];
    case "coastal-warning": return [ring(C.coastal, 1.25, r + 0.5 + 2.8 + COASTAL_STEP), ring(C.coastal, 1.5, r + 0.5 + 2.8), dot(C.grain, C.base, 0.75, r)];
    case "coastal": return [ring(C.coastal, 1.25, r + 0.5 + 2.8), dot(C.grain, C.base, 0.75, r)];
    case "gauge": return [dot(C.base, C.ink, 1.5, 4), dot(C.ink, "none", 0, 1.4)];
    case "selected": return [ring(C.base, 5, r + 7.5), ring(C.white, 2.5, r + 7.5), dot(C.grain, C.base, 0.75, r)];
    default: return [];
  }
}

// ---- picking --------------------------------------------------------------------------

// How far (CSS px) from the pointer a mark can be picked.
export const PICK_REACH = { mouse: 8, touch: 44, pen: 44, cross: 40 };
const REACH = PICK_REACH;

// The mark a pointer, a finger or the keyboard cross gets.
//   candidates: [{ kind: "place" | "gauge" | "epicentre", id, x, y, lngLat? }]
//     projected by the caller on the world copy nearest the camera
//   point: { x, y }
//   opts: { pointer: "mouse" | "touch" | "pen" | "cross", reach (px),
//           zoom, gaugeMinZoom = MARK_ZOOM.gauges, max (alsoHere length; no cap
//           by default: tapPlan frames every place in reach) }
// Mouse: the nearest mark within 8 px (an exact hit; a tie goes to the place).
// Touch and pen: the nearest place within 44 px; a gauge or the epicentre wins
// only when strictly nearer than that place. Cross: within 40 px, a place wins
// over a gauge less than 6 px nearer. Gauges are not picked below the zoom
// they are drawn at.
// Returns { kind, id, px, lngLat, alsoHere: [{ kind, id, px, lngLat }] } or null;
// alsoHere lists the other marks in reach, nearest first (neighbours).
export function pickMark(candidates, point, opts = {}) {
  if (!point || !finite(point.x) || !finite(point.y)) return null;
  const pointer = opts.pointer || "mouse";
  const reach = finite(opts.reach) ? opts.reach : REACH[pointer] || REACH.mouse;
  const gaugeMin = finite(opts.gaugeMinZoom) ? opts.gaugeMinZoom : MARK_ZOOM.gauges;
  const max = typeof opts.max === "number" && opts.max >= 0 ? opts.max : Infinity;
  const near = [];
  for (const c of candidates || []) {
    if (!c || !finite(c.x) || !finite(c.y)) continue;
    if (c.kind === "gauge" && finite(opts.zoom) && opts.zoom < gaugeMin) continue;
    const px = Math.hypot(c.x - point.x, c.y - point.y);
    if (px > reach) continue;
    near.push({ kind: c.kind, id: c.id, px, lngLat: c.lngLat || null });
  }
  if (!near.length) return null;
  near.sort((a, b) => (a.px - b.px) || ((a.kind === "place" ? 0 : 1) - (b.kind === "place" ? 0 : 1)) || String(a.id).localeCompare(String(b.id)));
  let win = near[0];
  if (pointer === "touch" || pointer === "pen") {
    const place = near.find((m) => m.kind === "place");
    if (place && !(win.kind !== "place" && win.px < place.px)) win = place;
  } else if (pointer === "cross") {
    const place = near.find((m) => m.kind === "place");
    if (place && win.kind !== "place" && place.px - win.px < 6) win = place;
  }
  const alsoHere = near.filter((m) => m !== win).slice(0, max);
  return { kind: win.kind, id: win.id, px: win.px, lngLat: win.lngLat, alsoHere };
}

// What happens after a touch pick. At basin zoom a finger covers several
// places, so the map moves toward zoom 6 in the free area, stopping at the
// closest zoom where the pick and EVERY other place within the finger's reach
// (pickMark's alsoHere: no cap by count) still fit: the place the reader
// meant is always in the next view, and the one taken is ringed, so a wrong
// pick is one touch from correction (critique-C readers, must fix 1). The
// zoom, not a count, is what gives: in a dense cluster the move is shorter.
// Measured in scratch/build/M (m9check.mjs): a thumb 15 px east of Makah at
// the phone opening view (zoom 1.92) lands on Upper Skagit with 97 places in
// reach; framing the nearest 8 (zoom 6) left Makah out of the next view,
// framing all of them (zoom 4.9) keeps it in.
//   pick: pickMark() result; zoom: the map zoom now
//   opts: { basinZoom, targetZoom, neighbours (a cap for tests; none by default) }
// Returns { select: { kind, id } | null, frame: { points, maxZoom, minZoom } | null, alsoIds }
// The caller fits `frame.points` (frameCamera) with the free area and eases
// there; null frame: no move (nudge only if it is covered).
export function tapPlan(pick, zoom, { basinZoom = MARK_ZOOM.basin, targetZoom = MARK_ZOOM.tapTarget, neighbours = Infinity } = {}) {
  if (!pick) return { select: null, frame: null, alsoIds: [] };
  const select = { kind: pick.kind, id: pick.id };
  const others = (pick.alsoHere || []).filter((m) => m && m.kind === "place");
  const alsoIds = others.map((m) => m.id);
  if (pick.kind !== "place" || !finite(zoom) || zoom >= basinZoom) return { select, frame: null, alsoIds };
  const pts = [pick.lngLat].concat(others.slice(0, neighbours).map((m) => m.lngLat))
    .filter((p) => Array.isArray(p) && finite(p[0]) && finite(p[1]));
  if (!pts.length) return { select, frame: null, alsoIds };
  return { select, frame: { points: pts, maxZoom: targetZoom, minZoom: zoom }, alsoIds };
}

// The words that name the neighbours after a touch, so a wrong pick is one
// touch from correction. names: place names, nearest first.
// Names are joined with semicolons: some names hold commas and "and" ("Coos,
// Lower Umpqua, and Siuslaw"). Pass names already told apart (a qualifier for
// a shared name, as the list shows it).
export function alsoNearText(names) {
  const list = (names || []).filter(Boolean).slice(0, 4);
  if (!list.length) return null;
  return "Also near where you touched: " + list.join("; ") + ".";
}

// The hint under the map, by the way the reader is using it.
export function mapHint(pointer) {
  if (pointer === "mouse") return "Point at a place to read it. Click to open it.";
  if (pointer === "keyboard") return "Arrow keys move the map under the cross. Enter opens the place at the cross.";
  return "Touch a place for its arrival window. Two fingers move the map.";
}

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

// An official state that is not a ranked level, in words after "Official level: ".
function unrankedWords(level) {
  const k = levelKey(level);
  if (k === "not_reported") return "not reported";
  if (k === "under_evaluation") return "under evaluation";
  if (k === "unknown") return "not recognised (" + String(level) + ")";
  return levelLong(level);
}

// The words beside the epicentre cross: "M 7.4 (mww), origin 03:07 UTC". The
// clock is read from the record's own origin time; a missing or unreadable
// time reads "origin not reported" (rule 3: never a sliced display string,
// never the device clock). ev: lib/status.js eventView. null without an event.
export function epicentreLabel(ev) {
  if (!ev) return null;
  return String(ev.magnitudeText) + ", origin " + fmtUtcClock(ev.originTime);
}

// ---- the hover read-out ----------------------------------------------------------------

// The words of the read-out beside a hovered mark (mouse), and of the
// keyboard cross (announced once in a polite live region).
//   subject: { kind: "place", view, props } (props: the site's feature
//            properties, for the window ends and eta_local)
//          | { kind: "gauge", station } (lib/status.js stationViews entry)
//          | { kind: "epicentre", event } (lib/status.js eventView)
//   ctx: { clock (lib/time.js makeClock) or check (arrivals.js clockCheck),
//          dayRefMs (the copy's build time, as the list uses), clockMode: "local" | "utc",
//          coastalEntry, qualifier (arrivals.js nameQualifiers), win (arrivalWindow, optional),
//          pointer: "mouse" | "touch" | "keyboard", alsoHere: [{ kind, name }] }
// The window, its status words and the model words come from lib/arrivals.js,
// so the read-out and the arrival list say the same thing in the same words.
// Returns { title, sub, lines: [{ kind, text, lead, swatch, tone }], label, action, ariaText }
//   label is UNOFFICIAL_LABEL whenever a modelled value is in the lines.
//   tone: "model" (unofficial model words, tsunami.css --tsu-model-ink), "coastal" (sea-green swatch line), null.
export function readoutView(subject, ctx = {}) {
  const s = subject || {};
  const lines = [];
  let title = "";
  let sub = null;
  let label = null;
  let verb = "open";
  if (s.kind === "place" && s.view) {
    const v = s.view;
    title = v.name || "name not reported";
    sub = [ctx.qualifier, v.adminArea, v.state].filter(Boolean).join(", ") || null;
    const mk = markProps(v, ctx.coastalEntry || null);
    const model = modelWords(v);
    if (v.displayIsModel) {
      // The model band stands in for an unranked official level: the official
      // state first, in words, then the band with the swatch of its hollow mark.
      lines.push({ kind: "level", swatch: levelKey(v.officialLevel), text: "Official level: " + unrankedWords(v.officialLevel), lead: null, tone: null });
      if (model) lines.push({ kind: "model", swatch: "stand-in-" + mk.lvl, lead: "Shown in its place", text: model, tone: "model" });
    } else if (levelRank(v.displayLevel) === null) {
      // No ranked level is in force (under evaluation, not reported,
      // unrecognised): said as a state, never as if it were a level.
      lines.push({ kind: "level", swatch: mk.lvl, text: "Official level: " + unrankedWords(v.displayLevel), lead: null, tone: null });
      if (model) lines.push({ kind: "model", swatch: null, lead: "No official level to compare with", text: model, tone: "model" });
    } else {
      // The swatch key is the level itself: drawn in that level's colour, the
      // same colour as the status band (one level, one colour).
      lines.push({ kind: "level", swatch: mk.lvl, text: levelLong(v.displayLevel) + " (official)", lead: null, tone: null });
      // "Above official" only when it is (modelHigher, the dusty rose ring); "above",
      // not "higher", which is the model's own class word ("Model: higher").
      if (model) {
        const higher = mk.model === 1;
        lines.push({ kind: "model", swatch: higher ? "model" : null, lead: higher ? "Above official" : "Not compared with the official level",
          text: model, tone: "model" });
      }
    }
    const win = ctx.win || arrivalWindow(s.props || {}, ctx.dayRefMs, ctx.originMs);
    const on = windowOn(win, ctx.clockMode === "utc" ? "utc" : "local");
    if (win.has) {
      lines.push({ kind: "window", lead: WINDOW_LEAD, text: on.text, swatch: null, tone: null });
      const check = ctx.check || clockCheck(ctx.clock || null);
      const st = windowStatus(win, check.ok ? check.nowMs : null);
      if (st.text) {
        const cut = st.text.indexOf("; ");
        const main = cut < 0 ? st.text : st.text.slice(0, cut);
        const rest = cut < 0 ? "" : st.text.slice(cut);
        lines.push({ kind: "status", text: cap(main) + (check.source ? ", " + check.source : "") + rest, lead: null, swatch: null, tone: null });
      }
      lines.push({ kind: "method", text: "Method: " + (v.methodText || "method not reported"), lead: null, swatch: null, tone: null });
    } else {
      lines.push({ kind: "window", lead: null, text: "Modelled arrival: not estimated", swatch: null, tone: null });
    }
    if (ctx.coastalEntry) {
      lines.push({ kind: "coastal", swatch: "coastal", cz: ctx.coastalEntry.product || null,
        text: coastalRowText(ctx.coastalEntry) + ". Not a tsunami level", lead: null, tone: "coastal" });
    }
    if (win.has || model) label = UNOFFICIAL_LABEL;
  } else if (s.kind === "gauge" && s.station) {
    const st = s.station;
    title = st.name || "station not reported";
    sub = [st.kind, st.state].filter(Boolean).join(", ") || null;
    lines.push({ kind: "observed", text: "Observed water level, not a model value", lead: null, swatch: "gauge", tone: null });
    lines.push({ kind: "time", text: "Newest reading " + (st.recordTime || "not reported"), lead: null, swatch: null, tone: null });
    if (st.statusKey && st.statusKey !== "ok") lines.push({ kind: "status", text: "Status: " + st.statusWord, lead: null, swatch: null, tone: null });
    verb = "show its readings";
  } else if (s.kind === "epicentre" && s.event) {
    const ev = s.event;
    title = "Epicentre, " + ev.magnitudeText;
    sub = ev.place || null;
    lines.push({ kind: "time", text: "Origin " + ev.originText, lead: null, swatch: null, tone: null });
    lines.push({ kind: "depth", text: "Depth " + ev.depthText, lead: null, swatch: null, tone: null });
    verb = "show the earthquake record";
  } else {
    return null;
  }
  const how = ctx.pointer === "keyboard" ? "Press Enter to " : ctx.pointer === "touch" ? "Tap to " : "Click to ";
  let action = how + verb + ".";
  const also = (ctx.alsoHere || []).filter((a) => a && a.name);
  if (also.length) {
    const a = also[0];
    const what = a.kind === "gauge" ? a.name + " tide gauge" : a.kind === "epicentre" ? "the epicentre" : a.name;
    // A gauge or the epicentre under the open place answers a second click
    // (mapview.js clickPlan); another place needs a closer view.
    const again = a.kind === "place" || ctx.pointer === "keyboard" ? " Zoom in to tell them apart." : " " + (ctx.pointer === "touch" ? "Tap" : "Click") + " again for it.";
    action += " Also here: " + what + "." + again;
  }
  const ariaText = [title + (sub ? ", " + sub : "")]
    .concat(lines.map((l) => (l.lead ? l.lead + ": " : "") + l.text))
    .concat(label ? [label] : [])
    .concat([action])
    .join(". ").replace(/\.\./g, ".");
  return { title, sub, lines, label, action, ariaText };
}
