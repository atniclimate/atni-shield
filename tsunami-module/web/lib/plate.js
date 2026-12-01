// The earthquake's cross and its name plate (slice I3, R4 and R7's words).
// Pure: no DOM, no map, no clock. web/embed.js measures the plate and the map
// and asks here how big the cross is, what the plate says and which side of
// the cross it sits on.
// Rule 2: the plate names the earthquake record (magnitude, origin clock),
// never a model value.
// Rule 3: a magnitude that is missing or not a number is "Magnitude not
// reported" on the plate and the smallest cross; the origin clock is the
// record's (lib/marks.js epicentreLabel), never the device's.

import { NOT_REPORTED, isNumber } from "./format.js";
import { epicentreLabel } from "./marks.js";

// The cross's drawn size in px for each size class (tsunami.css section 11:
// "s" and "nr" 14, "m" 18, "l" 24) and the room between the cross and the
// plate (--tsu-edge-gap, 8 px). The plate's near edge sits plateGap(size) px
// from the cross's centre: half the cross plus that room.
export const CROSS_PX = Object.freeze({ s: 14, nr: 14, m: 18, l: 24 });
export const PLATE_EDGE_GAP = 8;

export const NO_MODEL_LINES = ", no model lines";
const MAGNITUDE_NOT_REPORTED = "Magnitude " + NOT_REPORTED;

const finite = (v) => typeof v === "number" && Number.isFinite(v);

// The cross's size class from the record's magnitude (state.event.magnitude),
// read as printed: rounded to one decimal with toFixed(1), as lib/status.js
// eventView prints it, so the cross and the words never disagree.
//   under 7.1 "s"; 7.1 to 7.8 "m"; 7.9 and above "l";
//   not a finite number "nr" (drawn as "s"; eventView prints "Magnitude not
//   reported" for exactly the same values).
export function crossSize(magnitude) {
  if (!isNumber(magnitude)) return "nr";
  const tenths = Math.round(Number(magnitude.toFixed(1)) * 10);
  if (tenths < 71) return "s";
  if (tenths <= 78) return "m";
  return "l";
}

// Half the cross plus the edge gap: 15 for "s" and "nr", 17 for "m", 20 for
// "l". Any other value is taken as "nr".
export function plateGap(size) {
  const px = Object.prototype.hasOwnProperty.call(CROSS_PX, size) ? CROSS_PX[size] : CROSS_PX.nr;
  return px / 2 + PLATE_EDGE_GAP;
}

// The magnitude as the phone plate prints it, without its type: "M 7.4". null
// when there is no earthquake or its magnitude is not reported (the plate then
// says "Magnitude not reported"). `ev` is lib/status.js eventView(state).
export function plateMagnitude(ev) {
  const m = ev ? /^M [^ ]+(?= \(|$)/.exec(typeof ev.magnitudeText === "string" ? ev.magnitudeText : "") : null;
  return m ? m[0] : null;
}

// The plate's words. `ev` is lib/status.js eventView(state).
//   short (phones): plateMagnitude(ev), "M 7.4", or "Magnitude not
//     reported"; no origin time.
//   long (from 48rem): lib/marks.js epicentreLabel(ev) unchanged,
//     "M 7.4 (mww), origin 03:07 UTC".
// Both end ", no model lines" when `modelled` is false (noModelView(state):
// the model did not run for this earthquake). Left out, the earthquake is
// taken as modelled and nothing is added. null when there is no earthquake.
export function plateWords(ev, { modelled = true } = {}) {
  if (!ev) return null;
  const tail = modelled === false ? NO_MODEL_LINES : "";
  return { short: (plateMagnitude(ev) || MAGNITUDE_NOT_REPORTED) + tail, long: epicentreLabel(ev) + tail };
}

// Does the box { x, y, w, h } cover the disc { x, y, r }? A disc with no
// radius is a point, covered when it lies inside the box. Touching is not
// covering. A disc with no position covers nothing.
function coversDisc(b, d) {
  if (!d || !finite(d.x) || !finite(d.y)) return false;
  const r = finite(d.r) && d.r > 0 ? d.r : 0;
  if (r === 0) return d.x > b.x && d.x < b.x + b.w && d.y > b.y && d.y < b.y + b.h;
  const nx = Math.min(Math.max(d.x, b.x), b.x + b.w);
  const ny = Math.min(Math.max(d.y, b.y), b.y + b.h);
  return (d.x - nx) * (d.x - nx) + (d.y - ny) * (d.y - ny) < r * r;
}

const EPS = 1e-6;
const insideRect = (b, r) => b.x >= r.x - EPS && b.y >= r.y - EPS && b.x + b.w <= r.x + r.w + EPS && b.y + b.h <= r.y + r.h + EPS;

const SIDES = ["right", "left", "below", "above"];

// Which side of the cross the plate takes, and the label marker's offset.
//   p     the cross on screen { x, y } (map pixels)
//   box   the plate's measured size { w, h }
//   rect  the free area { x, y, w, h } (S.free.safeRect)
//   avoid discs the plate must not cover [{ x, y, r }] (places at watch or
//         higher in view, the selected place)
//   gap   px from the cross's centre to the plate's near edge (plateGap)
// Tries right, left, below, above; the first side whose whole plate lies
// inside rect and covers no avoid disc wins. Returns { side, offset: [dx, dy] }
// with the offset of the plate's CENTRE from the cross, for a Marker made with
// anchor "center": right [g + w/2, 0]; left [-(g + w/2), 0]; below
// [0, g + h/2]; above [0, -(g + h/2)]. null when no side has room (the plate
// is hidden) or an input is not usable.
export function plateSide(p, box, rect, avoid, gap) {
  if (!p || !finite(p.x) || !finite(p.y)) return null;
  if (!box || !finite(box.w) || !finite(box.h) || box.w < 0 || box.h < 0) return null;
  if (!rect || !finite(rect.x) || !finite(rect.y) || !finite(rect.w) || !finite(rect.h)) return null;
  const g = finite(gap) && gap >= 0 ? gap : plateGap("nr");
  const { w, h } = box;
  const discs = Array.isArray(avoid) ? avoid : [];
  for (const side of SIDES) {
    const offset = side === "right" ? [g + w / 2, 0]
      : side === "left" ? [-(g + w / 2), 0]
        : side === "below" ? [0, g + h / 2]
          : [0, -(g + h / 2)];
    const b = { x: p.x + offset[0] - w / 2, y: p.y + offset[1] - h / 2, w, h };
    if (!insideRect(b, rect)) continue;
    if (discs.some((d) => coversDisc(b, d))) continue;
    return { side, offset };
  }
  return null;
}
