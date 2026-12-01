// Washington's official hazard zones at full resolution (CONTRACT section 7g;
// buildings contract 3.4).
//
// The build tiles the published Washington Geological Survey hazard areas
// (DS-22 TSU_HAZARD_AREAS, Alaska M9.2 scenario) into one archive at zoom 13,
// named by hazard_zones metadata.tiles.WA. From zoom 13 the page draws the
// Washington zones from that archive; below 13, and wherever the archive is not
// offered or cannot be read, from the simplified GeoJSON as before. Other
// states are always drawn from the GeoJSON. Nothing here computes flooding:
// these are the publisher's own polygons, labelled with publisher, scenario
// and date.
//
// This file has no DOM code and makes no request of its own. The archive is
// read by the vendored pmtiles module, from the page's own folder only. The
// zones are ink, as before: colour belongs to data.

import { fmtText, isNumber } from "./format.js";
import { MAP_COLOURS } from "./marks.js";
import { PMTILES_SCHEME } from "./buildings.js";

// The zoom the build writes the archive at; from it the archive is drawn.
export const HAZARD_TILE_ZOOM = 13;
export const HAZARD_TILE_SOURCE = "hazard-wa";
// Drawn from the archive (from zoom 13), and the GeoJSON Washington zones below it.
export const HAZARD_TILE_LAYERS = ["hazard-wa-fill", "hazard-wa-line"];
export const HAZARD_LO_LAYERS = ["hazard-wa-lo-fill", "hazard-wa-lo-line"];
// gj: the GeoJSON layers keep every state but Washington; lo: Washington from the GeoJSON.
export const HAZARD_SPLIT = {
  gj: ["!=", ["get", "state"], "WA"],
  lo: ["==", ["get", "state"], "WA"]
};

// The archive entry of the payload (metadata.tiles.WA), or null.
export function hazardTiles(fc) {
  const tiles = fc && fc.metadata && fc.metadata.tiles;
  const wa = tiles && typeof tiles === "object" ? tiles.WA : null;
  return wa && typeof wa === "object" ? wa : null;
}

// True when the payload names a Washington zone archive the page can draw: a
// url, the pmtiles format, its zooms and layer, and tier T0 (rule 4).
export function hazardTilesReady(fc) {
  const t = hazardTiles(fc);
  return !!(t && typeof t.url === "string" && t.url !== "" && t.format === "pmtiles" &&
    isNumber(t.minzoom) && isNumber(t.maxzoom) && typeof t.source_layer === "string" && t.source_layer !== "" &&
    t.tier === "T0");
}

// MapLibre source for the archive at `archiveUrl` (an absolute URL in the page's own folder).
export function hazardTileSourceSpec(tiles, archiveUrl) {
  if (!tiles || typeof archiveUrl !== "string") return null;
  const spec = {
    type: "vector",
    tiles: [PMTILES_SCHEME + "://" + archiveUrl + "/{z}/{x}/{y}"],
    minzoom: tiles.minzoom,
    maxzoom: tiles.maxzoom
  };
  const b = tiles.bounds;
  if (Array.isArray(b) && b.length === 4 && b.every(isNumber)) spec.bounds = b.slice();
  return spec;
}

// The zoom where the archive takes over from the GeoJSON.
function splitZoom(tiles) {
  return tiles && isNumber(tiles.minzoom) ? tiles.minzoom : HAZARD_TILE_ZOOM;
}

// The paint of the official hazard zones (the page's hazard-fill and hazard-line):
// ink, dashed. Never a level colour.
function fillPaint(C) {
  return { "fill-color": (C && C.hazard) || MAP_COLOURS.hazard, "fill-opacity": 0.12 };
}
function linePaint(C) {
  return { "line-color": (C && C.hazard) || MAP_COLOURS.hazard, "line-width": 1.2, "line-dasharray": [3, 2] };
}

// The two archive layers, hidden until the reader turns the zones on, from zoom 13.
// No "tsu:role" metadata: lib/marks.js auditLayers keeps roles for circle marks.
export function hazardTileLayerSpecs(tiles, C = MAP_COLOURS) {
  if (!tiles || typeof tiles.source_layer !== "string") return [];
  const base = (id, type) => ({ id, type, source: HAZARD_TILE_SOURCE, "source-layer": tiles.source_layer,
    minzoom: splitZoom(tiles), layout: { visibility: "none" } });
  return [
    Object.assign(base("hazard-wa-fill", "fill"), { paint: fillPaint(C) }),
    Object.assign(base("hazard-wa-line", "line"), { paint: linePaint(C) })
  ];
}

// Washington from the GeoJSON source "hazard", below the archive's zoom only.
export function hazardLoLayerSpecs(tiles, C = MAP_COLOURS) {
  const base = (id, type) => ({ id, type, source: "hazard", filter: HAZARD_SPLIT.lo,
    maxzoom: splitZoom(tiles), layout: { visibility: "none" } });
  return [
    Object.assign(base("hazard-wa-lo-fill", "fill"), { paint: fillPaint(C) }),
    Object.assign(base("hazard-wa-lo-line", "line"), { paint: linePaint(C) })
  ];
}

// The facts of a hazard-zone popup, from a feature's properties (GeoJSON or
// archive). A missing value reads "not reported" (rule 3); the retrieval time
// is the record's own, never the current clock.
export function hazardFacts(p) {
  const q = p || {};
  const facts = [
    { label: "Zone", value: fmtText(q.zone) },
    { label: "Scenario", value: fmtText(q.scenario) },
    { label: "Publisher", value: fmtText(q.publisher) },
    { label: "Published", value: fmtText(q.published) + (fmtText(q.edition, "") ? ", DS-22 " + fmtText(q.edition) : "") },
    { label: "Citation", value: fmtText(q.citation) }
  ];
  if (fmtText(q.dataset_citation, "")) facts.push({ label: "Dataset", value: fmtText(q.dataset_citation) });
  facts.push({ label: "Retrieved", value: fmtText(q.retrieved_at) });
  return facts;
}
