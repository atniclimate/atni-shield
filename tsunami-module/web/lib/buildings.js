// Building outlines near Tribal locations (CONTRACT section 7f).
//
// A context layer: outlines from public map data, drawn at street-level zoom,
// with a mark where an outline lies in an official published hazard zone.
// Nothing here computes flooding. A height is shown only where the source
// reports one (rule 3), and "outside the zones shown" is never worded as a
// place to be: it is not the same as outside the hazard.
//
// This file has no DOM code and makes no request of its own. It turns the
// /buildings payload into a MapLibre source, layer definitions and the plain
// text a popup, the key, the credit and the Data sources block need. The tile
// archive is read by the vendored pmtiles module, from the page's own folder
// only. The outlines are ink, as the hazard zones are: colour belongs to data.

import { fmtNumber, fmtText, isNumber } from "./format.js";
import { MAP_COLOURS } from "./marks.js";
import { relativeToBase } from "./data.js";

export const BUILDINGS_SOURCE = "buildings";
export const BUILDINGS_FLAT_LAYERS = ["buildings-fill", "buildings-line", "buildings-edge"];
export const BUILDINGS_TILT_LAYERS = ["buildings-3d"];
export const BUILDINGS_LAYERS = BUILDINGS_FLAT_LAYERS.concat(BUILDINGS_TILT_LAYERS);
// Layers a tap is tested against, top first (the page adds "buildings-3d" while tilted).
export const BUILDINGS_HIT_LAYERS = ["buildings-fill"];
// How far the map may zoom in once the layer is loaded (the base map stops at 13).
export const BUILDINGS_MAP_MAX_ZOOM = 17;
export const BUILDINGS_TILT_PITCH = 55;
export const PMTILES_SCHEME = "pmtiles";

// The 3D view (owner Q4 (b)): only heights the source carries are raised. A
// height is never advice about where to go; these words say so wherever the
// raised view or a source height is offered. Most heights in this layer are a
// machine-learning estimate, so the words say "measured or estimated".
export const TILT_TOGGLE_TEXT = "Show heights from the source in 3D";
export const HEIGHT_ADVICE = "It does not show whether a building can withstand a tsunami or be used to get above the water. " +
  "Follow official evacuation instructions (tsunami.gov).";
export const TILT_KEY_TEXT = "Raised: height from the source, measured or estimated (the popup says which). Flat: height not reported. " +
  HEIGHT_ADVICE;

// How each source dataset made its heights (Overture's sources[].dataset names),
// said with the number. A dataset not listed here falls back to "as reported by".
const HEIGHT_METHODS = new Map([
  ["Microsoft ML Buildings", "estimated by a machine-learning model (Microsoft ML Buildings)"],
  ["USGS Lidar", "derived from lidar (USGS 3D Elevation Program)"],
  ["OpenStreetMap", "tagged by a mapper (OpenStreetMap)"],
  ["City of Vancouver", "as published by the City of Vancouver"]
]);

// The word test (CONTRACT section 1). A building's name and class come from
// public map data; a crowd-mapped name or class that would say or imply a place
// to be is not an official designation, so it is withheld, never shown. Whole
// words only ("Safeway" and "Public Safety" pass); "Canoe Shelter" is still held back.
const NOT_SAID = /\b(safe|shelters?|refuges?|high ground|evacuation sites?)\b/i;
export function passesWordTest(text) {
  return !NOT_SAID.test(String(text));
}
export const WITHHELD_CLASS_TEXT = "Kind of building: recorded by the source, not shown here";
export const WITHHELD_NOTE = "A name or kind of building from the map data is not shown here: it is not an official designation. " +
  "Follow official evacuation instructions (tsunami.gov).";

// The Data sources line when the layer is not usable: one plain sentence per case.
export const NOT_LOADED_TEXT = "Building outlines are not loaded in this copy.";
export const NOT_INCLUDED_TEXT = "Building outlines are not included in this copy of the data.";
export const NOT_READABLE_TEXT = "Building outlines in this copy could not be read.";
export const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";
const OSM_DATASET = "OpenStreetMap";
const NOT_SAFETY_DEFAULT = "Outside the zones shown is not the same as outside the hazard: only some official scenarios are loaded, " +
  "the studies do not cover every shoreline, and this tool computes no flooding of its own.";
const LAYER_DEFAULT = "Building outlines from public map data. Not a survey.";
const ZONE_DEFAULT = "Official published hazard zone for a scenario. Not the expected inundation for this event.";

// True when the payload describes a built layer with a tile archive.
export function buildingsReady(index) {
  return !!(index && index.status === "ok" && index.tiles && typeof index.tiles.url === "string" &&
    index.tiles.format === "pmtiles" && isNumber(index.tiles.minzoom) && isNumber(index.tiles.maxzoom));
}

// The zoom from which outlines are drawn (tiles exist at one zoom level and are overzoomed).
export function buildingsMinZoom(index) {
  return buildingsReady(index) ? index.tiles.minzoom : null;
}

// MapLibre source for the archive at `archiveUrl` (an absolute URL in the page's own folder).
export function buildingsSourceSpec(index, archiveUrl) {
  if (!buildingsReady(index)) return null;
  const spec = {
    type: "vector",
    tiles: [PMTILES_SCHEME + "://" + archiveUrl + "/{z}/{x}/{y}"],
    minzoom: index.tiles.minzoom,
    maxzoom: index.tiles.maxzoom
  };
  const b = index.tiles.bounds;
  if (Array.isArray(b) && b.length === 4 && b.every(isNumber)) spec.bounds = b.slice();
  return spec;
}

// Layer definitions, all hidden until the reader turns the layer on. Ink only:
// the mark is said by opacity and dash, and in words in the key and the popup.
// No "tsu:role" metadata: lib/marks.js auditLayers keeps roles for circle marks.
//   buildings-fill  every outline, filled more strongly in a zone than at its edge
//   buildings-line  the outline of a building with no edge mark
//   buildings-edge  the dashed outline of a building at the edge of a zone
//   buildings-3d    only outlines with a reported height, for the tilted view; an
//                   outline without one is never extruded and stays in the flat layers
export function buildingLayerSpecs(index, C = MAP_COLOURS) {
  if (!buildingsReady(index)) return [];
  const ink = (C && C.ink) || MAP_COLOURS.ink;
  const layer = index.tiles.source_layer;
  const base = (id, type) => ({ id, type, source: BUILDINGS_SOURCE, "source-layer": layer, layout: { visibility: "none" } });
  const width = ["interpolate", ["linear"], ["zoom"], 13, 0.4, 17, 1.2];
  return [
    Object.assign(base("buildings-fill", "fill"), {
      paint: { "fill-color": ink, "fill-opacity": ["match", ["get", "z"], "in", 0.38, "edge", 0.22, 0.1], "fill-antialias": true }
    }),
    Object.assign(base("buildings-line", "line"), {
      filter: ["!=", ["get", "z"], "edge"],
      paint: { "line-color": ink, "line-opacity": ["match", ["get", "z"], "in", 0.95, 0.55], "line-width": width }
    }),
    Object.assign(base("buildings-edge", "line"), {
      filter: ["==", ["get", "z"], "edge"],
      paint: { "line-color": ink, "line-opacity": 0.9, "line-width": width, "line-dasharray": [2, 1.5] }
    }),
    Object.assign(base("buildings-3d", "fill-extrusion"), {
      filter: ["has", "h"],
      paint: {
        "fill-extrusion-color": ink,
        "fill-extrusion-height": ["get", "h"],
        "fill-extrusion-base": 0,
        "fill-extrusion-opacity": 0.6
      }
    })
  ];
}

// Which layers to show for a state of the two switches. The flat layers stay on
// while tilted, so an outline without a reported height stays flat on the ground.
export function buildingLayerVisibility(on, tilted) {
  const out = {};
  for (const id of BUILDINGS_FLAT_LAYERS) out[id] = !!on;
  for (const id of BUILDINGS_TILT_LAYERS) out[id] = !!on && !!tilted;
  return out;
}

// Register the archive reader with the map library, once per library object.
// `pmtiles` is the vendored module (its Protocol class); nothing is fetched here.
const protocols = new WeakMap();
export function registerArchiveReader(lib, pmtiles) {
  if (!lib || typeof lib.addProtocol !== "function") throw new Error("the map library cannot read tile archives");
  if (!pmtiles || typeof pmtiles.Protocol !== "function") throw new Error("the tile archive reader did not load");
  if (protocols.has(lib)) return false;
  const protocol = new pmtiles.Protocol();
  lib.addProtocol(PMTILES_SCHEME, protocol.tile);
  protocols.set(lib, protocol);
  return true;
}

// The reader registered with a map library (it takes an archive opened by the
// page with add()), or null before registerArchiveReader.
export function archiveProtocol(lib) {
  return (lib && protocols.get(lib)) || null;
}

// ---- when an archive fails ------------------------------------------------------
//
// Why a layer read from a tile archive is switched off for now:
//   ARCHIVE_BROWSER  this browser cannot read the archives (no DecompressionStream,
//                    or the map library cannot take the reader); it will not change;
//   ARCHIVE_LOAD     the archive, or its tiles again and again, could not be fetched
//                    or read; that can pass, so turning the switch on again tries again.
// One tile's error alone switches nothing off: the map asks for that tile again on
// the next move.
export const ARCHIVE_BROWSER = "browser";
export const ARCHIVE_LOAD = "load";
export const TILE_ERROR_LIMIT = 3;
export const TILE_ERROR_WINDOW_MS = 30000;

// True when this browser can read the archives (their directories and tiles are gzip).
export function canReadArchives(g) {
  return !!g && typeof g.DecompressionStream === "function";
}

// One tile error of an archive source at `now` (ms). `times`: the earlier error times
// still kept. Returns the times to keep and `fail`: null (ignore it) or ARCHIVE_LOAD
// once TILE_ERROR_LIMIT errors fall within TILE_ERROR_WINDOW_MS.
export function tileErrorStep(times, now) {
  const kept = (Array.isArray(times) ? times : []).filter((t) => isNumber(t) && t <= now && now - t < TILE_ERROR_WINDOW_MS);
  kept.push(now);
  return kept.length >= TILE_ERROR_LIMIT ? { times: [], fail: ARCHIVE_LOAD } : { times: kept, fail: null };
}

// ---- credits -------------------------------------------------------------------

function credits(index) {
  const list = index && index.source && Array.isArray(index.source.credits) ? index.source.credits : [];
  return list.filter((c) => c && typeof c === "object" && typeof c.dataset === "string");
}

// The credit entry of one dataset (as Overture names it in sources[].dataset), or null.
export function creditFor(index, dataset) {
  if (dataset === null || dataset === undefined || dataset === "") return null;
  return credits(index).find((c) => c.dataset === String(dataset)) || null;
}

// The credit, as parts for the page to build: plain strings and links
// { text, href }. OpenStreetMap first (ODbL 4.3), then every other source's
// short name, in the payload's order. `readmeUrl` adds the link to the
// database's README (the licence and the full credits); null leaves it out.
export function buildingsCreditParts(index, readmeUrl) {
  if (!buildingsReady(index)) return [];
  const others = credits(index).filter((c) => c.dataset !== OSM_DATASET).map((c) => fmtText(c.short, fmtText(c.text, c.dataset)));
  const parts = [
    "Building outlines (c) ",
    { text: "OpenStreetMap", href: OSM_COPYRIGHT_URL },
    " contributors" + (others.length ? ", " + others.join(", ") : "") + ". Database under the Open Database License (ODbL). "
  ];
  if (typeof readmeUrl === "string" && readmeUrl) parts.push({ text: "Licence and full credits", href: readmeUrl });
  return parts;
}

// The same credit as one line of plain text, without the README link.
export function buildingsCredit(index) {
  return buildingsCreditParts(index, null).map((p) => (typeof p === "string" ? p : p.text)).join("").trim();
}

// The short credit on the map, one line on a phone: OpenStreetMap named and linked
// to its copyright page (OSMF attribution guideline), the licence, and a link to the
// database's README, which carries every source's credit and licence (CC BY 4.0
// allows the credit by a link to a page that carries it). The full credit stays in
// Data sources and README.txt. `creditsUrl` null leaves the last link out.
export function buildingsMapCreditParts(index, creditsUrl) {
  if (!buildingsReady(index)) return [];
  const others = credits(index).some((c) => c.dataset !== OSM_DATASET);
  const parts = [
    "Buildings: (c) ",
    { text: "OpenStreetMap contributors", href: OSM_COPYRIGHT_URL },
    (others ? " and others" : "") + ", ODbL."
  ];
  if (typeof creditsUrl === "string" && creditsUrl) parts.push(" ", { text: "Credits", href: creditsUrl });
  return parts;
}

// ---- one building --------------------------------------------------------------

function zoneNotes(index, code) {
  const by = index && index.zones && index.zones.by_state ? index.zones.by_state : {};
  return code && by[code] ? by[code] : null;
}

function scenarioText(notes) {
  if (!notes || !notes.loaded) return null;
  const names = Array.isArray(notes.scenarios) ? notes.scenarios.map((s) => {
    const text = String(s);
    const cut = text.indexOf(":");
    return cut > 0 && text.length > 70 ? text.slice(0, cut) : text;
  }) : [];
  return fmtText(notes.publisher) + (names.length ? ", scenario " + names.join("; ") : "");
}

// The edge tolerance of one state's official layer, in whole metres, or null.
function edgeTolerance(index, code) {
  const notes = zoneNotes(index, code);
  return notes && notes.loaded && isNumber(notes.edge_tolerance_m) ? Math.round(notes.edge_tolerance_m) : null;
}

// A mark that came from an area the publisher did not model for tsunami
// inundation (zk "not_modelled", WA DS-22) is said as that, with the source's own
// words for the area from by_state not_modelled_area; never as a hazard zone.
export const NOT_MODELLED_KIND = "not_modelled";

// The words for one building's relation to the official zones.
export function zoneStatus(props, index) {
  const p = props || {};
  if (p.z === "in" || p.z === "edge") {
    const code = p.zs || p.st;
    const notes = zoneNotes(index, code);
    const layer = scenarioText(notes);
    const tol = edgeTolerance(index, code);
    const near = "(" + (tol !== null ? "outline within about " + tol + " m of it; " : "") + "which side is uncertain)";
    if (p.zk === NOT_MODELLED_KIND) {
      const area = notes && notes.loaded && notes.not_modelled_area ? notes.not_modelled_area : null;
      const words = area && typeof area.citation === "string" && area.citation.trim() ? area.citation.trim().replace(/\.$/, "") : "";
      const head = p.z === "in"
        ? "In an area the publisher did not model for tsunami inundation"
        : "At the edge of an area the publisher did not model for tsunami inundation " + near;
      return { key: p.z, text: head + (layer ? ": " + layer : "") + "." + (words ? " In the source's words: \"" + words + "\"." : "") };
    }
    const head = p.z === "in"
      ? "Inside an official published hazard zone"
      : "At the edge of an official published hazard zone " + near;
    return { key: p.z, text: head + (layer ? ": " + layer : "") + "." };
  }
  const here = zoneNotes(index, p.st);
  if (here && here.loaded) {
    return { key: "outside", text: "Not inside the official zones shown here. Outside the zones shown is not the same as outside the hazard." };
  }
  return {
    key: "not_evaluated",
    text: "Not evaluated: no official hazard-zone layer is loaded for " + fmtText(p.st, "this area") + "."
  };
}

// Height as the source carries it, with how the source made it (measured,
// tagged or estimated) and which dataset; "not reported" otherwise. Nothing is
// estimated here: an outline without a height has no h field.
// `advice` (true while the 3D view is offered) ends a source height with HEIGHT_ADVICE.
export function heightText(props, index, advice) {
  const p = props || {};
  const h = typeof p.h === "string" && p.h !== "" ? Number(p.h) : p.h;
  if (!isNumber(h)) return "not reported";
  const feet = Math.round(h * 3.28084);
  let how = typeof p.hs === "string" ? HEIGHT_METHODS.get(p.hs) : undefined;
  if (!how) {
    const credit = creditFor(index, p.hs);
    how = "as reported by " + (credit && credit.short ? String(credit.short) : fmtText(p.hs, "the source"));
  }
  return fmtNumber(h, 1, "m") + " (about " + feet + " ft) above ground, " + how + ". Not surveyed by this tool." +
    (advice ? " " + HEIGHT_ADVICE : "");
}

// Where the outline came from, with its licence; "not reported" when the tile says nothing.
export function outlineText(props, index) {
  const p = props || {};
  if (p.fs === null || p.fs === undefined || String(p.fs).trim() === "") return "not reported";
  const credit = creditFor(index, p.fs);
  const text = credit ? fmtText(credit.text, String(p.fs)) : String(p.fs);
  return text + " (" + fmtText(credit ? credit.license : null, "licence not reported") + ")";
}

// Everything a popup says about one building, as plain text. The credit is on
// the map's caption while the outlines show, so it is not repeated here.
// `advice`: the 3D view is offered, so a reported height carries HEIGHT_ADVICE.
export function buildingFacts(props, index, advice) {
  const p = props || {};
  const labels = (index && index.labels) || {};
  const zone = zoneStatus(p, index);
  // The source's name and class, each withheld when it fails the word test.
  const name = p.n ? String(p.n) : "";
  const kind = p.c ? String(p.c).replace(/_/g, " ") : "";
  const nameShown = !!name && passesWordTest(name);
  const kindShown = !!kind && passesWordTest(kind);
  const withheld = (!!name && !nameShown) || (!!kind && !kindShown);
  const notes = [];
  if (zone.key === "in" || zone.key === "edge") notes.push(fmtText(labels.zone, ZONE_DEFAULT));
  if (withheld) notes.push(WITHHELD_NOTE);
  notes.push(fmtText(labels.not_safety, NOT_SAFETY_DEFAULT));
  notes.push(fmtText(labels.layer, LAYER_DEFAULT));
  return {
    title: nameShown ? name : "Building",
    sub: !kind ? "Kind of building: not reported" : kindShown ? "Mapped as: " + kind : WITHHELD_CLASS_TEXT,
    facts: [
      { label: "Official hazard zone", value: zone.text },
      { label: "Height", value: heightText(p, index, advice) },
      { label: "Outline from", value: outlineText(p, index) }
    ],
    zone: zone.key,
    notes
  };
}

// ---- the key, the switch, the Data sources block ----------------------------------

// The states and provinces in by_state order, split by whether an official layer is loaded.
function statesByLoaded(index) {
  const by = index && index.zones && index.zones.by_state ? index.zones.by_state : {};
  const loaded = [];
  const notLoaded = [];
  for (const [code, notes] of Object.entries(by)) {
    if (notes && notes.loaded) loaded.push(code);
    else notLoaded.push(code);
  }
  return { loaded, notLoaded };
}

// Key rows, shown while the layer is on. `cls` is the swatch class (web/tsunami.css).
export function buildingsLegend(index) {
  if (!buildingsReady(index)) return [];
  const { loaded, notLoaded } = statesByLoaded(index);
  const tols = loaded.map((code) => [code, edgeTolerance(index, code)]).filter((t) => t[1] !== null)
    .map((t, i) => (i === 0 ? "within about " : "") + t[1] + " m in " + t[0]);
  const zoom = buildingsMinZoom(index);
  return [
    {
      key: "plain", cls: "tsu-sw-bld",
      text: "Building outline with no mark: outside the official zones shown" +
        (notLoaded.length ? ", or not evaluated (no official zone layer is loaded for " + notLoaded.join(", ") + ")" : "") + "." +
        (isNumber(zoom) ? " Drawn from zoom " + zoom + "." : "")
    },
    { key: "in", cls: "tsu-sw-bld-in", text: "Building whose centre is inside an official hazard zone" },
    {
      key: "edge", cls: "tsu-sw-bld-edge",
      text: "Building at the edge of an official hazard zone" + (tols.length ? " (" + tols.join(", ") + ")" : "")
    }
  ];
}

// The key row of the 3D view, shown while it is on; null when the layer is not ready.
export function buildingsTiltLegend(index) {
  if (!buildingsReady(index)) return null;
  return { key: "tilt", cls: "tsu-sw-bld-3d", text: TILT_KEY_TEXT };
}

// The label of the on / off switch, with what the reader has to do to see anything.
// `failed`: false, ARCHIVE_LOAD (the switch stays usable: on again tries again) or
// ARCHIVE_BROWSER (the only case that says "in this browser").
export function buildingsToggleText(index, failed) {
  if (!buildingsReady(index)) return "Buildings - not loaded";
  if (failed === ARCHIVE_BROWSER) return "Buildings - could not be drawn in this browser";
  if (failed) return "Buildings - could not be loaded; turn the switch on to try again";
  return "Buildings near Tribal locations (zoom in to street level)";
}

// Links to the database's own files: README, licence, the whole database.
// `base` is the page's apiBase; the urls in the payload are relative to it.
export function buildingsPackageLinks(index, base) {
  if (!buildingsReady(index) || !index.package || typeof index.package !== "object") return [];
  const pkg = index.package;
  const href = (entry) => (entry && typeof entry.url === "string" && entry.url ? relativeToBase(base, entry.url) : null);
  const copy = pkg.copy || null;
  const size = copy && isNumber(copy.bytes) ? (copy.bytes / 1e6).toFixed(1) + " MB" : "size not reported";
  return [
    { text: "About this database (README)", href: href(pkg.readme) },
    { text: "Licence: " + fmtText(pkg.license ? pkg.license.name : null, "Open Database License 1.0"), href: href(pkg.license) },
    { text: "Whole database, " + (copy && copy.format === "parquet" ? "Parquet" : fmtText(copy ? copy.format : null, "file")) + " (" + size + ")", href: href(copy) }
  ].filter((l) => l.href);
}

// Lines for the sources panel: the credit, how much of it carries a height,
// where it stops, its caveats, then every source with its licence. Counts come
// from the payload.
export function buildingsSummary(index) {
  if (!buildingsReady(index)) {
    // One plain sentence per case; the payload's own error text is not shown here.
    if (!index || typeof index !== "object") return [NOT_LOADED_TEXT];
    return [index.status === "unavailable" ? NOT_INCLUDED_TEXT : NOT_READABLE_TEXT];
  }
  const c = index.counts || {};
  const lines = [];
  lines.push(buildingsCredit(index));
  if (isNumber(c.buildings)) {
    lines.push(c.buildings.toLocaleString("en-US") + " outlines; " +
      (isNumber(c.with_reported_height) ? c.with_reported_height.toLocaleString("en-US") : "not reported") +
      " carry a height from the source and the rest are drawn flat. No height is estimated by this tool.");
  }
  // What a source height is (measured, tagged or estimated by the source's own method).
  if (index.height && typeof index.height.meaning === "string" && index.height.meaning) lines.push(index.height.meaning);
  if (index.extent && index.extent.rule) lines.push(String(index.extent.rule));
  const labels = index.labels || {};
  if (labels.layer) lines.push(String(labels.layer));
  if (labels.not_safety) lines.push(String(labels.not_safety));
  for (const cr of credits(index)) {
    lines.push(fmtText(cr.text, cr.dataset).replace(/\.$/, "") + ". Licence: " + fmtText(cr.license) + ".");
  }
  return lines;
}
