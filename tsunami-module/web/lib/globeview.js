// Globe view rules as pure functions: the hemisphere test, the projection the
// page hands to MapLibre, a camera fit by search, visibility and edge cues,
// scale, the globe floor and the view box, and where a DOM marker or popup may
// go. No DOM, no MapLibre object, no clock: the camera, the map size and the
// projector are arguments, so node can test every rule with a fake projector.
//
// The flat rules stay in lib/mapview.js and stay the contract for the flat map.
// This module stands beside them and agrees with them where the map is flat
// (FLAT_FROM_ZOOM, 9, and closer, or the flat switch): mercatorProjector reproduces
// mapview.project and fitView reproduces mapview.fitCamera there.
//
// What the vendored MapLibre GL JS 6.14.0 does (read in
// web/vendor/maplibre-gl/maplibre-gl.mjs; research/p1-probes.md and
// research/p4-adapter-harness.md have the browser runs):
// - The globe is a unit sphere scaled to a radius of
//   worldSize / (2 pi) / cos(min(|centre lat|, 85.051129)) px (function PO),
//   seen by a perspective camera cameraToCenterDistance = 0.5 / tan(fov / 2) *
//   height px above the centre point (fov 0.6435011087932844 rad), with the
//   principal point at the centre of the padded area (EdgeInsets.getCenter).
//   Matrix chain (_calcMatrices): perspective, translate(0, 0, -ctc), roll,
//   rotateX(-pitch), rotateZ(bearing), translate(0, 0, -radius),
//   rotateX(lat), rotateY(-lng), scale(radius). Axes (function jO):
//   x = sin(lng) cos(lat), y = sin(lat), z = cos(lng) cos(lat).
// - A point is drawn when it lies on the camera side of the clipping plane
//   (_computeClippingPlane): dot(n, P) >= 1 / d, d = 1 + ctc / radius at pitch 0.
//   map.project() does NOT apply it: a far-side point projects to a pixel on
//   the visible face (probe b). So every "is it on screen" answer here runs
//   the hemisphere test first.
// - The page uses the step form (projectionSpec: the sphere below FLAT_FROM_ZOOM,
//   9, mercator from 9), so the map is always the pure sphere or pure mercator.
//   Inside an interpolated band map.project() and DOM markers stay on the
//   sphere while the GPU draws a clip-space mix (P4 measured 18 / 54 / 128 px
//   at a corner); the model of such a band lives in the scratch harness
//   (scratch/session-1202/harness/globeview-extra.js), not here. This module
//   holds what the page calls, and the controller (globeController) that runs
//   the switch, the fallback and the far side on the page.
// - map.unproject() of a pixel off the disc returns a point on the horizon
//   circle, never null; unproject() here says onSurface: false instead.
// - Style.setProjection returns early when the current projection's name
//   equals the new type, and the zoom-expression projection is named "globe",
//   so {type: "globe"} straight after an array form is ignored, and
//   getProjection() then reports the ignored value (stylesheet.projection is
//   written before the early return). projectionSteps() says what to set.

import {
  EPICENTRE_MAX_COST, FALLBACK_DOMAIN, TILE, edgePoint, frameState, freeRect, insetFor, latOfMercY, lon180, mercX, mercY, wrapNear
} from "./mapview.js";
import { MAP_MODE_WORDS } from "./data.js";
import { lon360 } from "./wavefront.js";

const PI = Math.PI;
const D2R = PI / 180;
const R2D = 180 / PI;
const MAX_LAT = 85.051129;
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// MapLibre's default vertical field of view, in degrees (0.6435011087932844 rad).
export const FOV_DEG = 36.86989764584402;

// The projection by zoom (SPINE P2 decision, revised after P4; moved from 7 to 9
// in slice G3b after the G3a probe: the hop at the corners is 1.4 / 2.5 / 6.0 px at
// 390 / 1280 / 1920 against 3.0 / 11.1 / 26.5 at 7, checks/g3-probe-report.md):
// curved below this zoom, mercator at and above it, no blend. The one value every
// rule below keys on (the projection, the curved state, which maths frames a view,
// the camera form, the switch's words). Fallback if the real page shows a fault: 8.
export const FLAT_FROM_ZOOM = 9;

// The centre of the view is held in this box, [[west, south], [east, north]]
// on the 0..360 axis: 120 E to 70 W, 20 S to 72 N (owner answer 5, widened).
export const VIEW_BOX = [[120, -20], [290, 72]];

// Earth radius in km for distances on screen. 6378.137 (WGS84 equator) so that
// kmPerPx on the flat map equals lib/ui.js tapRadiusKm per pixel.
export const EARTH_KM = 6378.137;

// ---- what the page passes to MapLibre ---------------------------------------------

// The projection for map.setProjection(): curved (the step form: the sphere
// below FLAT_FROM_ZOOM, mercator from it) or flat. A fresh object on every call, so a
// caller can never change the shared one.
export function projectionSpec(curved = true) {
  if (!curved) return { type: "mercator" };
  return { type: ["step", ["zoom"], "vertical-perspective", FLAT_FROM_ZOOM, "mercator"] };
}

// The sky for map.setSky(): no atmosphere rim (atmosphere-blend 0) and every
// sky colour transparent, the values 6.14.0 itself uses when no sky is set
// (probe c: only atmosphere-blend above 0 draws anything, a pale rim that
// whitens about 6 px of data inside the limb). Outside the disc the canvas is
// transparent, so the surround is the map container's own CSS background.
export function skyOff() {
  return { "sky-color": "transparent", "horizon-color": "transparent", "fog-color": "transparent", "fog-ground-blend": 1, "atmosphere-blend": 0 };
}

// The name MapLibre gives the projection a spec builds (Style.setProjection
// compares this name with the next spec's type).
function projectionName(spec) {
  const t = spec && spec.type !== undefined ? spec.type : "mercator";
  if (Array.isArray(t)) return "globe";
  return t;
}

// The setProjection calls that take the map from `current` to `next` (both
// specs; null or undefined means mercator). [] when nothing changes. A string
// type equal to the current projection's name is ignored by 6.14.0 (probe d:
// {type: "globe"} after an array form), so mercator is set first.
export function projectionSteps(current, next) {
  const cur = current || { type: "mercator" };
  const nxt = next || { type: "mercator" };
  if (JSON.stringify(cur.type) === JSON.stringify(nxt.type)) return [];
  if (!Array.isArray(nxt.type) && projectionName(cur) === nxt.type) return [{ type: "mercator" }, nxt];
  return [nxt];
}

// MapLibre's projection state for projectionSpec(true) at a zoom (the style
// projection's transitionState): 1 below FLAT_FROM_ZOOM, 0 from it.
export function curvature(zoom) {
  if (!finite(zoom)) return 1;
  return zoom < FLAT_FROM_ZOOM ? 1 : 0;
}

// ---- the sphere ---------------------------------------------------------------------

export function unitVector(lngLat) {
  const l = lngLat[0] * D2R;
  const p = lngLat[1] * D2R;
  return [Math.sin(l) * Math.cos(p), Math.sin(p), Math.cos(l) * Math.cos(p)];
}

function lngLatOf(v) {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  const lat = Math.asin(Math.max(-1, Math.min(1, v[1] / n))) * R2D;
  const lng = Math.hypot(v[0], v[2]) > 1e-12 ? Math.atan2(v[0], v[2]) * R2D : 0;
  return [lng, lat];
}

// Globe radius in px at a zoom for a centre latitude (vendored PO).
export function globeRadiusPx(zoom, lat) {
  return (TILE * Math.pow(2, zoom)) / (2 * PI) / Math.cos(Math.min(Math.abs(lat), MAX_LAT) * D2R);
}

// The clipping plane and the disc for a camera (moved here from the P1 harness,
// scratch/session-1202/harness/probe.js, unchanged). A point P on the unit
// sphere is drawn iff dot(normal, P) >= threshold (= 1 / d).
//   { lng, lat, zoom, height, pitch = 0, bearing = 0, fovDeg, tileSize = 512 }
// Returns { normal, threshold, d, radiusPx, ctc, horizonDeg, discRadiusPx }
// (horizonDeg and discRadiusPx are exact at pitch 0).
export function globeCamera({ lng, lat, zoom, height, pitch = 0, bearing = 0, fovDeg = FOV_DEG, tileSize = TILE }) {
  const worldSize = tileSize * Math.pow(2, zoom);
  const radiusPx = worldSize / (2 * PI) / Math.cos(Math.min(Math.abs(lat), MAX_LAT) * D2R);
  const ctc = (0.5 / Math.tan((fovDeg * D2R) / 2)) * height;
  const n = ctc / radiusPx;
  const r = Math.sin(pitch * D2R) * n;
  const i = Math.cos(pitch * D2R) * n + 1;
  const d = Math.hypot(r, i);
  // Plane normal in the local frame (y north, z up), then rotateZ(-bearing),
  // rotateX(-lat), rotateY(lng), as the vendored code does with gl-matrix.
  let v = [0, -r / d, i / d];
  const b = -bearing * D2R;
  v = [v[0] * Math.cos(b) - v[1] * Math.sin(b), v[0] * Math.sin(b) + v[1] * Math.cos(b), v[2]];
  const a = -lat * D2R;
  v = [v[0], v[1] * Math.cos(a) - v[2] * Math.sin(a), v[1] * Math.sin(a) + v[2] * Math.cos(a)];
  const g = lng * D2R;
  v = [v[2] * Math.sin(g) + v[0] * Math.cos(g), v[1], v[2] * Math.cos(g) - v[0] * Math.sin(g)];
  return {
    normal: v, threshold: 1 / d, d, radiusPx, ctc,
    horizonDeg: Math.acos(1 / d) * R2D,
    discRadiusPx: ctc / Math.sqrt(d * d - 1)
  };
}

// The hemisphere test: is this [lng, lat] on the side of the globe the camera
// sees? margin is dot minus threshold (negative = hidden).
export function onVisibleSide(lngLat, cam) {
  const p = unitVector(lngLat);
  const dot = p[0] * cam.normal[0] + p[1] * cam.normal[1] + p[2] * cam.normal[2];
  return { visible: dot >= cam.threshold, margin: dot - cam.threshold };
}

// Great-circle distance in km.
export function distanceKm(a, b, earthKm = EARTH_KM) {
  const p1 = a[1] * D2R;
  const p2 = b[1] * D2R;
  const dp = p2 - p1;
  const dl = (b[0] - a[0]) * D2R;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * earthKm * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Initial great-circle bearing from a to b, degrees clockwise from north.
export function azimuthDeg(a, b) {
  const p1 = a[1] * D2R;
  const p2 = b[1] * D2R;
  const dl = (b[0] - a[0]) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * R2D) % 360 + 360) % 360;
}

// ---- cameras and projectors ----------------------------------------------------------

// A camera is { center: [lng, lat], zoom, padding?, pitch?, bearing? }, with
// center the location at the centre of the padded area, as map.jumpTo({ center,
// zoom, padding }) takes it. A size is { w, h } in CSS px.

function padOf(camera) {
  const p = (camera && camera.padding) || {};
  const v = (k) => (finite(p[k]) ? p[k] : 0);
  return { top: v("top"), bottom: v("bottom"), left: v("left"), right: v("right") };
}

// The pixel the camera centre lands on (vendored EdgeInsets.getCenter).
export function principalPoint(camera, size) {
  const p = padOf(camera);
  return {
    x: Math.min(size.w, Math.max(0, (p.left + size.w - p.right) / 2)),
    y: Math.min(size.h, Math.max(0, (p.top + size.h - p.bottom) / 2))
  };
}

// The padding that puts the camera centre at the centre of `rect`.
export function paddingFor(rect, size) {
  return { top: rect.y, bottom: size.h - rect.y - rect.h, left: rect.x, right: size.w - rect.x - rect.w };
}

const rotX = (v, a) => [v[0], v[1] * Math.cos(a) - v[2] * Math.sin(a), v[1] * Math.sin(a) + v[2] * Math.cos(a)];
const rotY = (v, a) => [v[0] * Math.cos(a) + v[2] * Math.sin(a), v[1], -v[0] * Math.sin(a) + v[2] * Math.cos(a)];
const rotZ = (v, a) => [v[0] * Math.cos(a) - v[1] * Math.sin(a), v[0] * Math.sin(a) + v[1] * Math.cos(a), v[2]];

// The sphere as 6.14.0 projects it (vertical perspective; the globe state 1).
//   project([lng, lat]) -> { x, y, visible, margin }  (x, y as map.project
//     gives them, far side included; visible is the hemisphere test)
//   unproject({ x, y }) -> { lngLat, onSurface }  (off the disc: the nearest
//     point of the horizon circle, as map.unproject, and onSurface false)
//   disc: { x, y, r } the drawn disc on screen (exact at pitch 0)
export function sphereProjector(camera, size, { fovDeg = FOV_DEG } = {}) {
  const [lng, lat] = camera.center;
  const zoom = camera.zoom;
  const pitch = (finite(camera.pitch) ? camera.pitch : 0) * D2R;
  const bearing = (finite(camera.bearing) ? camera.bearing : 0) * D2R;
  const t = globeRadiusPx(zoom, lat);
  const ctc = (0.5 / Math.tan((fovDeg * D2R) / 2)) * size.h;
  const pp = principalPoint(camera, size);
  const cam = globeCamera({ lng, lat, zoom, height: size.h, pitch: pitch * R2D, bearing: bearing * R2D, fovDeg });
  const toEye = (u) => {
    let v = [u[0] * t, u[1] * t, u[2] * t];
    v = rotY(v, -lng * D2R);
    v = rotX(v, lat * D2R);
    v = [v[0], v[1], v[2] - t];
    v = rotZ(v, bearing);
    v = rotX(v, -pitch);
    return [v[0], v[1], v[2] - ctc];
  };
  const fromEye = (e) => {
    let v = [e[0], e[1], e[2] + ctc];
    v = rotX(v, pitch);
    v = rotZ(v, -bearing);
    v = [v[0], v[1], v[2] + t];
    v = rotX(v, -lat * D2R);
    v = rotY(v, lng * D2R);
    return [v[0] / t, v[1] / t, v[2] / t];
  };
  // Directions only (no translation), eye to world.
  const dirToWorld = (e) => rotY(rotX(rotZ(rotX(e, pitch), -bearing), -lat * D2R), lng * D2R);
  const camWorld = fromEye([0, 0, 0]);
  const project = (lngLat) => {
    const e = toEye(unitVector(lngLat));
    const w = -e[2];
    const h = onVisibleSide(lngLat, cam);
    return { x: pp.x + (ctc * e[0]) / w, y: pp.y - (ctc * e[1]) / w, visible: h.visible, margin: h.margin };
  };
  const unproject = (px) => {
    const dEye = [(px.x - pp.x) / ctc, -(px.y - pp.y) / ctc, -1];
    const dir = dirToWorld(dEye);
    const dl = Math.hypot(dir[0], dir[1], dir[2]);
    const dn = [dir[0] / dl, dir[1] / dl, dir[2] / dl];
    const b = camWorld[0] * dn[0] + camWorld[1] * dn[1] + camWorld[2] * dn[2];
    const c = camWorld[0] ** 2 + camWorld[1] ** 2 + camWorld[2] ** 2 - 1;
    const disc = b * b - c;
    if (disc >= 0) {
      const s = -b - Math.sqrt(disc);
      if (s > 0) return { lngLat: lngLatOf([camWorld[0] + s * dn[0], camWorld[1] + s * dn[1], camWorld[2] + s * dn[2]]), onSurface: true };
    }
    // Off the disc: where the ray meets the clipping plane, moved to the
    // nearest point of the horizon circle (vendored unprojectScreenPoint).
    const n = cam.normal;
    const nd = n[0] * dn[0] + n[1] * dn[1] + n[2] * dn[2];
    const s = (cam.threshold - (n[0] * camWorld[0] + n[1] * camWorld[1] + n[2] * camWorld[2])) / (nd || 1e-12);
    let q;
    if (s > 0) q = [camWorld[0] + s * dn[0], camWorld[1] + s * dn[1], camWorld[2] + s * dn[2]];
    else {
      const e = [camWorld[0] + 2 * dn[0], camWorld[1] + 2 * dn[1], camWorld[2] + 2 * dn[2]];
      const k = n[0] * e[0] + n[1] * e[1] + n[2] * e[2] - cam.threshold;
      q = [e[0] - n[0] * k, e[1] - n[1] * k, e[2] - n[2] * k];
    }
    const cc = [n[0] * cam.threshold, n[1] * cam.threshold, n[2] * cam.threshold];
    const rr = Math.sqrt(Math.max(0, 1 - cam.threshold * cam.threshold));
    const off = [q[0] - cc[0], q[1] - cc[1], q[2] - cc[2]];
    const ol = Math.hypot(off[0], off[1], off[2]) || 1;
    return { lngLat: lngLatOf([cc[0] + (rr * off[0]) / ol, cc[1] + (rr * off[1]) / ol, cc[2] + (rr * off[2]) / ol]), onSurface: false };
  };
  return { kind: "sphere", camera, size, cam, project, unproject, ctc, disc: { x: pp.x, y: pp.y, r: cam.discRadiusPx } };
}

// The flat map (Web Mercator, as lib/mapview.js project and unproject, plus
// persistent padding: the camera centre lands on the principal point). Pitch
// and bearing are taken as 0, as the flat helpers take them.
export function mercatorProjector(camera, size) {
  const world = TILE * Math.pow(2, camera.zoom);
  const pp = principalPoint(camera, size);
  const [clng, clat] = camera.center;
  const project = (lngLat) => ({
    x: pp.x + (mercX(wrapNear(lngLat[0], clng)) - mercX(clng)) * world,
    y: pp.y + (mercY(lngLat[1]) - mercY(clat)) * world,
    visible: true, margin: Infinity
  });
  const unproject = (px) => {
    const mx = mercX(clng) + (px.x - pp.x) / world;
    const my = mercY(clat) + (px.y - pp.y) / world;
    return { lngLat: [lon180(mx * 360 - 180), latOfMercY(my)], onSurface: true };
  };
  return { kind: "mercator", camera, size, project, unproject, disc: null };
}

// The projector for what the page shows at camera.zoom under projectionSpec(true)
// (or under the flat switch when opts.flat): the sphere below FLAT_FROM_ZOOM,
// mercator from it. project and unproject are what map.project and map.unproject return.
export function viewProjector(camera, size, opts = {}) {
  if (opts.flat || curvature(camera.zoom) === 0) return Object.assign(mercatorProjector(camera, size), { curvature: 0 });
  return Object.assign(sphereProjector(camera, size, opts), { curvature: 1 });
}

// A projector built from the live map's own functions (the page passes
// (ll) => map.project(ll) and (px) => map.unproject(px) as plain { x, y } and
// [lng, lat], and the camera it reads from the map). The hemisphere test comes
// from the camera, because map.project does not apply it; onSurface is a
// round trip (a pixel off the disc does not come back to itself).
//   { project, unproject, camera, size, fovDeg, flat }
export function liveProjector({ project, unproject, camera, size, fovDeg = FOV_DEG, flat = false }) {
  const model = viewProjector(camera, size, { fovDeg, flat });
  const xy = (p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p.x, y: p.y });
  const ll = (q) => (Array.isArray(q) ? [q[0], q[1]] : [q.lng, q.lat]);
  const proj = (lngLat) => {
    const p = xy(project(lngLat));
    const h = model.kind === "mercator" ? { visible: true, margin: Infinity } : onVisibleSide(lngLat, model.cam);
    return { x: p.x, y: p.y, visible: h.visible, margin: h.margin };
  };
  return Object.assign({}, model, {
    project: proj,
    unproject: (px) => {
      const lngLat = ll(unproject(px));
      const back = xy(project(lngLat));
      return { lngLat, onSurface: Math.hypot(back.x - px.x, back.y - px.y) <= 1 };
    }
  });
}

// ---- fit by search -----------------------------------------------------------------

// The edges of a box [[west, south], [east, north]] (0..360 or -180..180) as
// points, `n` per side, so a parallel that bows on the sphere is covered.
export function boxPoints(box, n = 8) {
  const [[w, s], [e, nn]] = box;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    out.push([w + (e - w) * f, s], [w + (e - w) * f, nn]);
    if (i > 0 && i < n) out.push([w, s + (nn - s) * f], [e, s + (nn - s) * f]);
  }
  return out;
}

// The middle of a set of points on the sphere (normalised mean of unit vectors);
// the first point when they cancel out.
export function sphereMiddle(points) {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const p of points) { const u = unitVector(p); x += u[0]; y += u[1]; z += u[2]; }
  if (Math.hypot(x, y, z) < 1e-9) return [lon180(points[0][0]), points[0][1]];
  return lngLatOf([x, y, z]);
}

const insideRect = (p, r, m = 0) => p.x >= r.x + m && p.x <= r.x + r.w - m && p.y >= r.y + m && p.y <= r.y + r.h - m;

// How far a pixel lies outside a rect (px, 0 or less inside: minus the room to
// the nearest edge).
function outside(p, r) {
  const dx = Math.max(r.x - p.x, p.x - (r.x + r.w));
  const dy = Math.max(r.y - p.y, p.y - (r.y + r.h));
  if (dx <= 0 && dy <= 0) return Math.max(dx, dy);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
}

// Where each point is for a projector (null when any is on the far side).
function placesOf(points, P) {
  const out = [];
  for (const q of points) {
    const p = P.project(q);
    if (!p.visible) return null;
    out.push(p);
  }
  return out;
}

// The worst placement of points for a camera: { visible (all on the near side),
// outsidePx (largest distance any point falls outside `rect`; 0 or less means
// all inside), slackPx (smallest room left to the rect edge) }.
export function fitError(points, P, rect) {
  const pl = placesOf(points, P);
  if (!pl) return { visible: false, outsidePx: Infinity, slackPx: -Infinity };
  let worst = -Infinity;
  for (const p of pl) worst = Math.max(worst, outside(p, rect));
  return { visible: true, outsidePx: worst, slackPx: -worst };
}

// The points that can bind a fit: the farthest one from the points' middle in
// each 10 degree sector of azimuth (at most 36). On the sphere at pitch 0 the
// screen is azimuthal about the camera centre, so these hold the screen box;
// fitView checks the whole set at the end and searches with it when they did not.
export function extremePoints(points) {
  if (points.length <= 48) return points;
  const m = sphereMiddle(points);
  const best = new Map();
  for (const p of points) {
    const d = distanceKm(m, p);
    const s = Math.floor(azimuthDeg(m, p) / 10);
    const b = best.get(s);
    if (!b || d > b.d) best.set(s, { d, p });
  }
  return Array.from(best.values()).map((b) => b.p);
}

// The camera that puts every point inside the free rectangle less `padPx`, on
// the globe or the flat map, found by search: for a centre, the highest zoom
// (bisection) at which every point is on the near side and inside; then the
// centre moves so the middle of the points' screen box comes to the middle of
// the rect; repeat until it settles. The camera carries `padding` (default the
// rect's insets, so the centre sits in the middle of the rect; the page passes
// its persistent padding, the free area's safe insets) and the page moves with
// map.jumpTo({ center, zoom, padding }).
//   points: [[lng, lat], ...] (boxPoints(box) for a box)
//   size: { w, h }; rect: { x, y, w, h } the free rectangle, measured by the page
//   opts: { padPx = 24, maxZoom = 7, minZoom = 0, flat = false, fovDeg, padding,
//           projectorFor = (camera, size) => viewProjector(camera, size, opts),
//           rounds = 12 }
// Returns { center, zoom, padding, fits, kind, curvature, outsidePx, slackPx }
// or null (no point, or no room). fits false: even minZoom cannot hold every
// point (the camera returned is the best centre at minZoom).
export function fitView(points, size, rect, opts = {}) {
  const all = (points || []).filter((p) => p && finite(p[0]) && finite(p[1]));
  if (!all.length || !size || !rect) return null;
  const pad = opts.padPx === undefined ? 24 : opts.padPx;
  const inner = { x: rect.x + pad, y: rect.y + pad, w: rect.w - 2 * pad, h: rect.h - 2 * pad };
  if (!(inner.w > 0) || !(inner.h > 0)) return null;
  const projectorFor = opts.projectorFor || ((camera, sz) => viewProjector(camera, sz, opts));
  const padding = opts.padding ? padOf({ padding: opts.padding }) : paddingFor(rect, size);
  const camAt = (center, zoom) => ({ center, zoom, padding });
  const few = extremePoints(all);
  let res = search(few);
  if (few !== all && res.fits) {
    const e = fitError(all, projectorFor(camAt(res.center, res.zoom), size), inner);
    if (!e.visible || e.outsidePx > 0.5) res = search(all);
  }
  const P = projectorFor(camAt(res.center, res.zoom), size);
  const err = fitError(all, P, inner);
  return {
    center: [lon180(res.center[0]), res.center[1]], zoom: res.zoom, padding,
    fits: res.fits, kind: P.kind, curvature: P.kind === "mercator" ? 0 : (P.curvature === undefined ? 1 : P.curvature),
    outsidePx: err.outsidePx, slackPx: err.slackPx
  };

  function search(pts) {
    const maxZoom = opts.maxZoom === undefined ? 7 : opts.maxZoom;
    const minZoom = opts.minZoom === undefined ? 0 : opts.minZoom;
    const target = { x: inner.x + inner.w / 2, y: inner.y + inner.h / 2 };
    const ok = (center, zoom) => {
      const e = fitError(pts, projectorFor(camAt(center, zoom), size), inner);
      return e.visible && e.outsidePx <= 1e-6;
    };
    const bestZoom = (center) => {
      if (ok(center, maxZoom)) return maxZoom;
      if (!ok(center, minZoom)) return null;
      let lo = minZoom;
      let hi = maxZoom;
      for (let i = 0; i < 40 && hi - lo > 5e-5; i++) {
        const mid = (lo + hi) / 2;
        if (ok(center, mid)) lo = mid; else hi = mid;
      }
      return lo;
    };
    let center = sphereMiddle(pts);
    let best = null;
    const rounds = opts.rounds === undefined ? 12 : opts.rounds;
    for (let r = 0; r < rounds; r++) {
      const z = bestZoom(center);
      const zoom = z === null ? minZoom : z;
      // A later round at the same zoom (within the bisection step) is better
      // centred, so it replaces the earlier one.
      if (z !== null && (!best || zoom >= best.zoom - 1e-4)) best = { center, zoom };
      const P = projectorFor(camAt(center, zoom), size);
      const pl = pts.map((q) => P.project(q));
      let next;
      if (pl.every((p) => p.visible)) {
        const xs = pl.map((p) => p.x);
        const ys = pl.map((p) => p.y);
        const mid = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
        if (Math.hypot(mid.x - target.x, mid.y - target.y) < 0.05) break;
        const pp = principalPoint(camAt(center, zoom), size);
        next = P.unproject({ x: pp.x + mid.x - target.x, y: pp.y + mid.y - target.y }).lngLat;
      } else {
        // Some point is on the far side: move half way toward the middle of the points.
        const m = sphereMiddle(pts);
        next = sphereMiddle([center, m]);
      }
      center = [wrapNear(next[0], center[0]), next[1]];
    }
    return best ? { center: best.center, zoom: best.zoom, fits: true } : { center, zoom: minZoom, fits: false };
  }
}

// ---- cues ----------------------------------------------------------------------------

const DIRECTIONS = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"];

// The compass word for an on-screen direction (dx right, dy down), from the
// same 45 degree sectors lib/mapview.js edgeCue uses.
export function directionWord(dx, dy) {
  const sector = ((Math.round(Math.atan2(dy, dx) / (PI / 4)) % 8) + 8) % 8;
  return DIRECTIONS[sector];
}

// An edge cue for a point the reader cannot see: null when it is on the near
// side and inside `rect` less `margin`; else { side, at, direction, angle,
// farSide, x, y }. Near side: the arrow points from the rect centre toward the
// point's pixel (as mapview.edgeCue). Far side: toward the great-circle bearing
// from the view centre, turned by the map bearing; on the globe at pitch 0 that
// is the same on-screen direction the point would take if the globe turned to
// it. The word comes from the same angle as the arrow, so gate G4 holds by
// construction (directionWord(cos angle, sin angle) is the direction).
export function globeEdgeCue(lngLat, P, rect, margin = 6) {
  if (!lngLat || !finite(lngLat[0]) || !finite(lngLat[1]) || !P || !rect) return null;
  const p = P.project(lngLat);
  const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  let dx;
  let dy;
  const far = !p.visible;
  if (!far) {
    if (insideRect(p, rect, margin)) return null;
    dx = p.x - c.x;
    dy = p.y - c.y;
  } else {
    const bearing = finite(P.camera && P.camera.bearing) ? P.camera.bearing : 0;
    const az = (azimuthDeg(P.camera.center, lngLat) - bearing) * D2R;
    dx = Math.sin(az);
    dy = -Math.cos(az);
  }
  if (Math.hypot(dx, dy) < 1e-12) { dx = 0; dy = -1; }
  const len = Math.hypot(dx, dy);
  const far1 = { x: c.x + (dx / len) * 1e6, y: c.y + (dy / len) * 1e6 };
  const at = edgePoint(c, far1, rect);
  const side = Math.abs(at.x - rect.x) < 1 ? "left" : Math.abs(at.x - (rect.x + rect.w)) < 1 ? "right"
    : Math.abs(at.y - rect.y) < 1 ? "top" : "bottom";
  const angle = Math.atan2(dy, dx);
  return { side, at: { x: at.x, y: at.y }, direction: directionWord(dx, dy), angle, farSide: far, x: far ? null : p.x, y: far ? null : p.y };
}

// ---- scale ---------------------------------------------------------------------------

const asUnproject = (r) => (Array.isArray(r) ? { lngLat: r, onSurface: true } : r);

// Kilometres per pixel at a screen point, from unprojects `stepPx` apart across
// and down (the tap radius words). onSurface false when any of the four
// pixels is off the disc (the km figure is then not a distance on the sea).
// Returns { km (the larger of the two), kmX, kmY, onSurface }.
export function kmPerPx(px, P, stepPx = 8, earthKm = EARTH_KM) {
  const h = stepPx / 2;
  const a = asUnproject(P.unproject({ x: px.x - h, y: px.y }));
  const b = asUnproject(P.unproject({ x: px.x + h, y: px.y }));
  const c = asUnproject(P.unproject({ x: px.x, y: px.y - h }));
  const d = asUnproject(P.unproject({ x: px.x, y: px.y + h }));
  const kmX = distanceKm(a.lngLat, b.lngLat, earthKm) / stepPx;
  const kmY = distanceKm(c.lngLat, d.lngLat, earthKm) / stepPx;
  return { km: Math.max(kmX, kmY), kmX, kmY, onSurface: a.onSurface && b.onSurface && c.onSurface && d.onSurface };
}

// ---- floors and limits ----------------------------------------------------------------

// The globe floor: the zoom at which the whole disc fits the free rectangle
// less `padPx`, with the camera centred in it (padding = the rect's insets).
// It depends on the centre latitude, because 6.14.0 scales the globe by
// 1 / cos(lat) (a drag north keeps the disc's size by lowering the zoom).
export function globeFloor(lat, size, rect, { padPx = 0, fovDeg = FOV_DEG } = {}) {
  const r = Math.min(rect.w, rect.h) / 2 - padPx;
  if (!(r > 0) || !size || !(size.h > 0)) return null;
  const ctc = (0.5 / Math.tan((fovDeg * D2R) / 2)) * size.h;
  const d = Math.sqrt(1 + (ctc / r) ** 2);
  const radius = ctc / (d - 1);
  const c = Math.cos(Math.min(Math.abs(finite(lat) ? lat : 0), MAX_LAT) * D2R);
  return Math.log2((radius * 2 * PI * c) / TILE);
}

// The centre held inside a box [[west, south], [east, north]] on the 0..360
// axis (the view box crosses 180 there without wrapping). A longitude outside
// goes to the nearer edge round the circle (10 E goes to 70 W, not to 120 E),
// and the answer stays on the world copy of the input.
export function clampToBox(lngLat, box = VIEW_BOX) {
  if (!lngLat || !finite(lngLat[0]) || !finite(lngLat[1])) return lngLat;
  const [[w, s], [e, n]] = box;
  const l = lon360(lngLat[0]);
  let lon = l;
  if (l < w || l > e) {
    const toW = ((w - l) % 360 + 360) % 360;
    const toE = ((l - e) % 360 + 360) % 360;
    lon = toW <= toE ? w : e;
  }
  const lat = Math.min(n, Math.max(s, lngLat[1]));
  return [wrapNear(lon180(lon), lngLat[0]), lat];
}

// The view limit for map.setTransformConstrain: the centre in the box, the zoom
// at or above the floor for the clamped centre's latitude and within the map's
// own limits. floor: a number, or a function lat -> zoom (globeFloor bound to
// the measured size and rect), or null for none.
//   opts: { box = VIEW_BOX, floor = null, minZoom = 0, maxZoom = 22 }
// Returns { center: [lng, lat], zoom }.
export function constrainView(center, zoom, opts = {}) {
  const c = clampToBox(center, opts.box || VIEW_BOX);
  const f = typeof opts.floor === "function" ? opts.floor(c[1]) : opts.floor;
  let z = finite(zoom) ? zoom : 0;
  const lo = Math.max(finite(opts.minZoom) ? opts.minZoom : 0, finite(f) ? f : -Infinity);
  z = Math.max(z, lo);
  z = Math.min(z, finite(opts.maxZoom) ? opts.maxZoom : 22);
  return { center: c, zoom: z };
}

// The lowest globe floor anywhere in a box (the floor falls with latitude), for
// the map's own minZoom while curved, so constrainView has room to apply the
// floor of each latitude. null when the rect has no room.
export function lowestGlobeFloor(box, size, rect, opts = {}) {
  const b = box || VIEW_BOX;
  const lat = Math.min(MAX_LAT, Math.max(Math.abs(b[0][1]), Math.abs(b[1][1])));
  return globeFloor(lat, size, rect, opts);
}

// ---- the page's frames on the globe (lib/mapview.js frames, by search) --------------

// Which maths frames a view: "flat" (lib/mapview.js) on the flat map, or in globe
// mode when the flat frame lands at FLAT_FROM_ZOOM or closer, where the map is
// mercator; else "globe" (the search, which itself uses mercator for any zoom of
// FLAT_FROM_ZOOM or more).
export function frameMaths(globeOn, flatZoom) {
  if (!globeOn) return "flat";
  return finite(flatZoom) && flatZoom >= FLAT_FROM_ZOOM ? "flat" : "globe";
}

const asFreeArea = (free) => (free && free.insets ? free
  : { insets: Object.assign({ top: 0, bottom: 0, left: 0, right: 0 }, free || {}), partial: [] });

// mapview.frameCamera on the globe: the closest camera that shows every point,
// partial overlays (chrome that does not span a side) tried both ways, as a band
// or left over the map when no point lands under it (plus `margin`); at most 4
// tried as bands. The camera's padding is opts.padding (the page's persistent
// padding, free.safe) and its centre the location at that padding's middle.
//   opts: { padPx = 24, maxZoom = 7, minZoom = 0, margin = 12, padding, fovDeg, projectorFor }
// Returns { center, zoom, padding, insets, ignored, kind } or null.
export function globeFrame(points, size, free, opts = {}) {
  const pts = (points || []).filter((p) => p && finite(p[0]) && finite(p[1]));
  if (!pts.length || !size) return null;
  const F = asFreeArea(free);
  const margin = opts.margin === undefined ? 12 : opts.margin;
  const padding = opts.padding || F.safe || F.insets;
  const projectorFor = opts.projectorFor || ((camera, sz) => viewProjector(camera, sz, opts));
  const parts = F.partial || [];
  const tried = parts.slice(0, 4);
  let best = null;
  for (let m = 0; m < (1 << tried.length); m++) {
    const ins = Object.assign({}, F.insets);
    const ignored = parts.slice(4);
    tried.forEach((r, i) => {
      if (m & (1 << i)) {
        const [side, need] = insetFor(r, size);
        ins[side] = Math.max(ins[side], need + 8);
      } else ignored.push(r);
    });
    const fit = fitView(pts, size, freeRect(size, ins), Object.assign({}, opts, { padding, projectorFor, maxZoom: opts.maxZoom === undefined ? 7 : opts.maxZoom }));
    if (!fit || !fit.fits) continue;
    if (best && fit.zoom <= best.zoom + 1e-6) continue;
    const P = projectorFor({ center: fit.center, zoom: fit.zoom, padding }, size);
    const clear = pts.every((p) => {
      const q = P.project(p);
      return ignored.every((r) => !insideRect(q, { x: r.x - margin, y: r.y - margin, w: r.w + 2 * margin, h: r.h + 2 * margin }));
    });
    if (clear) best = { center: fit.center, zoom: fit.zoom, padding: Object.assign({}, padding), insets: ins, ignored, kind: fit.kind };
  }
  return best;
}

// How much zoom the globe's places frame gives up to hold every place inside the
// safe rect (every overlay a band) instead of leaving some under a partial
// overlay's column over empty water (G3b, critic 5a: at 1280 x 800 138 of 217
// places were inside the free rectangle).
export const SAFE_FIT_COST = 0.25;

// mapview.placesFrame on the globe: every place of the filter in the free area;
// the epicentre joins when that costs at most `maxCost` zoom, else a cue names it
// (globeEdgeCue on the safe rect). Same result shape, with the camera's padding.
// Each frame is fitted to the safe rect when that costs at most `safeCost` zoom
// against the frame that may leave points beside a partial overlay; when it costs
// more, that other frame `safeCost` further out.
//   opts: { domain, maxCost = 0.5, safeCost = SAFE_FIT_COST, hold ([[lng, lat]], the
//           official zones' bounds), holdFloor (zoom), padding, ...globeFrame opts }
export function globePlacesFrame(views, epicentre, size, free, opts = {}) {
  const F = asFreeArea(free);
  const maxCost = opts.maxCost === undefined ? EPICENTRE_MAX_COST : opts.maxCost;
  const safeCost = opts.safeCost === undefined ? SAFE_FIT_COST : opts.safeCost;
  const pts = (views || []).filter((v) => v && finite(v.lon) && finite(v.lat)).map((v) => [v.lon, v.lat]);
  const hold = (opts.hold || []).filter((p) => p && finite(p[0]) && finite(p[1]));
  const epi = epicentre && finite(epicentre[0]) && finite(epicentre[1]) ? epicentre : null;
  const projectorFor = opts.projectorFor || ((camera, sz) => viewProjector(camera, sz, opts));
  const fit = (points) => {
    const loose = globeFrame(points, size, F, opts);
    if (!loose || !(safeCost > 0) || !(F.partial && F.partial.length) || !F.safe) return loose;
    const strict = globeFrame(points, size, { insets: Object.assign({}, F.safe), partial: [] }, opts);
    if (!strict) return loose;
    if (strict.zoom >= loose.zoom - safeCost - 1e-9) return strict;
    // Too dear: the other frame, `safeCost` further out about its own centre (the
    // principal point is in the safe rect, so a place inside stays inside).
    return Object.assign({}, loose, { zoom: loose.zoom - safeCost });
  };
  const safeRect = F.safeRect || freeRect(size, F.safe || F.insets);
  let placesOnly = null;
  const result = (camera, includes, cost, reason) => {
    const cue = camera && epi && !includes ? globeEdgeCue(epi, projectorFor(camera, size), safeRect) : null;
    const cam = camera ? { center: camera.center, zoom: camera.zoom, padding: camera.padding } : null;
    return { camera: cam, insets: camera ? camera.insets : null, includesEpicentre: !!(camera && epi && !cue), costZoom: cost, cue,
      placed: pts.length, reason, placesOnly: placesOnly ? { center: placesOnly.center, zoom: placesOnly.zoom, padding: placesOnly.padding } : null };
  };
  if (!pts.length) {
    const box = boxPoints(opts.domain || FALLBACK_DOMAIN);
    return result(fit(epi ? box.concat([epi]) : box), !!epi, null, "no places with a position in this filter");
  }
  let camP = fit(pts);
  // The official alert zones in effect (opts.hold, their bounds' corners) join the
  // places while the frame stays at or above opts.holdFloor (the page: its flat
  // opening zoom less SAFE_FIT_COST), else the frame stops there, further out about
  // its own centre, and the zones that still do not fit stay partly outside
  // (G3b round 2, critic: at 390 the California zones touched the canvas edge).
  let base = pts;
  let capped = false;
  if (camP && hold.length) {
    const camH = fit(pts.concat(hold));
    const limit = finite(opts.holdFloor) ? Math.min(opts.holdFloor, camP.zoom) : camP.zoom - safeCost;
    if (camH && camH.zoom >= limit - 1e-9) { camP = camH; base = pts.concat(hold); } else if (limit < camP.zoom) {
      camP = Object.assign({}, camP, { zoom: limit });
      capped = true;
    }
  }
  placesOnly = camP;
  if (!epi || !camP) return result(camP, false, null, camP ? null : "the free area is too small");
  let camE = fit(base.concat([epi]));
  if (camE && capped) camE = Object.assign({}, camE, { zoom: Math.min(camE.zoom, camP.zoom) });
  const cost = camE ? Math.max(0, camP.zoom - camE.zoom) : Infinity;
  if (camE && cost <= maxCost + 1e-9) return result(camE, true, cost, null);
  return result(camP, false, finite(cost) ? cost : null, null);
}

// mapview.basinFrame on the globe: the whole modelled area in the part of the map
// no chrome covers, less `padPx`; never below the floor of its centre's latitude;
// its centre held where the view limit holds it (clampToBox on opts.box). `fits`
// lists the epicentres inside the framed view by the cue's own test.
//   opts: { padPx = 24, maxZoom = 7, box, floor (lat -> zoom), padding, projectorFor,
//           discMargin (none: off) }
// Returns { camera: { center, zoom, padding } | null, fits }.
export function globeBasinFrame(domain, size, free, epicentres, opts = {}) {
  const d = domain || FALLBACK_DOMAIN;
  const F = asFreeArea(free);
  const ins = F.safe || F.insets;
  const rect = freeRect(size, ins);
  const padding = opts.padding || ins;
  const projectorFor = opts.projectorFor || ((camera, sz) => viewProjector(camera, sz, opts));
  const fit = fitView(boxPoints(d), size, rect, { padPx: opts.padPx === undefined ? 24 : opts.padPx, maxZoom: opts.maxZoom === undefined ? 7 : opts.maxZoom,
    minZoom: -2, padding, projectorFor });
  if (!fit) return { camera: null, fits: [] };
  const center = clampToBox(fit.center, opts.box || d);
  const f = typeof opts.floor === "function" ? opts.floor(center[1]) : null;
  const camera = { center, zoom: finite(f) ? Math.max(fit.zoom, f) : fit.zoom, padding: Object.assign({}, padding) };
  // With opts.discMargin (the page passes 8 on the phone's touch layout): the whole
  // disc on the canvas, that many px in from every edge (G3b, critic 4a: at 390 px the
  // disc was wider than the canvas and read as a lens), else the globe floor, where
  // the whole disc fits the safe rect. Only ever lower. Off by default: the desktop
  // Basin keeps its closer frame, with the disc's edge past the canvas.
  const m = opts.discMargin;
  const disc = finite(m) ? projectorFor(camera, size).disc : null;
  if (disc && (disc.x - disc.r < m || disc.y - disc.r < m || disc.x + disc.r > size.w - m || disc.y + disc.r > size.h - m)) {
    const lo = finite(f) ? f : globeFloor(center[1], size, rect);
    if (finite(lo) && lo < camera.zoom) camera.zoom = lo;
  }
  const P = projectorFor(camera, size);
  const fits = [];
  (epicentres || []).forEach((p, i) => {
    const ll = Array.isArray(p) ? p : p ? [p.lon, p.lat] : null;
    if (ll && finite(ll[0]) && finite(ll[1]) && globeEdgeCue(ll, P, rect) === null) fits.push(i);
  });
  return { camera, fits };
}

// The tap radius words on the globe: the km a touch reaches (`reachPx`) at the
// tapped pixel, from unprojects there, held to 2..300 km as lib/ui.js
// tapRadiusKm holds its answer. null off the disc (the caller keeps the flat words).
export function tapRadiusOnGlobe(px, P, reachPx = 56) {
  const k = kmPerPx(px, P);
  if (!k.onSurface || !finite(k.km)) return null;
  return Math.min(300, Math.max(2, k.km * reachPx));
}

// The epicentre cue and the phone's Globe cell (g2-critic-2 CHANGES 2). On the phone
// row the cell hangs under the row's right end, out of the row's flow, so the free
// area (and with it the map's padding) does not know it, and a cue on the safe rect's
// top or right edge can sit under it (44 x 24 px at 320 px wide). The rect the cue is
// laid out in (lib/mapview.js layoutCues) is cut back from the cell before the layout,
// so the layout's own mark test sees the final place (review round 1): on the left or
// right edge the strip starts `gap` px (the row's cell gap) below the cell, or ends
// above it; on the top or bottom edge it stops `gap` px short of the cell's side. A
// strip that would no longer hold the cue is left whole. Nothing else moves; the
// padding is untouched.
//   rect: the safe rect; side: the cue's edge; box: { w, h }; cell: { x, y, w, h } in
//   the map's pixels (null or empty: no cell). Returns a rect (rect itself when unchanged).
export function cueRectClearOfCell(rect, side, box, cell, gap = 4) {
  if (!rect || !box || !cell || !(cell.w > 0) || !(cell.h > 0)) return rect;
  const vertical = side === "left" || side === "right";
  const sx = side === "right" ? rect.x + rect.w - box.w : rect.x;
  const sy = side === "bottom" ? rect.y + rect.h - box.h : rect.y;
  // The strip the cue can take along its edge.
  const strip = vertical ? { x: sx, y: rect.y, w: box.w, h: rect.h } : { x: rect.x, y: sy, w: rect.w, h: box.h };
  const meets = strip.x < cell.x + cell.w && strip.x + strip.w > cell.x && strip.y < cell.y + cell.h && strip.y + strip.h > cell.y;
  if (!meets) return rect;
  let out;
  if (vertical) {
    const below = cell.y + cell.h / 2 < rect.y + rect.h / 2;
    const top = below ? Math.max(rect.y, cell.y + cell.h + gap) : rect.y;
    const bottom = below ? rect.y + rect.h : Math.min(rect.y + rect.h, cell.y - gap);
    out = { x: rect.x, y: top, w: rect.w, h: bottom - top };
    if (out.h < box.h) return rect;
  } else {
    const before = cell.x + cell.w / 2 > rect.x + rect.w / 2;
    const left = before ? rect.x : Math.max(rect.x, cell.x + cell.w + gap);
    const right = before ? Math.min(rect.x + rect.w, cell.x - gap) : rect.x + rect.w;
    out = { x: left, y: rect.y, w: right - left, h: rect.h };
    if (out.w < box.w) return rect;
  }
  return out;
}

// The cue's place with the cell in mind: `place(rect)` is the page's layout
// (layoutCues on the marks, returning the top-left { x, y }). A place clear of the
// cell is kept exactly (so wherever the cue never meets the cell, 360 px and wider
// as measured, nothing changes); one that meets it is laid out again in
// cueRectClearOfCell's rect, so the mark test runs on the final place.
export function placeCueClearOfCell(place, rect, side, box, cell, gap = 4) {
  const at = place(rect);
  if (!at || !box || !cell || !(cell.w > 0) || !(cell.h > 0)) return at;
  const meets = at.x < cell.x + cell.w && at.x + box.w > cell.x && at.y < cell.y + cell.h && at.y + box.h > cell.y;
  if (!meets) return at;
  const cut = cueRectClearOfCell(rect, side, box, cell, gap);
  return cut === rect ? at : place(cut);
}

// ---- the switch and the fallback (the option and the words are in lib/data.js) -------

// The switch and the fallback as one state machine.
//   state: { offered, mode: "globe" | "flat", rebuilding }
//   event: { type: "switch", zoom } | { type: "contextlost" } | { type: "projection-failed" }
// Returns { mode, rebuild (the map is rebuilt flat), say (the map's live
// region), note (shown on the map and said once), pressed (the switch's
// aria-pressed) }. A loss while flat changes nothing (the page has always been
// that way); a loss while the globe is on rebuilds the map flat. A failed
// projection change rebuilds flat in either direction: turning the globe off
// can fail too, and the page must never keep flat maths on a curved map.
export function mapModeStep(state, event) {
  const s = state || {};
  const mode = s.mode === "globe" ? "globe" : "flat";
  const same = { mode, rebuild: false, say: null, note: null, pressed: mode === "globe" };
  const e = event || {};
  if (e.type === "switch") {
    if (!s.offered || s.rebuilding) return same;
    if (mode === "globe") return { mode: "flat", rebuild: false, say: MAP_MODE_WORDS.flat, note: null, pressed: false };
    const later = finite(e.zoom) && e.zoom >= FLAT_FROM_ZOOM;
    return { mode: "globe", rebuild: false, say: later ? MAP_MODE_WORDS.globeLater : MAP_MODE_WORDS.globe, note: null, pressed: true };
  }
  if (s.rebuilding) return same;
  if (e.type === "contextlost" && mode === "globe") return { mode: "flat", rebuild: true, say: null, note: MAP_MODE_WORDS.lost, pressed: false };
  if (e.type === "projection-failed") {
    return { mode: "flat", rebuild: true, say: null, note: mode === "globe" ? MAP_MODE_WORDS.failed : MAP_MODE_WORDS.failedOff, pressed: false };
  }
  return same;
}

// The globe on the page: the curved state, the projector of the camera on
// screen, the projection, the switch, the fallback rebuild and the far side,
// written against what the page hands in, so node can drive it with a fake map.
//   h: {
//     S                      the page's state (web/embed.js S: map, mapReady, mapMode,
//                            globeOffered, rebuilding, projSpec, applied, popup,
//                            epiMarker, epiLabelMarker, mapAbort, timers ...)
//     win, doc               setTimeout and clearTimeout; activeElement
//     elMap, globeBtn        the map's container (emptied on a rebuild); the switch
//     mapSize()              { w, h } of the map
//     camNow()               the page's camera (frameState form)
//     startMap(resume, reframe)  a new map, flat, at { center, zoom, padding };
//                            reframe: the opening view was on screen, frame it again
//     closePopup(), hideMapChrome(), showNote(text), clearNote(), say(text),
//     applyViewLimit(), openingView(animate), updateEpiCue(), syncResetState(),
//     renderLegend(), placeEpiPlate()
//   }
export function globeController(h) {
  const S = h.S;

  // Curved now: the globe is on and the map is below FLAT_FROM_ZOOM (the step projection).
  const curvedNow = () => S.mapMode === "globe" && !!S.mapReady && !!S.map && S.map.getZoom() < FLAT_FROM_ZOOM;

  // The opening view is on screen: the camera, in the form the current mode gives it
  // (h.camNow), matches S.applied, made in that same form. Asked before a mode change.
  let openingHint = null; // the switch's answer while its projection change runs
  let reframe = false; // the next rebuild frames the opening view again
  function openingOnScreen() {
    try { return !!S.applied && !!S.map && frameState(h.camNow(), S.applied); } catch (err) { return false; }
  }

  // map.project and map.unproject with the hemisphere test from the camera
  // (map.project gives a far-side point a pixel on the face).
  function projNow() {
    const map = S.map;
    const c = map.getCenter();
    const p = map.getPadding();
    return liveProjector({
      project: (ll) => map.project(ll),
      unproject: (px) => { const q = map.unproject([px.x, px.y]); return [q.lng, q.lat]; },
      camera: { center: [c.lng, c.lat], zoom: map.getZoom(), padding: { top: p.top, bottom: p.bottom, left: p.left, right: p.right },
        pitch: map.getPitch(), bearing: map.getBearing() },
      size: h.mapSize()
    });
  }

  // A test for "is this point on the side of the globe the reader sees": always
  // true on the flat map. Every pick, hover and cross candidate goes through it.
  function nearSide() {
    const P = curvedNow() ? projNow() : null;
    return (ll) => !P || P.project(ll).visible;
  }

  function syncButton() {
    if (h.globeBtn) h.globeBtn.setAttribute("aria-pressed", S.mapMode === "globe" ? "true" : "false");
  }

  // Set the projection the mode asks for (projectionSteps: a string type after
  // an array form needs mercator first) and the sky with no atmosphere rim. The
  // flat map's hold at the top of the world is off while the globe is on. A
  // change that throws rebuilds the map flat; returns false then.
  function applyMode() {
    if (!S.mapReady || !S.map) return true;
    const want = projectionSpec(S.mapMode === "globe");
    try {
      for (const step of projectionSteps(S.projSpec, want)) S.map.setProjection(step);
      if (S.mapMode === "globe") S.map.setSky(skyOff());
    } catch (err) {
      trouble("projection-failed");
      return false;
    }
    S.projSpec = want;
    S.holdWorldEdge = S.mapMode !== "globe";
    S.globeFitMemo = null;
    return true;
  }

  // The switch. Never animated (setProjection is instant in 6.14.0, P4). The
  // opening view, while it is still on screen below FLAT_FROM_ZOOM, is framed again for
  // the new map (decided before the mode changes); a closer view is kept.
  function toggle() {
    if (!S.mapReady || !S.map) return;
    const zoom = S.map.getZoom();
    const step = mapModeStep({ offered: S.globeOffered, mode: S.mapMode, rebuilding: S.rebuilding }, { type: "switch", zoom });
    if (step.mode === S.mapMode) return;
    const opening = openingOnScreen();
    S.mapMode = step.mode;
    h.clearNote();
    syncButton();
    // A projection change that throws rebuilds the map (trouble); the answer above, in
    // the form the old mode made S.applied, goes with it.
    openingHint = opening;
    let changed;
    try { changed = applyMode(); } finally { openingHint = null; }
    if (!changed) return;
    h.applyViewLimit();
    S.map.jumpTo({ center: S.map.getCenter(), zoom: S.map.getZoom() });
    if (opening && zoom < FLAT_FROM_ZOOM) h.openingView(false);
    else { h.updateEpiCue(); h.syncResetState(); }
    syncSide();
    syncCurvedKey();
    h.say(step.say);
  }

  // A lost GL context or a failed projection change (mapModeStep). The map is
  // rebuilt flat at once (the browser may never restore the context, and the
  // restored style would be curved again, P4), the switch reads off and the note
  // says what happened.
  function trouble(type) {
    if (S.destroyed) return;
    const step = mapModeStep({ offered: S.globeOffered, mode: S.mapMode, rebuilding: S.rebuilding }, { type });
    if (!step.rebuild) return;
    // Below FLAT_FROM_ZOOM the opening view was framed in the old mode's form (the globe's
    // padded centre), which the flat map's camNow never matches: if it was on screen,
    // the rebuilt map frames it again (as the switch does), so Reset reads Basin and a
    // later switch still knows the opening view. Decided before the mode changes.
    let zoom = null;
    try { zoom = S.map ? S.map.getZoom() : null; } catch (err) { zoom = null; }
    reframe = finite(zoom) && zoom < FLAT_FROM_ZOOM && (openingHint !== null ? openingHint : openingOnScreen());
    S.mapMode = step.mode;
    syncButton();
    h.showNote(step.note);
    h.win.setTimeout(rebuild, 0);
  }

  // Throw the map away and start a flat one in the same place with the same data.
  // Its listeners go with it (S.mapAbort); every cache of what it held is
  // cleared, so the new map's first updateMapData sets it all again (building
  // outlines and hazard tiles too: an add in flight on the old map gives up, by
  // its generation, S.mapGen). Focus that was on the map or in a popup goes to
  // the switch, which now reads off. Returns startMap's promise.
  function rebuild() {
    if (S.destroyed || S.rebuilding || !S.map) return Promise.resolve();
    S.rebuilding = true;
    const old = S.map;
    let resume = null;
    try {
      const c = old.getCenter();
      const p = old.getPadding();
      resume = { center: [c.lng, c.lat], zoom: old.getZoom(), padding: { top: p.top, bottom: p.bottom, left: p.left, right: p.right } };
    } catch (err) { resume = null; }
    const active = h.doc.activeElement;
    const hadFocus = !!active && h.elMap.contains(active);
    h.closePopup();
    for (const k of ["epiMarker", "epiLabelMarker"]) {
      if (S[k]) { try { S[k].remove(); } catch (err) { /* gone with the map */ } S[k] = null; }
    }
    for (const t of [S.clickTimer, S.revealTimer]) if (t) h.win.clearTimeout(t);
    if (S.mapAbort) S.mapAbort.abort();
    Object.assign(S, {
      map: null, mapReady: false, constrained: false, setFor: {}, depthIds: [], depthKey: null, fadePainted: false, frontPainted: null,
      lastFront: null, lastNowFront: null, hover: null, hoverKey: null, hoverFrom: null, hoverState: null, roOn: false, readoutText: "",
      epiKey: null, epiCueKey: "", tilted: false, padPending: false, cross: false, projSpec: null, holdWorldEdge: true, curvedKey: null,
      globeFloorAt: null, globeFitMemo: null, clickTimer: null, revealTimer: null, epiFar: false,
      buildingsAdding: false, hazardTilesAdding: false, mapGen: (S.mapGen || 0) + 1
    });
    h.hideMapChrome();
    try { old.remove(); } catch (err) { /* the context is lost already */ }
    while (h.elMap.firstChild) h.elMap.removeChild(h.elMap.firstChild);
    if (hadFocus && h.globeBtn && !h.globeBtn.hidden) h.globeBtn.focus({ preventScroll: true });
    const again = reframe;
    reframe = false;
    return Promise.resolve(h.startMap(resume, again)).finally(() => { S.rebuilding = false; });
  }

  // While the globe turns: the epicentre's cross and an open popup are hidden
  // when their point is on the far side (never by MapLibre's opacity options: a
  // far-side popup is drawn on the face at full strength, P1 probe b). The plate
  // keeps its one writer, the page's placeEpiPlate, asked again when the side
  // changes.
  function syncSide() {
    if (!S.mapReady || !S.map) return;
    const near = nearSide();
    const show = (el, on) => {
      if (!el) return;
      if (on && el.style.visibility === "hidden") el.style.visibility = "";
      else if (!on && el.style.visibility !== "hidden") el.style.visibility = "hidden";
    };
    if (S.epiMarker) {
      const ll = S.epiMarker.getLngLat();
      const hide = !near([ll.lng, ll.lat]);
      show(S.epiMarker.getElement(), !hide);
      if (hide !== S.epiFar) { S.epiFar = hide; h.placeEpiPlate(); }
    }
    if (S.popup) {
      const ll = S.popup.getLngLat();
      show(S.popup.getElement(), near([ll.lng, ll.lat]));
    }
  }

  // The Key's far-north sentence follows the curved state, which changes at FLAT_FROM_ZOOM.
  function syncCurvedKey() {
    const c = curvedNow();
    if (c === S.curvedKey) return;
    S.curvedKey = c;
    h.renderLegend();
  }

  return { curvedNow, projNow, nearSide, syncButton, applyMode, toggle, trouble, rebuild, syncSide, syncCurvedKey };
}
