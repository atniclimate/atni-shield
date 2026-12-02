// Picking the wavefront line for a time, and longitude helpers for a map
// whose data spans the antimeridian.

import { parseTime } from "./time.js";

// Summary of the isochrone FeatureCollection: the sorted minute values that
// have a line, the step, and the last minute.
export function isochroneIndex(collection) {
  const features = collection && Array.isArray(collection.features) ? collection.features : [];
  const set = new Set();
  const major = new Set();
  for (const f of features) {
    const m = f && f.properties ? f.properties.minutes : null;
    if (typeof m === "number" && Number.isFinite(m)) {
      set.add(m);
      if (f.properties.major === true) major.add(m);
    }
  }
  const minutes = Array.from(set).sort((a, b) => a - b);
  let step = null;
  for (let i = 1; i < minutes.length; i++) {
    const d = minutes[i] - minutes[i - 1];
    if (step === null || d < step) step = d;
  }
  return {
    minutes,
    major: Array.from(major).sort((a, b) => a - b),
    step: step === null ? 5 : step,
    first: minutes.length ? minutes[0] : null,
    last: minutes.length ? minutes[minutes.length - 1] : null
  };
}

// The line to draw as the wavefront at `t` minutes after origin: the latest
// line at or before t. null before the first line or with no lines at all.
// Past the last line there is nothing more to draw, so null again (the front
// has left the modelled area) and `beyond` says why.
export function frontAt(index, t) {
  if (!index || !index.minutes.length || t === null || t === undefined || !Number.isFinite(t)) {
    return { minutes: null, beyond: false, before: false };
  }
  if (t < index.first) return { minutes: null, beyond: false, before: true };
  if (t >= index.last + index.step) return { minutes: null, beyond: true, before: false };
  let lo = 0;
  let hi = index.minutes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.minutes[mid] <= t) lo = mid; else hi = mid - 1;
  }
  return { minutes: index.minutes[lo], beyond: false, before: false };
}

// Minutes after origin for "now". null when either time is missing.
export function nowMinutes(originValue, nowMs) {
  const o = parseTime(originValue);
  if (o === null || nowMs === null || nowMs === undefined || !Number.isFinite(nowMs)) return null;
  return (nowMs - o) / 60000;
}

// Where the now marker sits on a slider from 0 to max minutes.
export function nowMarker(nowMin, maxMinutes) {
  if (nowMin === null || !Number.isFinite(nowMin) || !Number.isFinite(maxMinutes) || maxMinutes <= 0) {
    return { visible: false, fraction: null, where: "unknown" };
  }
  if (nowMin < 0) return { visible: false, fraction: 0, where: "before_origin" };
  if (nowMin > maxMinutes) return { visible: false, fraction: 1, where: "after_end" };
  return { visible: true, fraction: nowMin / maxMinutes, where: "inside" };
}

// Snap a slider value to the step and keep it inside 0..max.
export function clampMinutes(t, maxMinutes, step = 5) {
  if (!Number.isFinite(t)) return 0;
  const snapped = Math.round(t / step) * step;
  return Math.min(Math.max(snapped, 0), maxMinutes);
}

// The slider value for "now": the last step at or before now, inside 0..max.
// Rounded down, never to the nearest step, so the page does not draw the
// front, or mark a place as passed, a few minutes before its modelled time.
export function nowStep(nowMin, maxMinutes, step = 5) {
  if (nowMin === null || nowMin === undefined || !Number.isFinite(nowMin)) return 0;
  const s = Number.isFinite(step) && step > 0 ? step : 5;
  const floored = Math.floor(nowMin / s) * s;
  return Math.min(Math.max(floored, 0), Number.isFinite(maxMinutes) ? maxMinutes : 0);
}

// Longitude on a continuous 0..360 axis, so a set of points either side of
// 180 has a sensible extent.
export function lon360(lon) {
  let l = lon % 360;
  if (l < 0) l += 360;
  return l;
}

// Bounding box [[west, south], [east, north]] of [lon, lat] points on the
// 0..360 axis. For this basin (160 E to 115 W) that axis never wraps.
export function bounds360(points) {
  let w = Infinity;
  let e = -Infinity;
  let s = Infinity;
  let n = -Infinity;
  for (const p of points) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const l = lon360(p[0]);
    if (l < w) w = l;
    if (l > e) e = l;
    if (p[1] < s) s = p[1];
    if (p[1] > n) n = p[1];
  }
  if (!Number.isFinite(w)) return null;
  return [[w, s], [e, n]];
}

// Every [lon, lat] position in a GeoJSON FeatureCollection.
export function collectionPoints(collection) {
  const out = [];
  const walk = (c) => {
    if (!Array.isArray(c) || !c.length) return;
    if (typeof c[0] === "number") out.push(c);
    else for (const x of c) walk(x);
  };
  const features = collection && Array.isArray(collection.features) ? collection.features : [];
  for (const f of features) if (f && f.geometry) walk(f.geometry.coordinates);
  return out;
}

// The box the basemap land was clipped to, on the 0..360 axis, or null when
// the land covers (nearly) every longitude and there is no edge to hide.
export function landClipBox(landCollection) {
  const box = bounds360(collectionPoints(landCollection));
  if (!box) return null;
  if (box[1][0] - box[0][0] > 300) return null;
  return box;
}

// A box [[west, south], [east, north]] read from a payload ("home", "view" in the
// basemap), on the 0..360 axis with west < east, or null when it is not one. A box
// that crosses 0 (east over 360) is refused: the view limit and insideBox read
// longitudes on the 0..360 axis and cannot hold it.
export function payloadBox(value) {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [a, b] = value;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return null;
  const [w, s] = a;
  const [e, n] = b;
  if (![w, s, e, n].every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  if (!(w >= 0 && w < e && e <= 360)) return null;
  if (!(s >= -90 && s < n && n <= 90)) return null;
  return [[w, s], [e, n]];
}

// True when [lon, lat] (either longitude axis) lies inside a 0..360 box, edges included.
export function insideBox(box, lon, lat) {
  if (!box || !Number.isFinite(lon) || !Number.isFinite(lat)) return false;
  const l = lon360(lon);
  return l >= box[0][0] && l <= box[1][0] && lat >= box[0][1] && lat <= box[1][1];
}

// Grow a box so a single point or a tight cluster still gives a usable view.
export function padBounds(box, minSpanDeg = 1.5, padShare = 0.12) {
  if (!box) return null;
  let [[w, s], [e, n]] = box;
  const dx = Math.max(e - w, minSpanDeg);
  const dy = Math.max(n - s, minSpanDeg * 0.6);
  const cx = (w + e) / 2;
  const cy = (s + n) / 2;
  w = cx - dx / 2 - dx * padShare;
  e = cx + dx / 2 + dx * padShare;
  s = Math.max(cy - dy / 2 - dy * padShare, -80);
  n = Math.min(cy + dy / 2 + dy * padShare, 84);
  return [[w, s], [e, n]];
}
