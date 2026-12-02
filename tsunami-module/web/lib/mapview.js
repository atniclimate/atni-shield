// Map view rules as pure functions: the camera maths, the free area, the
// opening frame, the view limit, and what a wheel, a click or Escape does.
// No DOM, no MapLibre object, no clock: every size, position and time comes
// in as an argument, so each rule can be tested on its own.
//
// Camera maths match MapLibre GL JS 6.14 (Web Mercator, 512 px tiles), so a
// camera computed here lands where map.jumpTo({ center, zoom }) puts it.
// Longitudes may be given on either axis (-180..180 or 0..360). Boxes are
// [[west, south], [east, north]] on the 0..360 axis, which never wraps for
// this basin (160 E to 115 W), as lib/wavefront.js bounds360 gives them.

import { bounds360, lon360, payloadBox } from "./wavefront.js";

export const TILE = 512;

// The modelled area when the isochrones are not loaded (CONTRACT: grid A).
export const FALLBACK_DOMAIN = [[160, 30], [245, 66]];

// How much zoom the epicentre may cost before it gets an edge cue instead
// of a place in the opening frame (decision G).
export const EPICENTRE_MAX_COST = 0.5;

// A click on open water waits this long, so a double click only zooms.
export const DOUBLE_CLICK_MS = 280;

const PI = Math.PI;
const MAX_LAT = 85.051129;
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// ---- longitudes -------------------------------------------------------------------

export function lon180(lon) {
  let l = lon360(lon);
  if (l > 180) l -= 360;
  return l;
}

// The copy of `lon` nearest `refLon` (whole turns added or taken away), so a
// point either side of 180 is drawn and projected next to its neighbours.
export function wrapNear(lon, refLon) {
  if (!finite(lon) || !finite(refLon)) return lon;
  let l = lon;
  while (l - refLon > 180) l -= 360;
  while (refLon - l > 180) l += 360;
  return l;
}

// ---- Web Mercator in world units 0..1 (x east, y south), as MapLibre ----------------

export function mercX(lon) {
  return (lon + 180) / 360;
}

export function mercY(lat) {
  const s = Math.sin(Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * PI / 180);
  return 0.5 - 0.25 * Math.log((1 + s) / (1 - s)) / PI;
}

export function latOfMercY(y) {
  return (360 / PI) * Math.atan(Math.exp((0.5 - y) * 2 * PI)) - 90;
}

// ---- the free area ---------------------------------------------------------------

const clean = (o) => o && finite(o.x) && finite(o.y) && o.w > 0 && o.h > 0;

// The part of the map no panel covers. `mapSize` is { w, h }; `overlays` are
// the rectangles of chrome over the map in map pixels ({ x, y, w, h }, from
// getBoundingClientRect minus the map's own rect). An overlay that spans more
// than half a side and touches that edge becomes an inset ("band"); any other
// is "partial": the fit may leave it over empty water as long as no place it
// must show lands under it.
// Returns {
//   insets   { top, bottom, left, right }   bands only, at least `gap`
//   partial  [{ x, y, w, h }]               overlays that are not bands
//   safe     insets with every overlay as a band (cues, read-out, nudge)
//   rect     the band-free rectangle { x, y, w, h }
//   safeRect the rectangle no chrome covers at all
// }
export function freeArea(mapSize, overlays, gap = 8) {
  const W = mapSize && finite(mapSize.w) ? mapSize.w : 0;
  const H = mapSize && finite(mapSize.h) ? mapSize.h : 0;
  const insets = { top: 0, bottom: 0, left: 0, right: 0 };
  const partial = [];
  for (const o of overlays || []) {
    if (!clean(o)) continue;
    const x0 = Math.max(0, o.x);
    const y0 = Math.max(0, o.y);
    const x1 = Math.min(W, o.x + o.w);
    const y1 = Math.min(H, o.y + o.h);
    if (x1 <= x0 || y1 <= y0) continue;
    const wide = x1 - x0 > W * 0.5;
    const tall = y1 - y0 > H * 0.5;
    const touchTop = y0 <= gap + 1;
    const touchBottom = y1 >= H - gap - 1;
    const touchLeft = x0 <= gap + 1;
    const touchRight = x1 >= W - gap - 1;
    if (wide && touchTop && !touchBottom) insets.top = Math.max(insets.top, y1 + gap);
    else if (wide && touchBottom && !touchTop) insets.bottom = Math.max(insets.bottom, H - y0 + gap);
    else if (tall && touchRight && !touchLeft) insets.right = Math.max(insets.right, W - x0 + gap);
    else if (tall && touchLeft && !touchRight) insets.left = Math.max(insets.left, x1 + gap);
    else partial.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  for (const k of ["top", "bottom", "left", "right"]) insets[k] = Math.max(insets[k], gap);
  const safe = Object.assign({}, insets);
  for (const r of partial) {
    const [side, need] = insetFor(r, { w: W, h: H });
    safe[side] = Math.max(safe[side], need + gap);
  }
  return { insets, partial, safe, rect: freeRect({ w: W, h: H }, insets), safeRect: freeRect({ w: W, h: H }, safe) };
}

// The side a partial overlay takes when it is treated as a band: a tall one
// the nearer of left and right, a wide one the nearer of top and bottom.
// Returns [side, px from that edge].
export function insetFor(r, mapSize) {
  if (r.h >= r.w) {
    return r.x <= mapSize.w - (r.x + r.w) ? ["left", r.x + r.w] : ["right", mapSize.w - r.x];
  }
  return r.y <= mapSize.h - (r.y + r.h) ? ["top", r.y + r.h] : ["bottom", mapSize.h - r.y];
}

export function freeRect(mapSize, insets) {
  return { x: insets.left, y: insets.top, w: mapSize.w - insets.left - insets.right, h: mapSize.h - insets.top - insets.bottom };
}

const insideRect = (p, r, m = 0) => p.x >= r.x + m && p.x <= r.x + r.w - m && p.y >= r.y + m && p.y <= r.y + r.h - m;

// ---- camera ----------------------------------------------------------------------

// Fit a box into the map less its insets, as map.cameraForBounds with that
// padding. `center` is the centre of the MAP BOX (for jumpTo without
// padding), on -180..180. null when the insets leave no room or no box.
export function fitCamera(box, mapSize, insets, { maxZoom = 8.5, minZoom = 0.6 } = {}) {
  if (!box || !mapSize) return null;
  const ins = insets || { top: 0, bottom: 0, left: 0, right: 0 };
  const availW = mapSize.w - ins.left - ins.right;
  const availH = mapSize.h - ins.top - ins.bottom;
  if (!(availW >= 40) || !(availH >= 40)) return null;
  const x0 = mercX(box[0][0]);
  const x1 = mercX(box[1][0]);
  const y0 = mercY(box[1][1]);
  const y1 = mercY(box[0][1]);
  const dx = Math.max(x1 - x0, 1e-9);
  const dy = Math.max(y1 - y0, 1e-9);
  let zoom = Math.log2(Math.min(availW / dx, availH / dy) / TILE);
  zoom = Math.max(minZoom, Math.min(maxZoom, zoom));
  const world = TILE * Math.pow(2, zoom);
  const fx = ins.left + availW / 2;
  const fy = ins.top + availH / 2;
  const cx = (x0 + x1) / 2 + (mapSize.w / 2 - fx) / world;
  const cy = (y0 + y1) / 2 + (mapSize.h / 2 - fy) / world;
  return { center: [lon180(cx * 360 - 180), latOfMercY(cy)], zoom };
}

// Screen position (map pixels) of [lon, lat] for a camera { center, zoom },
// on the world copy nearest the camera. map.project() does NOT choose the
// copy by itself (08-maplibre-facts section 3): a place at -174 projects a
// world away while the centre is west of 180.
export function project(cam, mapSize, lngLat) {
  const world = TILE * Math.pow(2, cam.zoom);
  const lon = wrapNear(lngLat[0], cam.center[0]);
  return {
    x: mapSize.w / 2 + (mercX(lon) - mercX(cam.center[0])) * world,
    y: mapSize.h / 2 + (mercY(lngLat[1]) - mercY(cam.center[1])) * world
  };
}

// [lon, lat] (-180..180) under a map pixel.
export function unproject(cam, mapSize, px) {
  const world = TILE * Math.pow(2, cam.zoom);
  const mx = mercX(cam.center[0]) + (px.x - mapSize.w / 2) / world;
  const my = mercY(cam.center[1]) + (px.y - mapSize.h / 2) / world;
  return [lon180(mx * 360 - 180), latOfMercY(my)];
}

// The same view for MapLibre with persistent padding = insets:
// map.jumpTo({ center, zoom, padding }) shows exactly `cam`.
export function cameraWithPadding(cam, mapSize, insets) {
  const fx = insets.left + (mapSize.w - insets.left - insets.right) / 2;
  const fy = insets.top + (mapSize.h - insets.top - insets.bottom) / 2;
  return { center: unproject(cam, mapSize, { x: fx, y: fy }), zoom: cam.zoom, padding: Object.assign({}, insets) };
}

// Grow a box to the aspect of the free area (width / height). The slack goes
// toward `towards` first (the epicentre: the water the wave crosses) and stays
// inside `domain` while it can.
export function growToAspect(box, aspect, domain, towards) {
  if (!box || !finite(aspect) || aspect <= 0) return box;
  let x0 = mercX(box[0][0]);
  let x1 = mercX(box[1][0]);
  let y0 = mercY(box[1][1]);
  let y1 = mercY(box[0][1]);
  const dx = Math.max(x1 - x0, 1e-6);
  const dy = Math.max(y1 - y0, 1e-6);
  const dom = domain ? { x0: mercX(domain[0][0]), x1: mercX(domain[1][0]), y0: mercY(domain[1][1]), y1: mercY(domain[0][1]) } : null;
  const tx = towards && finite(towards[0]) ? mercX(lon360(towards[0])) : null;
  const ty = towards && finite(towards[1]) ? mercY(towards[1]) : null;
  const spread = (lo, hi, extra, target, dLo, dHi) => {
    const mid = (lo + hi) / 2;
    const preferLo = target === null ? null : target < mid;
    let addLo = preferLo === null ? extra / 2 : preferLo ? extra * 0.8 : extra * 0.2;
    let addHi = extra - addLo;
    if (dLo !== null) {
      const roomLo = Math.max(0, lo - dLo);
      const roomHi = Math.max(0, dHi - hi);
      if (addLo > roomLo) { addHi += addLo - roomLo; addLo = roomLo; }
      if (addHi > roomHi) { addLo += Math.min(addHi - roomHi, Math.max(0, roomLo - addLo)); addHi = roomHi; }
      const left = extra - addLo - addHi;
      if (left > 1e-12) { addLo += left / 2; addHi += left / 2; }
    }
    return [lo - addLo, hi + addHi];
  };
  if (dx / dy < aspect) [x0, x1] = spread(x0, x1, dy * aspect - dx, tx, dom ? dom.x0 : null, dom ? dom.x1 : null);
  else [y0, y1] = spread(y0, y1, dx / aspect - dy, ty, dom ? dom.y0 : null, dom ? dom.y1 : null);
  return [[x0 * 360 - 180, latOfMercY(y1)], [x1 * 360 - 180, latOfMercY(y0)]];
}

// `free` may be a freeArea() result or plain insets.
function asFree(free) {
  if (free && free.insets) return free;
  const ins = Object.assign({ top: 0, bottom: 0, left: 0, right: 0 }, free || {});
  return { insets: ins, partial: [] };
}

// The closest camera that shows every point. Partial overlays (chrome that
// does not span a side) are tried both ways: as a band, or left over the map
// when no point lands under it (plus `margin`). At most 4 partials are tried
// as bands; any others stay obstacles the points must avoid.
//   opts: { domain, towards, maxZoom = 7, minZoom = 0.6, padPx = 24, margin = 12 }
// Returns { center, zoom, insets, ignored } or null.
export function frameCamera(points, mapSize, free, opts = {}) {
  const box0 = bounds360(points || []);
  if (!box0) return null;
  const F = asFree(free);
  const pad = opts.padPx === undefined ? 24 : opts.padPx;
  const margin = opts.margin === undefined ? 12 : opts.margin;
  const parts = F.partial || [];
  const tried = parts.slice(0, 4);
  const combos = 1 << tried.length;
  let best = null;
  for (let m = 0; m < combos; m++) {
    const ins = Object.assign({}, F.insets);
    const ignored = parts.slice(4);
    tried.forEach((r, i) => {
      if (m & (1 << i)) {
        const [side, need] = insetFor(r, mapSize);
        ins[side] = Math.max(ins[side], need + 8);
      } else ignored.push(r);
    });
    const fitIns = { top: ins.top + pad, bottom: ins.bottom + pad, left: ins.left + pad, right: ins.right + pad };
    const aw = mapSize.w - fitIns.left - fitIns.right;
    const ah = mapSize.h - fitIns.top - fitIns.bottom;
    if (!(aw > 0) || !(ah > 0)) continue;
    const box = growToAspect(box0, aw / ah, opts.domain || null, opts.towards || null);
    const cam = fitCamera(box, mapSize, fitIns, { maxZoom: opts.maxZoom === undefined ? 7 : opts.maxZoom, minZoom: opts.minZoom === undefined ? 0.6 : opts.minZoom });
    if (!cam) continue;
    const ok = points.every((p) => {
      if (!p || !finite(p[0]) || !finite(p[1])) return true;
      const q = project(cam, mapSize, p);
      return ignored.every((r) => !insideRect(q, { x: r.x - margin, y: r.y - margin, w: r.w + 2 * margin, h: r.h + 2 * margin }));
    });
    if (!ok) continue;
    if (!best || cam.zoom > best.zoom + 1e-6) best = Object.assign(cam, { insets: ins, ignored });
  }
  return best;
}

// Where a point is and whether a reader can see it: inside the band-free
// rect less `margin` and not under a partial overlay.
export function visibleAt(p, free, margin = 6) {
  const F = asFree(free);
  const rect = F.rect || freeRect({ w: Infinity, h: Infinity }, F.insets);
  if (!insideRect(p, rect, margin)) return false;
  return !(F.partial || []).some((o) => insideRect(p, { x: o.x - 2, y: o.y - 2, w: o.w + 4, h: o.h + 4 }));
}

const DIRECTIONS = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"];

// Where the ray from c toward p leaves the rect.
export function edgePoint(c, p, r) {
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  let t = Infinity;
  if (dx > 0) t = Math.min(t, (r.x + r.w - c.x) / dx);
  if (dx < 0) t = Math.min(t, (r.x - c.x) / dx);
  if (dy > 0) t = Math.min(t, (r.y + r.h - c.y) / dy);
  if (dy < 0) t = Math.min(t, (r.y - c.y) / dy);
  if (!finite(t)) return { x: c.x, y: c.y };
  return { x: c.x + dx * t, y: c.y + dy * t };
}

// An edge cue for one point the reader cannot see: null when it is visible
// in `rect` (less `margin`), else { side, at, direction } where `at` is where
// the line from the rect centre toward the point leaves the rect and
// `direction` is a compass word for the cue's words ("west").
export function edgeCue(lngLat, cam, mapSize, rect, margin = 6) {
  if (!lngLat || !finite(lngLat[0]) || !finite(lngLat[1]) || !cam || !rect) return null;
  const p = project(cam, mapSize, lngLat);
  if (insideRect(p, rect, margin)) return null;
  const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const at = edgePoint(c, p, rect);
  const side = Math.abs(at.x - rect.x) < 1 ? "left" : Math.abs(at.x - (rect.x + rect.w)) < 1 ? "right"
    : Math.abs(at.y - rect.y) < 1 ? "top" : "bottom";
  const sector = ((Math.round(Math.atan2(p.y - c.y, p.x - c.x) / (PI / 4)) % 8) + 8) % 8;
  return { side, at: { x: at.x, y: at.y }, direction: DIRECTIONS[sector], x: p.x, y: p.y };
}

// Lay cue boxes along their edges: as near their anchor as possible, never
// over another cue, over as few visible marks as possible.
//   cues: [{ at, side, w, h }]; rect: where cues may sit; marks: [{ x, y }]
// Returns [{ x, y, covers }] (top-left; covers = marks under the box).
export function layoutCues(cues, rect, marks = [], gap = 6) {
  const placed = [];
  const out = new Array((cues || []).length);
  (cues || []).forEach((c, i) => {
    const horizontal = c.side === "top" || c.side === "bottom";
    const fixed = c.side === "left" ? rect.x : c.side === "right" ? rect.x + rect.w - c.w : c.side === "top" ? rect.y : rect.y + rect.h - c.h;
    const lo = horizontal ? rect.x : rect.y;
    const hi = horizontal ? rect.x + rect.w - c.w : rect.y + rect.h - c.h;
    const want = Math.min(Math.max(horizontal ? c.at.x - c.w / 2 : c.at.y - c.h / 2, lo), Math.max(lo, hi));
    let best = null;
    for (let s = lo; s <= hi + 0.5; s += 8) {
      const x = horizontal ? s : fixed;
      const y = horizontal ? fixed : s;
      if (placed.some((b) => x < b.x + b.w + gap && x + c.w + gap > b.x && y < b.y + b.h + gap && y + c.h + gap > b.y)) continue;
      let covers = 0;
      for (const m of marks || []) if (m.x > x - 4 && m.x < x + c.w + 4 && m.y > y - 4 && m.y < y + c.h + 4) covers++;
      const cost = covers * 1000 + Math.abs(s - want);
      if (!best || cost < best.cost) best = { x, y, cost, covers };
    }
    if (!best) best = { x: horizontal ? want : fixed, y: horizontal ? fixed : want, covers: -1 };
    out[i] = { x: Math.round(best.x), y: Math.round(best.y), covers: best.covers };
    placed.push({ x: best.x, y: best.y, w: c.w, h: c.h });
  });
  return out;
}

// ---- the opening frame (decision G: places first) --------------------------------

// Fit every place of the current filter into the measured free area. The
// epicentre joins the frame only when that costs at most `maxCost` zoom;
// otherwise it gets an edge cue (and one press frames it).
//   views: siteView list of the current region filter ({ lon, lat })
//   epicentre: [lon, lat] or null
//   free: freeArea() result (or plain insets)
//   opts: { domain, maxZoom = 7, minZoom = 0.6, padPx = 24, margin = 12, maxCost = 0.5 }
// Returns {
//   camera { center, zoom } (map-box centre) | null, insets (used for the fit),
//   includesEpicentre (the epicentre is in the free area of `camera`),
//   costZoom (zoom given up to include it; null without an epicentre),
//   cue: edgeCue() for the epicentre when it is not in view, else null,
//   placed (number of places framed), reason (words when there is nothing to frame),
//   placesOnly { center, zoom }: the frame without the epicentre
// }
export function placesFrame(views, epicentre, mapSize, free, opts = {}) {
  const F = asFree(free);
  const maxCost = opts.maxCost === undefined ? EPICENTRE_MAX_COST : opts.maxCost;
  const pts = (views || []).filter((v) => v && finite(v.lon) && finite(v.lat)).map((v) => [v.lon, v.lat]);
  const epi = epicentre && finite(epicentre[0]) && finite(epicentre[1]) ? epicentre : null;
  // The slack goes toward the epicentre, either held inside the modelled area
  // or not, whichever frames closer: holding it there can push the northern
  // places under the phone's edge column (0.2 to 0.4 zoom either way,
  // measured in scratch/build/M/frame-numbers.mjs).
  const fOpts = Object.assign({}, opts, { towards: epi });
  const fit = (points) => {
    const a = frameCamera(points, mapSize, F, fOpts);
    const b = frameCamera(points, mapSize, F, Object.assign({}, fOpts, { domain: null }));
    if (!a) return b;
    if (!b) return a;
    return b.zoom > a.zoom + 1e-6 ? b : a;
  };
  const safeRect = F.safeRect || freeRect(mapSize, F.safe || F.insets);
  let placesOnly = null;
  const result = (camera, includes, cost, reason) => {
    const cue = camera && epi && !includes ? edgeCue(epi, camera, mapSize, safeRect) : null;
    return { camera: camera ? { center: camera.center, zoom: camera.zoom } : null, insets: camera ? camera.insets : null,
      includesEpicentre: !!(camera && epi && !cue), costZoom: cost, cue, placed: pts.length, reason,
      placesOnly: placesOnly ? { center: placesOnly.center, zoom: placesOnly.zoom } : null };
  };
  if (!pts.length) {
    const box = opts.domain || FALLBACK_DOMAIN;
    const cam = fit(epi ? [box[0], box[1], epi] : [box[0], box[1]]);
    return result(cam, !!epi, null, "no places with a position in this filter");
  }
  const camP = fit(pts);
  placesOnly = camP;
  if (!epi || !camP) return result(camP, false, null, camP ? null : "the free area is too small");
  const camE = fit(pts.concat([epi]));
  const cost = camE ? Math.max(0, camP.zoom - camE.zoom) : Infinity;
  if (camE && cost <= maxCost + 1e-9) return result(camE, true, cost, null);
  return result(camP, false, finite(cost) ? cost : null, null);
}

// The camera that frames the epicentre with what the reader sees now (the
// cue's "one press"): the places in view plus the epicentre.
export function epicentreFrame(visiblePoints, epicentre, mapSize, free, opts = {}) {
  if (!epicentre) return null;
  return frameCamera((visiblePoints || []).concat([epicentre]), mapSize, free, Object.assign({ maxZoom: 7 }, opts));
}

// ---- the view limit (replaces setMaxBounds) ----------------------------------------

// The free-area centre stays inside the modelled area (0..360 box). The
// answer stays on the same world copy as the input, so MapLibre never jumps
// a world while the reader pans across 180.
export function clampCentre(lngLat, domain) {
  if (!lngLat || !finite(lngLat[0]) || !finite(lngLat[1])) return lngLat;
  const d = domain || FALLBACK_DOMAIN;
  const l = lon360(lngLat[0]);
  const lon = Math.min(d[1][0], Math.max(d[0][0], l));
  const lat = Math.min(d[1][1], Math.max(d[0][1], lngLat[1]));
  return [wrapNear(lon180(lon), lngLat[0]), lat];
}

// The box the page's view limit holds the centre in (clampCentre): the basemap's
// "view" box when the payload has a valid one (0..360, west < east), else the
// modelled area, else the fallback area. clampCentre is the same maths for either;
// the page's zoom floor stays fitted on the modelled area (embed.js applyViewLimit).
export function viewLimitBox(basemap, domain) {
  return payloadBox(basemap && typeof basemap === "object" ? basemap.view : null) || domain || FALLBACK_DOMAIN;
}

// The zoom floor: the whole modelled area fits the free area with room to
// spare (0.6 zoom), and no further, so the reader never loses the basin
// among world copies. Never below 0.
export function zoomFloor(domain, mapSize, insets) {
  const cam = fitCamera(domain || FALLBACK_DOMAIN, mapSize, insets, { maxZoom: 22, minZoom: -2 });
  return cam ? Math.max(0, cam.zoom - 0.6) : 0.6;
}

// The flat map's hold at the top and bottom of the world: the latitude of the
// free-area centre (the point clampCentre holds) limited so the map's top edge never
// passes 85.0511 N and its bottom edge never passes 85.0511 S at `zoom`, for a map
// `mapH` px tall with the map's `padding` (top and bottom). A latitude already inside
// comes back unchanged; a map taller than the world gets the world centred in it.
// Web Mercator only: a curved projection has no such edge (embed.js S.holdWorldEdge).
export function holdInsideWorld(lat, zoom, mapH, padding) {
  if (!finite(lat) || !finite(zoom) || !finite(mapH) || mapH <= 0) return lat;
  const top = padding && finite(padding.top) ? padding.top : 0;
  const bottom = padding && finite(padding.bottom) ? padding.bottom : 0;
  const world = TILE * Math.pow(2, zoom);
  const up = (mapH + top - bottom) / 2;
  const down = (mapH - top + bottom) / 2;
  if (mapH >= world) return latOfMercY(((world - mapH) / 2 + up) / world);
  const lo = up / world;
  const hi = 1 - down / world;
  const y = mercY(lat);
  if (y < lo) return latOfMercY(lo);
  if (y > hi) return latOfMercY(hi);
  return lat;
}

// ---- the modelled area: its drawn edge and the Basin view ---------------------------

// The outer edge of the model lines as one closed line around the box
// [[west, south], [east, north]] (0..360 longitudes kept as given). The page
// passes the lines' own bounds, so "outside it there are no model lines" is
// true by construction. Straight on the map: in Web Mercator a parallel and a
// meridian are straight, so the five corners are the whole line. An empty
// FeatureCollection when there is no box or it has no area.
export function domainOutline(domain) {
  const ok = Array.isArray(domain) && Array.isArray(domain[0]) && Array.isArray(domain[1]) &&
    [domain[0][0], domain[0][1], domain[1][0], domain[1][1]].every(finite) &&
    domain[1][0] > domain[0][0] && domain[1][1] > domain[0][1];
  if (!ok) return { type: "FeatureCollection", features: [] };
  const [[w, s], [e, n]] = domain;
  return { type: "FeatureCollection", features: [{ type: "Feature", properties: {},
    geometry: { type: "LineString", coordinates: [[w, s], [e, s], [e, n], [w, n], [w, s]] } }] };
}

// The Basin view (the Reset cell's second state): the whole modelled area in
// the part of the map no chrome covers (every overlay taken as a band, as the
// map's padding is), less `padPx`; never below the zoom floor; its free-area
// centre held where the view limit (clampCentre) would hold it, so the map
// keeps the camera as given. `epicentres` is a list of [lon, lat] or
// { lon, lat }; `fits` lists the index of each one inside the framed view, by
// the edge cue's own test (edgeCue on the safe rect), so every other one is
// one the cue can name.
//   opts: { padPx = 24, maxZoom = 7 }
// Returns { camera: { center, zoom } (map-box centre, -180..180) | null, fits }.
export function basinFrame(domain, mapSize, free, epicentres, opts = {}) {
  const d = domain || FALLBACK_DOMAIN;
  const F = asFree(free);
  const ins = F.safe || F.insets;
  const pad = opts.padPx === undefined ? 24 : opts.padPx;
  const fitIns = { top: ins.top + pad, bottom: ins.bottom + pad, left: ins.left + pad, right: ins.right + pad };
  const floor = zoomFloor(d, mapSize, F.insets);
  const cam = fitCamera(d, mapSize, fitIns, { maxZoom: opts.maxZoom === undefined ? 7 : opts.maxZoom, minZoom: floor });
  if (!cam) return { camera: null, fits: [] };
  const rect = freeRect(mapSize, ins);
  const fx = rect.x + rect.w / 2;
  const fy = rect.y + rect.h / 2;
  const c = clampCentre(unproject(cam, mapSize, { x: fx, y: fy }), d);
  const camera = { center: unproject({ center: c, zoom: cam.zoom }, mapSize, { x: mapSize.w - fx, y: mapSize.h - fy }), zoom: cam.zoom };
  const fits = [];
  (epicentres || []).forEach((p, i) => {
    const ll = Array.isArray(p) ? p : p ? [p.lon, p.lat] : null;
    if (ll && finite(ll[0]) && finite(ll[1]) && edgeCue(ll, camera, mapSize, rect) === null) fits.push(i);
  });
  return { camera, fits };
}

// ---- selection, read-out, popups ----------------------------------------------------

// The smallest pan (for map.panBy) that brings a point into the free rect
// less `margin`. [0, 0] when it is already there.
export function nudge(p, rect, margin = 48) {
  if (!p || !rect || !finite(p.x) || !finite(p.y)) return [0, 0];
  const m = Math.max(0, Math.min(margin, rect.w / 2 - 1, rect.h / 2 - 1));
  let dx = 0;
  let dy = 0;
  if (p.x < rect.x + m) dx = p.x - (rect.x + m);
  else if (p.x > rect.x + rect.w - m) dx = p.x - (rect.x + rect.w - m);
  if (p.y < rect.y + m) dy = p.y - (rect.y + m);
  else if (p.y > rect.y + rect.h - m) dy = p.y - (rect.y + rect.h - m);
  return [Math.round(dx), Math.round(dy)];
}

// Where the hover read-out sits: beside the mark, never over it, inside the
// free rect. mark { x, y, r }, box { w, h }.
// Returns { x, y, side, fits, maxW, maxH } (x, y: top-left).
//   fits true: the whole box sits on `side` (right, left, above, below, tried
//   in that order); maxW and maxH are null.
//   fits false (no side has room for the whole box, as with 200 percent text
//   on a small map): `side` is the one with the most room for it, and the box
//   must be held to maxW x maxH, the room on that side (the caller sets
//   max-width and max-height and shows the compact read-out, label first).
//   x, y place a box maxW wide and as tall as it was (up to maxH) inside the
//   rect, beside the mark and never over it; its top-left is never above or
//   left of the rect. A box held to a narrower width grows taller, so the
//   caller measures it again and places it with a second call. `options` lists
//   every side with room, best first ({ side, x, y, maxW, maxH, share }), for
//   a caller whose first side cannot hold what must stay in view.
export function readoutPlace(mark, box, rect, gap = 10) {
  const R = mark.r || 6;
  const r = R + gap;
  const tries = [
    { side: "right", x: mark.x + r, y: mark.y - box.h / 2 },
    { side: "left", x: mark.x - r - box.w, y: mark.y - box.h / 2 },
    { side: "above", x: mark.x - box.w / 2, y: mark.y - r - box.h },
    { side: "below", x: mark.x - box.w / 2, y: mark.y + r }
  ];
  // The bottom or right clamp first, then the top or left one, so a box
  // taller or wider than the rect starts at its top or left edge.
  const clampTo = (v, lo, size, span) => Math.max(lo, Math.min(v, lo + span - size));
  for (const t of tries) {
    const side = t.side === "right" || t.side === "left";
    const c = { side: t.side, x: side ? t.x : clampTo(t.x, rect.x, box.w, rect.w), y: side ? clampTo(t.y, rect.y, box.h, rect.h) : t.y };
    if (c.x >= rect.x && c.x + box.w <= rect.x + rect.w && c.y >= rect.y && c.y + box.h <= rect.y + rect.h) {
      const covers = mark.x + R > c.x && mark.x - R < c.x + box.w && mark.y + R > c.y && mark.y - R < c.y + box.h;
      if (!covers) return { x: Math.round(c.x), y: Math.round(c.y), side: c.side, fits: true, maxW: null, maxH: null };
    }
  }
  // Nothing fits: the room on each side of the mark, and the share of the box
  // each could show. The best side wins (ties in the order above).
  const rooms = [
    { side: "right", w: rect.x + rect.w - (mark.x + r), h: rect.h },
    { side: "left", w: mark.x - r - rect.x, h: rect.h },
    { side: "above", w: rect.w, h: mark.y - r - rect.y },
    { side: "below", w: rect.w, h: rect.y + rect.h - (mark.y + r) }
  ];
  const share = (o) => (o.w <= 0 || o.h <= 0 ? 0 : Math.min(1, o.w / box.w) * Math.min(1, o.h / box.h));
  const cutTo = (o) => {
    const w = Math.max(0, Math.floor(Math.min(box.w, o.w)));
    const roomH = Math.max(0, Math.floor(o.h));
    const h = Math.min(box.h, roomH);
    let x;
    let y;
    if (o.side === "right" || o.side === "left") {
      x = o.side === "right" ? mark.x + r : mark.x - r - w;
      y = clampTo(mark.y - h / 2, rect.y, h, rect.h);
    } else {
      x = clampTo(mark.x - w / 2, rect.x, w, rect.w);
      y = o.side === "above" ? mark.y - r - h : mark.y + r;
    }
    return { side: o.side, x: Math.round(x), y: Math.round(y), maxW: w, maxH: roomH, share: share(o) };
  };
  // Best share first; a tie keeps the order above (a stable sort).
  const options = rooms.map(cutTo).sort((a, b) => b.share - a.share);
  const best = options[0];
  return { x: best.x, y: best.y, side: best.side, fits: false, maxW: best.maxW, maxH: best.maxH, options: options.filter((o) => o.share > 0) };
}

// A popup on a narrow map. MapLibre anchors a popup by its side when the point
// is near an edge, and on a map narrower than two popups that side then runs
// past the other edge (a phone, QA-3). On such a map the popup is centred above
// or below the point (below in the top half), as wide as the map allows, and
// shifted sideways so it stays inside: the tip is not drawn, so the shift hides
// nothing. p: the point in map pixels; map: { w, h }. Returns null when the map
// is wide enough for MapLibre's own placement, else { anchor, maxWidth, offset }.
export function narrowPopupPlace(p, map, maxW = 320, margin = 8, gap = 12) {
  if (!p || !map || !(map.w > 0) || map.w >= 2 * (maxW + margin)) return null;
  const w = Math.max(0, Math.min(maxW, map.w - 2 * margin));
  const anchor = p.y < map.h / 2 ? "top" : "bottom";
  const left = Math.max(margin, Math.min(p.x - w / 2, map.w - margin - w));
  return { anchor, maxWidth: w, offset: [Math.round(left + w / 2 - p.x), anchor === "top" ? gap : -gap] };
}

// Where a popup goes: the first MapLibre anchor whose box fits the free rect
// ("bottom" = the popup above the point), else the best one and a pan.
export function popupAnchor(p, box, rect, offset = 12) {
  const tries = [
    ["bottom", p.x - box.w / 2, p.y - offset - box.h],
    ["top", p.x - box.w / 2, p.y + offset],
    ["left", p.x + offset, p.y - box.h / 2],
    ["right", p.x - offset - box.w, p.y - box.h / 2]
  ];
  let best = null;
  for (const [a, x, y] of tries) {
    const ox = Math.max(0, Math.min(x + box.w, rect.x + rect.w) - Math.max(x, rect.x));
    const oy = Math.max(0, Math.min(y + box.h, rect.y + rect.h) - Math.max(y, rect.y));
    const share = (ox * oy) / (box.w * box.h);
    if (share >= 0.999) return { anchor: a, pan: [0, 0] };
    if (!best || share > best.share) best = { anchor: a, share, x, y };
  }
  const dx = best.x < rect.x ? best.x - rect.x : best.x + box.w > rect.x + rect.w ? best.x + box.w - (rect.x + rect.w) : 0;
  const dy = best.y < rect.y ? best.y - rect.y : best.y + box.h > rect.y + rect.h ? best.y + box.h - (rect.y + rect.h) : 0;
  return { anchor: best.anchor, pan: [Math.round(dx), Math.round(dy)] };
}

// Is the view still the one the page applied (the opening view, for the
// Reset control)? cam and applied are { center: [lon, lat], zoom }.
export function frameState(cam, applied) {
  if (!cam || !applied || !applied.center || !cam.center) return false;
  return Math.abs(cam.zoom - applied.zoom) < 0.02 &&
    Math.abs(wrapNear(cam.center[0], applied.center[0]) - applied.center[0]) < 0.05 &&
    Math.abs(cam.center[1] - applied.center[1]) < 0.05;
}

// A slow load: the places came before the model lines, so the opening view on
// screen was framed on the fallback box, and the lines' own box has just
// arrived. True when the page frames the opening view again with that box, as
// a fast load frames it (the same camera, and the Reset cell in its Basin
// state). Only while the first load is under way, only for the earthquake the
// view was framed for, only while that view is still on screen with the map at
// rest, and never after a move of the reader's own: a refresh, a new
// earthquake or the reader's move never refits.
//   s: { firstLoad, moved, moving, framedOn: { from, event } (what the view on
//        screen was framed with), domainFrom, event, cam, applied }
export function refitOnLines(s) {
  if (!s || s.firstLoad !== true || s.moved === true || s.moving === true) return false;
  const f = s.framedOn;
  if (!f || f.from !== "fallback" || s.domainFrom !== "lines" || f.event !== s.event) return false;
  return frameState(s.cam, s.applied);
}

// ---- pointer, wheel, click, Escape --------------------------------------------------

// What a wheel over the map does (variant W, 08-maplibre-facts section 1).
//   s: { armed: a real mouse moved over the map since the last page scroll,
//        touchLayout: the map is a full-bleed phone or tablet map,
//        mapFullWidth: the map is the whole width of the window,
//        ctrlKey, metaKey }
// "zoom": let MapLibre's wheel zoom have this event; "page": the page scrolls.
// Ctrl or Cmd (and a trackpad pinch, which arrives as a ctrl wheel) always
// zoom; MapLibre's cooperative gestures already let those through.
export function wheelPolicy(s) {
  const st = s || {};
  if (st.ctrlKey || st.metaKey) return "zoom";
  if (!st.armed) return "page";
  if (st.touchLayout && st.mapFullWidth) return "page";
  return "zoom";
}

// What a click or tap on the map does.
//   s: { pointer: "mouse" | "touch" | "pen", detail: event.detail,
//        pick: pickMark() result or null, selectedId, popupOpen,
//        fill: { kind: "rupture" | "hazard" | "czone" | "building", id } | null (a fill under the pointer) }
// Returns { do, kind, id, delay }:
//   do "select" (a place), "gauge" (its popup), "epicentre" (its popup),
//      "fill" (rupture, hazard, coastal zone or building outline popup), "close-popup", "deselect",
//      "nothing-near" (touch: say nothing is in reach), "none".
//   delay > 0: wait that long and drop the action if a double click comes.
// A mouse click on open water lets go of the place (click-away); a finger
// on open water never does (a stray touch must not lose a frightened
// reader's place; the sheet has its own close button).
export function clickPlan(s) {
  const st = s || {};
  const touch = st.pointer === "touch" || st.pointer === "pen";
  const delay = touch ? DOUBLE_CLICK_MS : 0;
  if (finite(st.detail) && st.detail >= 2) return { do: "none", kind: null, id: null, delay: 0 };
  const pick = st.pick || null;
  if (pick && pick.kind === "place") {
    if (st.selectedId && pick.id === st.selectedId && Array.isArray(pick.alsoHere)) {
      const next = pick.alsoHere.find((m) => m && m.kind !== "place" && finite(m.px) && m.px <= 10);
      if (next) return { do: next.kind === "gauge" ? "gauge" : "epicentre", kind: next.kind, id: next.id, delay };
    }
    return { do: "select", kind: "place", id: pick.id, delay };
  }
  if (pick && pick.kind === "gauge") return { do: "gauge", kind: "gauge", id: pick.id, delay };
  if (pick && pick.kind === "epicentre") return { do: "epicentre", kind: "epicentre", id: "epicentre", delay };
  if (st.popupOpen) return { do: "close-popup", kind: null, id: null, delay: DOUBLE_CLICK_MS };
  // A coastal alert zone covers the land along the coast: with a place open, a
  // press there lets go of the place (click-away) instead of opening the zone.
  if (st.fill && !(st.fill.kind === "czone" && st.selectedId)) return { do: "fill", kind: st.fill.kind, id: st.fill.id === undefined ? null : st.fill.id, delay: DOUBLE_CLICK_MS };
  if (touch) return st.selectedId ? { do: "none", kind: null, id: null, delay: 0 } : { do: "nothing-near", kind: null, id: null, delay: DOUBLE_CLICK_MS };
  if (st.selectedId) return { do: "deselect", kind: "place", id: st.selectedId, delay: DOUBLE_CLICK_MS };
  return { do: "none", kind: null, id: null, delay: 0 };
}

// Escape unwinds one step, most recently opened first.
//   stack: open things, oldest first ("selection", "sheet-full", "key",
//          "find", "details", "list", "popup", ...)
//   comboOpen: search suggestions are showing (they close first)
// Returns { close, stack }; close is null when nothing is open (the host
// page keeps its own Escape).
export function escapeStep(stack, { comboOpen = false } = {}) {
  const s = Array.isArray(stack) ? stack.slice() : [];
  if (comboOpen) return { close: "combo", stack: s };
  if (!s.length) return { close: null, stack: [] };
  return { close: s[s.length - 1], stack: s.slice(0, -1) };
}

// Push onto the Escape stack. Things in one `exclusive` group replace each
// other (panels that share a seat); "sheet-full" only stands above a
// selection; nothing is listed twice.
export function openStep(stack, what, { exclusive = ["details", "key", "find"] } = {}) {
  let s = (Array.isArray(stack) ? stack : []).filter((x) => x !== what);
  if (exclusive.includes(what)) s = s.filter((x) => !exclusive.includes(x));
  if (what === "sheet-full" && !s.includes("selection")) return s;
  s.push(what);
  return s;
}

// Take off the Escape stack (closed by a button, a selection or a refresh).
export function closeStep(stack, what) {
  let s = (Array.isArray(stack) ? stack : []).filter((x) => x !== what);
  if (what === "selection") s = s.filter((x) => x !== "sheet-full");
  return s;
}
