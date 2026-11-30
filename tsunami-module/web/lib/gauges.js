// Tide gauges and DART buoys: pure view builders for the gauge section, the
// place card's nearest-gauge line and the gauge popup (design decision D).
//
// No DOM, no fetch, no storage, no clock of its own: the caller passes the
// clock (time.js makeClock) and the time it means. Every value comes from the
// observations or state payload as sent. A missing value is said in words.
// Nothing here decides whether a tsunami has reached a gauge: the page shows
// the readings, the warning center's own words first, and neutral counted facts.
// There is no model value in the section; the one model statement (the place
// card line) names the window with the UNOFFICIAL label beside it and leaves
// the window's numbers and method to the card around it (see nearestGaugeLine).
//
// Times inside a trace are minutes after the earthquake origin (floats), worked
// out once per data build, so a pointer read never parses a date.

import { UNOFFICIAL_LABEL, levelLong, levelRank } from "./levels.js";
import { NOT_REPORTED, parseTime } from "./time.js";
import { haversineKm } from "./tracking.js";
import { regionLabel } from "./sites.js";
import { officialTopLevel } from "./status.js";

export const GAUGE_LADDER = [0.25, 0.5, 1, 2, 5, 10];
export const DART_LADDER = [0.05, 0.1, 0.25, 0.5, 1, 2, 5];
export const NEAR_GAUGE_KM = 25;
export const PRE_QUAKE_MIN = 60;
// A change larger than this from one reading to the next is counted (never
// judged) for a record that leaves the shared scale.
export const BIG_STEP_M = 1;
// A run of identical readings beyond the scale is counted from this length.
export const REPEAT_RUN = 3;
export const FLAT_LINE = "A flat line is not an all-clear.";
export const DO_NOT_WAIT = "Do not wait for a gauge reading";

const MIN = 60000;
const STATE_ORDER = ["AK", "BC", "WA", "OR", "CA"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function pad2(n) { return n < 10 ? "0" + n : String(n); }
function str(v) { return v === null || v === undefined ? "" : String(v); }

// ---- words for times, spans and values -------------------------------------

// "08:03 UTC"; "06:59:45 UTC" when the record carries seconds; the day is added
// when it differs from refMs ("Nov 29 16:00 UTC").
export function utcClock(ms, refMs) {
  if (!isNum(ms)) return NOT_REPORTED;
  const d = new Date(ms);
  let s = pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  if (d.getUTCSeconds()) s += ":" + pad2(d.getUTCSeconds());
  if (isNum(refMs)) {
    const r = new Date(refMs);
    if (r.getUTCDate() !== d.getUTCDate() || r.getUTCMonth() !== d.getUTCMonth()) {
      s = MONTHS[d.getUTCMonth()] + " " + d.getUTCDate() + " " + s;
    }
  }
  return s + " UTC";
}

// "08:03" for axis labels (the axis says UTC once).
export function hhmm(ms) {
  if (!isNum(ms)) return NOT_REPORTED;
  const d = new Date(ms);
  return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
}

// Whole minutes, rounded down: "27 min", "1 h 05 min".
export function spanWords(minutes) {
  if (!isNum(minutes)) return NOT_REPORTED;
  const m = Math.floor(Math.abs(minutes));
  if (m < 60) return m + " min";
  return Math.floor(m / 60) + " h " + pad2(m % 60) + " min";
}

// Relative to the earthquake: "2 h 32 min after the earthquake", "27 min before the earthquake".
export function quakeWords(min) {
  if (!isNum(min)) return NOT_REPORTED;
  if (Math.abs(min) < 1) return "at the earthquake";
  return spanWords(min) + (min < 0 ? " before" : " after") + " the earthquake";
}

// "+0.01 m", "-0.02 m", "0.00 m". Buoys keep millimetres.
export function metres(v, kind) {
  if (!isNum(v)) return NOT_REPORTED;
  const d = kind === "dart" ? 3 : 2;
  const s = Math.abs(v).toFixed(d);
  if (Number(s) === 0) return (0).toFixed(d) + " m";
  return (v < 0 ? "-" : "+") + s + " m";
}

function scaleWord(half) {
  if (!isNum(half)) return NOT_REPORTED;
  return (half < 1 ? String(half) : String(Math.round(half * 100) / 100)) + " m";
}

// What a residual is measured from, by kind.
export function referenceWords(kind) {
  return kind === "dart" ? "from the slow trend" : "from the predicted tide";
}

// A reading in words; one beyond the shared scale carries its qualifier first.
export function valueWords(v, kind, half) {
  if (!isNum(v)) return "no tide-removed value";
  const beyond = isNum(half) && Math.abs(v) > half + 1e-9;
  return (beyond ? "beyond the scale, a raw reading of " : "") + metres(v, kind) + " " + referenceWords(kind);
}

// ---- ages by the page clock ------------------------------------------------

// How long before the page clock a record time is, in words that name the
// clock. clock is time.js makeClock's result; nowMs is what the caller's clock
// reads now (tick). A record newer than the clock is said as such, never as
// "0 min" or "under 1 min".
// short: true leaves out "by this device's clock" where a nearby sentence
// (clockWords) already names the clock.
export function ageWords(recordMs, clock, nowMs, short) {
  if (!isNum(recordMs)) return "time not reported";
  const c = clock || { kind: "none" };
  const kind = c.kind || "none";
  if (kind === "none" || !isNum(nowMs)) return short ? "age not known" : "no reference time for its age";
  const behind = kind === "device" && typeof c.behind === "function" && c.behind();
  const m = (nowMs - recordMs) / MIN;
  let ago;
  let ahead;
  if (kind === "server") { ago = " ago"; ahead = " later than the data service clock"; }
  else if (kind === "recorded") { ago = " before the recorded time"; ahead = " after the recorded time"; }
  else if (behind) { ago = " before this copy was made"; ahead = " after this copy was made"; }
  else { ago = short ? " ago" : " ago by this device's clock"; ahead = " ahead of this device's clock"; }
  if (m < 0) return (m > -1 ? "less than 1 min" : spanWords(-m)) + ahead;
  if (m < 1) return "under 1 min" + ago;
  return spanWords(m) + ago;
}

// The sentence that says which clock the ages follow.
export function clockWords(clock) {
  const c = clock || { kind: "none" };
  if (c.kind === "server") return "Ages follow the data service clock.";
  if (c.kind === "recorded") return "Ages are measured from the recorded time of this copy, not from the current time.";
  if (c.kind === "device") {
    if (typeof c.behind === "function" && c.behind()) return "This device's clock reads earlier than this copy was made, so ages are measured from the time the copy was made.";
    return "Ages use this device's clock.";
  }
  return "No reference time was reported, so ages are not shown.";
}

// ---- the trace model ----------------------------------------------------------

function kindOf(k) {
  return k === "dart" ? "dart" : k === "tide_gauge" ? "tide_gauge" : "other";
}

function sourceHost(url) {
  const m = /^https?:\/\/([^/?#]+)/i.exec(str(url));
  return m ? m[1].toLowerCase() : null;
}

function median(sorted) {
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

// One station's readings, ready to draw and read. originMs is the earthquake
// origin; baseMs is what minutes count from (the origin, or the first reading
// when the origin is not reported).
export function stationTrace(st, originMs, baseMs) {
  const s = st || {};
  const raw = Array.isArray(s.series) ? s.series : [];
  const base = isNum(baseMs) ? baseMs : originMs;
  const rows = [];
  for (const r of raw) {
    if (!Array.isArray(r)) continue;
    const t = parseTime(r[0]);
    if (t === null) continue;
    rows.push([t, isNum(r[2]) ? r[2] : NaN]);
  }
  // CONTRACT section 6 sends rows oldest first; sort only when it did not.
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] < rows[i - 1][0]) { rows.sort((a, b) => a[0] - b[0]); break; }
  }
  const n = rows.length;
  const t = new Float64Array(n);
  const v = new Float64Array(n);
  const steps = [];
  let nullCount = 0;
  let newestIdx = -1;
  for (let i = 0; i < n; i++) {
    t[i] = isNum(base) ? (rows[i][0] - base) / MIN : 0;
    v[i] = rows[i][1];
    if (Number.isNaN(v[i])) nullCount++;
    else newestIdx = i;
    if (i > 0 && steps.length < 400) {
      const d = t[i] - t[i - 1];
      if (d > 0) steps.push(d);
    }
  }
  steps.sort((a, b) => a - b);
  const stepMin = steps.length ? median(steps) : 1;
  // join[i] = 1 when reading i follows reading i - 1 at the record's own local
  // pace: a step no longer than 2.5 times the smaller of the neighbouring
  // (non-zero) steps, and never less than 2.5 min. A buoy's 15-minute stretch
  // joins; a 15-minute hole in its 15-second stream does not; a lone reading
  // between two holes stays alone.
  const join = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    const d = t[i] - t[i - 1];
    const a = i >= 2 ? t[i - 1] - t[i - 2] : 0;
    const b = i + 1 < n ? t[i + 1] - t[i] : 0;
    let ref = a > 0 && b > 0 ? Math.min(a, b) : a > 0 ? a : b > 0 ? b : stepMin;
    if (!(ref > 0)) ref = 1;
    join[i] = d <= Math.max(2.5 * ref, 2.5) + 1e-9 ? 1 : 0;
  }
  const suspect = Array.isArray(s.suspect_samples) ? s.suspect_samples
    : (isNum(s.suspect_samples) ? new Array(Math.max(0, Math.floor(s.suspect_samples))).fill(null) : []);
  const suspectTimes = new Set();
  for (const x of suspect) {
    const tt = Array.isArray(x) ? parseTime(x[0]) : null;
    if (tt !== null) suspectTimes.add(tt);
  }
  const originMin = isNum(originMs) && isNum(base) ? (originMs - base) / MIN : null;
  let countSince = 0;
  let rowsSince = 0;
  if (originMin !== null) {
    for (let i = 0; i < n; i++) {
      if (t[i] >= originMin) { rowsSince++; if (!Number.isNaN(v[i])) countSince++; }
    }
  }
  const serviceMax = isNum(s.max_abs_residual_m)
    ? { value: s.max_abs_residual_m, timeMs: parseTime(s.max_abs_residual_time) } : null;
  return {
    id: str(s.station_id),
    name: s.name ? String(s.name) : "station " + (s.station_id === undefined || s.station_id === null ? NOT_REPORTED : String(s.station_id)),
    kind: kindOf(s.kind),
    state: s.state ? String(s.state) : null,
    lat: isNum(s.latitude) ? s.latitude : null,
    lon: isNum(s.longitude) ? s.longitude : null,
    status: s.status || null,
    error: s.error ? String(s.error) : null,
    recordMs: parseTime(s.record_time),
    retrievedMs: parseTime(s.retrieved_at),
    dartMode: s.dart_mode || null,
    caution: s.caution ? String(s.caution) : null,
    detideMethod: s.detide_method || null,
    detideNote: s.detide_note ? String(s.detide_note) : null,
    latestResidual: isNum(s.latest_residual_m) ? s.latest_residual_m : null,
    serviceMax,
    suspectCount: suspect.length,
    suspectTimes,
    host: sourceHost(s.source_url),
    t, v, n,
    rowMs: rows.map((r) => r[0]),
    stepMin,
    join,
    nullCount,
    newestIdx,
    firstMin: n ? t[0] : null,
    lastMin: n ? t[n - 1] : null,
    originMin,
    countSince,
    rowsSince
  };
}

// All stations of one observations payload, keyed by station id, in payload
// order. Built once per data build.
export function buildTraces(observations, originValue) {
  const list = observations && Array.isArray(observations.stations) ? observations.stations : [];
  let originMs = parseTime(originValue);
  if (originMs === null && observations) originMs = parseTime(observations.origin_time);
  let base = originMs;
  if (base === null) {
    for (const s of list) {
      const r = Array.isArray(s.series) && s.series.length ? parseTime(s.series[0][0]) : null;
      if (r !== null && (base === null || r < base)) base = r;
    }
  }
  const traces = list.map((s) => stationTrace(s, originMs, base));
  const byId = new Map();
  let newestMs = null;
  for (const tr of traces) {
    if (!byId.has(tr.id)) byId.set(tr.id, tr);
    const last = tr.n ? tr.rowMs[tr.n - 1] : tr.recordMs;
    if (isNum(last) && (newestMs === null || last > newestMs)) newestMs = last;
  }
  return { originMs, baseMs: base, originKnown: originMs !== null, list: traces, byId, newestMs };
}

// The time a printed record time is compared with to decide whether it needs
// its date ("Nov 29 16:00 UTC"): the page clock's now when there is one, else
// the newest record in this copy. Never used as a record time.
export function dateRef(nowMs, model) {
  if (isNum(nowMs)) return nowMs;
  return model && isNum(model.newestMs) ? model.newestMs : null;
}

// ---- domain, scale, ticks ---------------------------------------------------------

// The shared time window, in minutes: from the hour before the earthquake (or
// the first reading, when later) to the newest reading of any station. Never
// the clock: a line ends at its own newest reading.
export function timeDomain(model, preMin = PRE_QUAKE_MIN) {
  const list = model && model.list ? model.list : [];
  let first = null;
  let last = null;
  for (const tr of list) {
    if (!tr.n || tr.newestIdx < 0) continue;
    if (first === null || tr.firstMin < first) first = tr.firstMin;
    const end = tr.lastMin;
    if (last === null || end > last) last = end;
  }
  if (first === null) return null;
  let from = first;
  if (model.originKnown) from = Math.max(first, -preMin);
  if (last <= from) last = from + 1;
  const to = last;
  // Does any line have a faint part (a reading inside the window, before the earthquake)?
  let preQuake = false;
  if (model.originKnown && from < 0) {
    for (const tr of list) {
      for (let i = 0; i < tr.n && tr.t[i] < 0; i++) {
        if (tr.t[i] >= from && !Number.isNaN(tr.v[i])) { preQuake = true; break; }
      }
      if (preQuake) break;
    }
  }
  return {
    from, to,
    quakeInView: model.originKnown ? from <= 0 && to >= 0 : false,
    quakeBefore: model.originKnown ? from > 0 : false,
    preQuake
  };
}

// How to read the lines, in one sentence plus the flat-line warning. The faint
// start is named only when the window holds readings from before the
// earthquake, with the span it really covers.
export function howWords(model, domain) {
  let s = "Each line shows how far the water at one instrument differs from the predicted tide, up to its newest reading";
  if (model && model.originKnown && domain && domain.preQuake) {
    const span = -domain.from;
    s += "; the faint start is " + (span >= PRE_QUAKE_MIN - 0.5 ? "the hour" : "the " + spanWords(span)) + " before the earthquake";
  }
  return s + ". " + FLAT_LINE;
}

// Largest |residual| a station draws inside the domain.
export function drawnMax(tr, domain) {
  const from = domain ? domain.from : -Infinity;
  let m = null;
  for (let i = 0; i < tr.n; i++) {
    if (tr.t[i] < from) continue;
    const x = tr.v[i];
    if (Number.isNaN(x)) continue;
    const a = Math.abs(x);
    if (m === null || a > m) m = a;
  }
  return m;
}

// One stated vertical scale for every row of a kind: the smallest ladder step
// that holds the SECOND-largest station maximum, so one extreme record
// cannot flatten the rest; at most one station runs off the scale.
export function rowScale(traces, ladder, domain) {
  const steps = Array.isArray(ladder) && ladder.length ? ladder : GAUGE_LADDER;
  const maxes = [];
  for (const tr of traces || []) {
    const m = drawnMax(tr, domain);
    if (m !== null) maxes.push({ id: tr.id, max: m });
  }
  maxes.sort((a, b) => b.max - a.max);
  const basis = maxes.length >= 2 ? maxes[1].max : maxes.length ? maxes[0].max : 0;
  const half = steps.find((x) => x >= basis - 1e-9) || steps[steps.length - 1];
  return { half, basis, offScale: maxes.filter((x) => x.max > half + 1e-9).map((x) => x.id) };
}

// Axis labels as fractions of the axis width: start, the earthquake, whole
// hours after it, the newest reading. A label that would touch a kept one is
// dropped; priority end, quake, start, hours.
export function axisTicks(domain, originMs, widthPx, charPx = 7, gapPx = 10) {
  if (!domain || !isNum(widthPx) || widthPx <= 0) return [];
  const span = domain.to - domain.from;
  if (!(span > 0)) return [];
  const base = isNum(originMs) ? originMs : null;
  const clockOf = (min) => (base === null ? null : base + min * MIN);
  const cand = [];
  cand.push({ min: domain.to, kind: "end", label: base === null ? "newest" : hhmm(clockOf(domain.to)) + " UTC", align: "end" });
  if (domain.quakeInView) cand.push({ min: 0, kind: "quake", label: "quake " + hhmm(base), align: "start" });
  cand.push({ min: domain.from, kind: "start", label: base === null ? "first" : hhmm(clockOf(domain.from)), align: "start" });
  if (base !== null) {
    for (let hr = 1; hr * 60 < domain.to; hr++) if (hr * 60 > domain.from) cand.push({ min: hr * 60, kind: "hour", label: "+" + hr + " h", align: "middle" });
  }
  const kept = [];
  for (const c of cand) {
    const x = ((c.min - domain.from) / span) * widthPx;
    const w = c.label.length * charPx;
    const a = c.align === "end" ? x - w : c.align === "middle" ? x - w / 2 : x;
    const b = a + w;
    if (a < -0.5 || b > widthPx + 0.5) continue;
    if (kept.every((k) => b + gapPx <= k.a || a >= k.b + gapPx)) kept.push({ min: c.min, kind: c.kind, label: c.label, align: c.align, a, b });
  }
  return kept.sort((p, q) => p.min - q.min).map((k) => ({
    min: k.min, frac: (k.min - domain.from) / span, kind: k.kind, label: k.label, align: k.align
  }));
}

// SVG path data for one trace in its own units (x = minutes, y = minus the
// residual in metres), for a viewBox of the domain: the hour before the
// earthquake ("pre", drawn faint) and from the earthquake on ("post"). A
// missing residual or a step longer than the record's local pace allows
// (stationTrace join) breaks the line;
// nothing is drawn past the newest reading or before the domain.
export function tracePaths(tr, domain) {
  if (!tr || !tr.n || !domain) return { pre: "", post: "" };
  const split = tr.originMin === null ? -Infinity : 0;
  let pre = "";
  let post = "";
  let prevI = -1;
  const fx = (x) => String(Math.round(x * 100) / 100);
  const fy = (y) => String(Math.round(-y * 10000) / 10000);
  const pt = (i) => fx(tr.t[i]) + " " + fy(tr.v[i]);
  for (let i = 0; i < tr.n; i++) {
    const x = tr.t[i];
    if (x > domain.to + 1e-9) break;
    if (Number.isNaN(tr.v[i])) { prevI = -1; continue; }
    if (x < domain.from - tr.stepMin) { prevI = -1; continue; }
    // prevI is i - 1 here (a missing value or a skipped reading resets it)
    const joined = prevI >= 0 && tr.join[i] === 1;
    if (x < split) {
      pre += (joined ? "L" : "M") + pt(i);
    } else if (joined && tr.t[prevI] < split) {
      // carry the line across the earthquake from the last faint point
      post += "M" + pt(prevI) + "L" + pt(i);
    } else {
      post += (joined ? "L" : "M") + pt(i);
    }
    prevI = i;
  }
  // A lone point would draw nothing: give it a dot (round caps).
  const dots = (d) => d.replace(/M([-0-9. ]+)(?=M|$)/g, "M$1h0.01");
  return { pre: dots(pre), post: dots(post) };
}

// ---- reading at a time ---------------------------------------------------------

function nearestIndex(t, n, x) {
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= x) lo = mid; else hi = mid;
  }
  return Math.abs(t[lo] - x) <= Math.abs(t[hi] - x) ? lo : hi;
}

// What a station read at a time (minutes): the nearest row within half a
// sampling step, the step being the record's local pace where the line is
// drawn joined (a buoy's 15-minute stretch reads its nearest 15-minute
// reading, as the line shows). kind: reading | missing (a row with no
// tide-removed value) | gap | before | after | none. Inside a hole the line
// does not bridge it is "gap", never a reading from an hour away.
export function valueAt(tr, min) {
  if (!tr || !tr.n) return { kind: "none" };
  if (!isNum(min)) return { kind: "none" };
  const tol = Math.max(tr.stepMin / 2, 0.5);
  if (min < tr.t[0] - tol) return { kind: "before", min: tr.t[0] };
  if (min > tr.t[tr.n - 1] + tol) return { kind: "after", min: tr.t[tr.n - 1] };
  const i = nearestIndex(tr.t, tr.n, min);
  if (Math.abs(tr.t[i] - min) > tol) {
    // between two readings the line joins: the nearer one is the reading there
    const j = tr.t[i] <= min ? i : i - 1;
    const bridged = j >= 0 && j + 1 < tr.n && tr.join && tr.join[j + 1] === 1 &&
      !Number.isNaN(tr.v[j]) && !Number.isNaN(tr.v[j + 1]);
    if (!bridged) return { kind: "gap", min };
  }
  if (Number.isNaN(tr.v[i])) return { kind: "missing", min: tr.t[i], index: i };
  return { kind: "reading", min: tr.t[i], value: tr.v[i], index: i };
}

// A cursor time put on a whole clock minute (minutes after baseMs).
export function snapMinute(min, baseMs) {
  if (!isNum(min)) return null;
  if (!isNum(baseMs)) return Math.round(min);
  return (Math.round((baseMs + min * MIN) / MIN) * MIN - baseMs) / MIN;
}

// The map's time in the slider's own terms: "+2 h 30 min (05:37 UTC)".
export function mapTimeWords(minutes, originMs) {
  if (!isNum(minutes)) return NOT_REPORTED;
  const m = Math.round(minutes);
  const rel = "+" + (m < 60 ? m + " min" : Math.floor(m / 60) + " h " + pad2(m % 60) + " min");
  return isNum(originMs) ? rel + " (" + hhmm(originMs + m * MIN) + " UTC)" : rel;
}

// The map's time from a section cursor: snapped to the slider step and kept in
// the slider's range. Before the earthquake there is no wave line, so no time
// is sent (null) and the button says so.
export function linkTime(cursorMin, maxMin, step = 5) {
  if (!isNum(cursorMin)) return { minutes: null, note: null };
  if (cursorMin < 0) return { minutes: null, note: "before the earthquake: the map has no wave line then" };
  const st = isNum(step) && step > 0 ? step : 5;
  let m = Math.round(cursorMin / st) * st;
  let note = null;
  if (isNum(maxMin) && m > maxMin) { m = maxMin; note = "after the last modelled line on the map"; }
  return { minutes: Math.max(0, m), note };
}

// ---- neutral counted facts for a record that leaves the scale ---------------------

// Changes larger than BIG_STEP_M from one reading to the next, at or after the
// earthquake, counted. No judgement: a real wave of a few minutes' period also
// makes them.
export function bigSteps(tr, sinceMin = 0, limit = BIG_STEP_M) {
  if (!tr || !tr.n) return 0;
  let count = 0;
  let prevI = -1;
  for (let i = 0; i < tr.n; i++) {
    if (Number.isNaN(tr.v[i])) { prevI = -1; continue; }
    if (prevI >= 0 && tr.t[i] >= sinceMin && tr.join[i] === 1 && Math.abs(tr.v[i] - tr.v[prevI]) > limit) count++;
    prevI = i;
  }
  return count;
}

// Readings beyond the scale from sinceMin (default the earthquake) up to, not
// including, untilMin, and of those how many the data service lists as suspect.
export function beyondScale(tr, half, sinceMin = 0, untilMin = Infinity) {
  let count = 0;
  let suspect = 0;
  if (!tr || !isNum(half)) return { count, suspect };
  for (let i = 0; i < tr.n; i++) {
    if (tr.t[i] < sinceMin || tr.t[i] >= untilMin || Number.isNaN(tr.v[i])) continue;
    if (Math.abs(tr.v[i]) > half + 1e-9) {
      count++;
      if (tr.suspectTimes && tr.suspectTimes.has(tr.rowMs[i])) suspect++;
    }
  }
  return { count, suspect };
}

// The longest run of identical readings beyond the scale, at or after the earthquake.
export function repeatRun(tr, half, sinceMin = 0) {
  let best = 0;
  let run = 0;
  let prev = null;
  if (!tr || !isNum(half)) return 0;
  for (let i = 0; i < tr.n; i++) {
    const x = tr.v[i];
    if (tr.t[i] < sinceMin || Number.isNaN(x) || Math.abs(x) <= half + 1e-9) { run = 0; prev = null; continue; }
    run = prev !== null && x === prev ? run + 1 : 1;
    prev = x;
    if (run > best) best = run;
  }
  return best;
}

function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

// A size without a sign, at the kind's own precision ("6.91 m", "0.121 m").
function magnitude(v, kind) {
  return isNum(v) ? Math.abs(v).toFixed(kind === "dart" ? 3 : 2) + " m" : NOT_REPORTED;
}

// Sentences for a station the shared scale leaves alone off scale: counted
// facts, then the data service's own largest value with its qualifier first.
// Never a verdict, never a recomputed largest. The readings are counted over
// the same window the scale was chosen on (ctx.fromMin, the window's start;
// rowScale with that domain), split at the earthquake, so the words never
// call a station off scale and then count none.
// ctx: { fromMin, refMs, brief } (refMs: dateRef, for times on an earlier day).
// brief (the map popup): the count and the one neutral sentence, nothing
// else; the counted steps, runs and the service's largest value stay with the
// readings in the section, one button away.
export function offScaleWords(tr, half, kindWord, ctx) {
  const c = ctx || {};
  const from = isNum(c.fromMin) ? c.fromMin : -Infinity;
  const known = tr.originMin !== null;
  const what = kindWord || (tr.kind === "dart" ? "buoy" : "gauge");
  const scale = "the " + scaleWord(half) + " scale that every other " + what + " stays within";
  const since = known ? Math.max(0, from) : from;
  const after = beyondScale(tr, half, since);
  const before = known && from < 0 ? beyondScale(tr, half, from, 0) : { count: 0, suspect: 0 };
  const are = (n) => plural(n, "of its readings is", "of its readings are");
  const out = [];
  if (!known) {
    out.push("Off scale. In this copy, " + are(after.count) + " beyond " + scale + ".");
  } else if (!before.count) {
    out.push("Off scale. Since the earthquake, " + are(after.count) + " beyond " + scale + ".");
  } else if (!after.count) {
    out.push("Off scale. Before the earthquake, " + are(before.count) + " beyond " + scale + "; none since the earthquake.");
  } else {
    out.push("Off scale. Since the earthquake, " + are(after.count) + " beyond " + scale + ", and " +
      plural(before.count, "reading", "readings") + " from before it.");
  }
  if (c.brief) {
    const sus = after.suspect + before.suspect;
    const one = after.count + before.count === 1;
    out.push(sus
      ? "The data service lists " + plural(sus, "of them", "of them") + " as suspect; this page cannot tell whether the rest show water or a problem with the instrument."
      : "This page cannot tell whether " + (one ? "it shows" : "they show") + " water or a problem with the instrument.");
    return out;
  }
  const when = known ? "Since the earthquake, its" : "In this copy, its";
  const steps = bigSteps(tr, since);
  if (steps) out.push(when + " readings change by more than " + BIG_STEP_M + " m from one reading to the next " + plural(steps, "time", "times") + ".");
  const run = repeatRun(tr, half, since);
  if (run >= REPEAT_RUN) out.push((known ? "Since the earthquake, " : "In this copy, ") + run + " readings in a row beyond the scale repeat one value.");
  const suspect = after.suspect + before.suspect;
  out.push(suspect
    ? "The data service lists " + plural(suspect, "of these readings", "of these readings") + " as suspect. This page cannot tell whether the rest show water or a problem with the instrument."
    : "The data service has not marked these readings as suspect, and this page cannot tell whether they show water or a problem with the instrument.");
  if (tr.serviceMax) {
    out.push("The data service lists its largest change since the earthquake as " + magnitude(tr.serviceMax.value, tr.kind) + " at " +
      utcClock(tr.serviceMax.timeMs, c.refMs) + ".");
  }
  return out;
}

// ---- the warning center's words ---------------------------------------------------

function messageLabel(msg, refMs) {
  return (msg.center ? String(msg.center) : "Warning center") + " message " +
    (isNum(msg.message_number) ? msg.message_number : NOT_REPORTED) + ", issued " + utcClock(parseTime(msg.issued), refMs);
}

// The warning center's observations, first and in its own words. When the
// newest message is about another earthquake, the modelled earthquake's own
// last message is the one quoted. refMs (optional, dateRef) adds the date to a
// time from another day.
export function officialObservations(state, refMs) {
  if (!state) {
    return { kind: "not-reported", text: "Warning center observations: not reported (no status data in this copy).", rows: [] };
  }
  const ctx = state.official_context || {};
  const msg = ctx.event_match === false ? ctx.modelled_event_official : state.official;
  if (!msg) {
    return { kind: "not-reported", text: "Warning center observations for this earthquake: not reported in this page's data. Check tsunami.gov.", rows: [] };
  }
  const label = messageLabel(msg, refMs);
  if (Array.isArray(msg.observations) && msg.observations.length) {
    return {
      kind: "rows",
      text: "Warning center observations (" + label + "), measured from the normal tide level:",
      rows: msg.observations.map((o) => {
        const x = o || {};
        const site = x.site ? String(x.site) : "place " + NOT_REPORTED;
        const h = isNum(x.max_height_m) ? x.max_height_m.toFixed(2) + " m" : "height " + NOT_REPORTED;
        const tm = parseTime(x.time_utc);
        return site + ": " + h + " at " + (tm === null ? "a time " + NOT_REPORTED : utcClock(tm, refMs)) + (x.text ? " (" + String(x.text) + ")" : "") + ".";
      })
    };
  }
  if (typeof msg.observations_text === "string" && msg.observations_text.trim()) {
    return { kind: "quote", text: label + ": \"" + msg.observations_text.trim() + "\"", rows: [] };
  }
  if (Array.isArray(msg.observations)) {
    return { kind: "none-listed", text: "Warning center observations (" + label + "): none listed in that message.", rows: [] };
  }
  return {
    kind: "not-reported",
    text: "Warning center observations for this earthquake: not reported in this page's data. Its last message was " + label + ". Check tsunami.gov.",
    rows: []
  };
}

// An official Watch, Advisory or Warning anywhere in the official messages
// this copy carries (the newest one, and the modelled earthquake's own when
// they differ), by the same rule as the status band (status.js
// officialTopLevel: the highest of max_level, region_levels, alert areas and
// the "elsewhere" statement; a cancelled area does not count). Levels are read
// as sent; nothing is raised or lowered. The areas are named, so the lead
// never implies the reader's own coast.
export function inForce(state) {
  if (!state) return null;
  const ctx = state.official_context || {};
  const msgs = [state.official];
  if (ctx.event_match === false && ctx.modelled_event_official) msgs.push(ctx.modelled_event_official);
  const watch = levelRank("watch");
  const atLeast = (level) => { const r = levelRank(level); return r !== null && r >= watch; };
  let best = null;
  const areas = [];
  const regions = [];
  for (const m of msgs) {
    if (!m) continue;
    const top = officialTopLevel(m);
    if (!atLeast(top)) continue;
    if (!best || levelRank(top) > levelRank(best)) best = top;
    for (const a of Array.isArray(m.areas) ? m.areas : []) {
      if (!a || (a.cancelled_level !== undefined && a.cancelled_level !== null && a.cancelled_level !== "")) continue;
      if (atLeast(a.level) && a.text && areas.indexOf(String(a.text)) < 0) areas.push(String(a.text));
    }
    const rl = m.region_levels && typeof m.region_levels === "object" ? m.region_levels : {};
    for (const k of Object.keys(rl)) if (atLeast(rl[k]) && regions.indexOf(k) < 0) regions.push(k);
    if (m.elsewhere && atLeast(m.elsewhere.level) && m.elsewhere.text) areas.push(String(m.elsewhere.text));
  }
  if (!best) return null;
  const where = areas.length ? areas.join("; ") : regions.length ? regions.map(regionLabel).join(", ") : "areas not named in this data";
  return {
    level: best,
    levelLong: levelLong(best),
    where,
    // the lead comes first, so it is read before a long list of areas
    text: DO_NOT_WAIT + ": a " + levelLong(best) + " is in force for " + where + ". Waves can arrive for hours and the first may not be the largest."
  };
}

// ---- groups and words for rows ------------------------------------------------------

// Tide gauges by coast, north to south (AK, BC, WA, OR, CA, then any other),
// payload order inside; then the DART buoys. Group heads are sentences.
export function gaugeGroups(traces) {
  const list = Array.isArray(traces) ? traces : [];
  const groups = [];
  const tide = list.filter((tr) => tr.kind !== "dart");
  for (const st of STATE_ORDER) {
    const ids = tide.filter((tr) => tr.state === st).map((tr) => tr.id);
    if (ids.length) groups.push({ key: st, kind: "tide_gauge", label: regionLabel(st) + ": " + plural(ids.length, "tide gauge.", "tide gauges."), ids });
  }
  const other = tide.filter((tr) => STATE_ORDER.indexOf(tr.state) < 0).map((tr) => tr.id);
  if (other.length) groups.push({ key: "other", kind: "tide_gauge", label: "Other places: " + plural(other.length, "tide gauge.", "tide gauges."), ids: other });
  const darts = list.filter((tr) => tr.kind === "dart").map((tr) => tr.id);
  if (darts.length) groups.push({ key: "dart", kind: "dart", label: "Deep-ocean buoys: " + plural(darts.length, "buoy.", "buoys."), ids: darts });
  return groups;
}

// DART sampling as the data service reports it (NDBC: 15-minute readings are
// standard mode, sent in batches; 1-minute and 15-second are event mode).
export function dartModeWords(mode) {
  if (mode === "15-second") return "event mode, a reading every 15 seconds";
  if (mode === "1-minute") return "event mode, a reading every minute";
  if (mode === "15-minute") return "standard mode, 15-minute readings sent in batches every few hours";
  return "reporting mode " + NOT_REPORTED;
}

// The same, short, for a row: "event mode, 15-second readings".
export function dartModeShort(mode) {
  if (mode === "15-second") return "event mode, 15-second readings";
  if (mode === "1-minute") return "event mode, 1-minute readings";
  if (mode === "15-minute") return "standard mode, 15-minute readings";
  return "reporting mode " + NOT_REPORTED;
}

// The words a row carries at rest: only exceptions. kind "" (nothing to say),
// "note" (beside the name), "nodata" (said where the line would be, and no
// line is drawn, so an empty row never looks like a flat reading).
export function rowNote(tr, scale, domain, refMs) {
  if (tr.status === "unavailable") {
    return { kind: "nodata", text: "No data: the data service answered " + (tr.error || "with an error " + NOT_REPORTED) + "." };
  }
  if (!tr.n) {
    const tail = tr.kind === "dart" && tr.dartMode ? "; " + dartModeShort(tr.dartMode) : "";
    return {
      kind: "nodata",
      text: "No readings in this copy." + (tr.recordMs !== null ? " Newest reading reported: " + utcClock(tr.recordMs, refMs) + tail + "." : "")
    };
  }
  if (tr.newestIdx < 0) {
    return { kind: "nodata", text: "No tide-removed values in this copy" + (tr.detideNote ? " (" + tr.detideNote + ")" : "") + "." };
  }
  if (domain && tr.lastMin < domain.from) {
    return { kind: "nodata", text: "Its readings in this copy end at " + utcClock(tr.rowMs[tr.n - 1], refMs) + ", before this window." };
  }
  // Words only at rest: no time or value. Where a line ends shows on the shared
  // time axis; the time is in the row's name, its facts and the table.
  const parts = [];
  if (scale && scale.offScale.indexOf(tr.id) >= 0) parts.push("Off scale");
  if (tr.kind === "dart") {
    // A buoy is always "stale" by the data service's 20-minute rule (standard
    // mode sends batches every few hours), so its reporting mode is the fact.
    parts.push(capital(dartModeShort(tr.dartMode)));
  } else if (tr.status === "stale") {
    parts.push("Behind its usual reporting when fetched");
  }
  return { kind: parts.length ? "note" : "", text: parts.join(". ") + (parts.length ? "." : "") };
}

function capital(s) {
  const t = str(s);
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

function kindPlace(tr) {
  if (tr.kind === "dart") return "Deep-ocean buoy " + tr.id + ". Its position is not in this page's data, so it is not on the map.";
  const k = tr.kind === "tide_gauge" ? "Tide gauge " : "Station ";
  return k + tr.id + (tr.state ? ", " + regionLabel(tr.state) : "") + ".";
}

// The newest row: its time and its tide-removed value.
export function newestReading(tr) {
  if (!tr.n) return null;
  const i = tr.n - 1;
  return { ms: tr.rowMs[i], min: tr.t[i], value: Number.isNaN(tr.v[i]) ? null : tr.v[i] };
}

// The accessible name of a row: what the line shows, in words. It names the
// newest reading's time but not its age, so it does not change on the tick.
// refMs (dateRef) adds the date to a time on another day.
export function rowLabel(tr, note, scale, refMs) {
  const parts = [tr.name + (tr.kind === "dart" ? ", deep-ocean buoy" : tr.state ? ", " + regionLabel(tr.state) : "")];
  const nw = newestReading(tr);
  if (note && note.kind === "nodata") parts.push(note.text.replace(/\.$/, ""));
  else if (nw) {
    if (note && note.text) parts.push(note.text.replace(/\.$/, ""));
    parts.push("Newest reading " + utcClock(nw.ms, refMs) + ": " + valueWords(nw.value, tr.kind, scale ? scale.half : null));
  }
  return parts.join(". ") + ".";
}

// Facts for one station, in reading order, for the detail block and the popup.
// ctx: { scale, clock, nowMs, refMs, fromMin, noAge, brief, sharedCaution }.
// refMs (dateRef) puts the date on a time from another day; fromMin is the
// window's start (the domain the scale was chosen on). brief (the map popup)
// keeps it to what fits a popup: kind and place, the newest reading, the
// off-scale count with its neutral sentence, a buoy's mode.
export function stationFacts(tr, ctx) {
  const c = ctx || {};
  const scale = c.scale || null;
  const ref = isNum(c.refMs) ? c.refMs : isNum(c.nowMs) ? c.nowMs : null;
  const out = [];
  out.push(kindPlace(tr));
  if (tr.status === "unavailable") {
    out.push("No data: the data service answered " + (tr.error || "with an error " + NOT_REPORTED) + ".");
    return out;
  }
  const nw = newestReading(tr);
  const half = scale ? scale.half : null;
  // A popup does not tick, so it carries the time without an age (noAge).
  const age = (ms) => (c.noAge ? "" : ", " + ageWords(ms, c.clock, c.nowMs));
  if (!nw) {
    out.push("No readings in this copy. Newest reading reported: " +
      (tr.recordMs === null ? NOT_REPORTED : utcClock(tr.recordMs, ref) + age(tr.recordMs)) + ".");
  } else {
    out.push("Newest reading " + utcClock(nw.ms, ref) + age(nw.ms) + ": " +
      (nw.value === null ? "no tide-removed value." : valueWords(nw.value, tr.kind, half) + "."));
  }
  if (scale && scale.offScale.indexOf(tr.id) >= 0) {
    for (const s of offScaleWords(tr, scale.half, tr.kind === "dart" ? "buoy" : "gauge", { fromMin: c.fromMin, refMs: ref, brief: !!c.brief })) out.push(s);
  }
  if (nw && tr.originMin !== null && !c.brief) {
    // How much of the faint start this record holds: a count, never a range
    // (a band from the hour before invites the reader to judge the line by it).
    const from = isNum(c.fromMin) ? c.fromMin : -PRE_QUAKE_MIN;
    let count = 0;
    let firstMs = null;
    for (let i = 0; i < tr.n; i++) {
      if (tr.t[i] >= 0 || tr.t[i] < from || Number.isNaN(tr.v[i])) continue;
      count++;
      if (firstMs === null) firstMs = tr.rowMs[i];
    }
    if (count) {
      out.push("This copy holds " + plural(count, "reading", "readings") + " from before the earthquake, from " +
        utcClock(firstMs, ref) + "; " + (count === 1 ? "it is" : "they are") + " the faint start of the line.");
    } else if (tr.firstMin !== null && tr.firstMin >= 0) {
      out.push("This copy holds no readings from before the earthquake.");
    }
  }
  if (tr.kind !== "dart" && tr.status === "stale" && tr.retrievedMs !== null && nw) {
    out.push("When this copy was fetched (" + utcClock(tr.retrievedMs, ref) + "), that reading was " + spanWords((tr.retrievedMs - nw.ms) / MIN) + " old.");
  }
  if (tr.kind === "dart") {
    out.push(c.brief ? "At its newest report: " + dartModeShort(tr.dartMode) + "."
      : "At its newest report the buoy was in " + dartModeWords(tr.dartMode) + ". In standard mode a buoy sends 15-minute readings in batches, so a long wait is not by itself a failure.");
  }
  // the gaps show on the line; a popup leaves them to the section
  if (tr.nullCount && !c.brief) {
    out.push(plural(tr.nullCount, "reading in this copy has", "readings in this copy have") + " no tide-removed value" +
      (tr.suspectCount ? " (the data service lists " + plural(tr.suspectCount, "reading", "readings") + " as suspect)" : "") + "; the line has a gap there.");
  }
  if (tr.caution && tr.caution !== c.sharedCaution && !c.brief) out.push("Data service note: " + tr.caution);
  return out;
}

// The read-out for a cursor time: the time line and, for one station, the line
// with its value. Values beyond the scale carry their qualifier first; the
// short value beside a line (`short`) never shows a bare number for them, it
// says "off scale" and the read-out line carries the qualified number.
// ctx: { originMs, baseMs, half, refMs }.
export function cursorWords(tr, min, ctx) {
  const c = ctx || {};
  const originMs = c.originMs;
  const ref = c.refMs;
  const base = isNum(c.baseMs) ? c.baseMs : originMs;
  // The cursor's minute as the map shows its time (whole minutes, rounded down).
  const at = isNum(base) && isNum(min) ? Math.floor((base + min * MIN) / MIN + 1e-6) * MIN : null;
  const timeLine = (at === null ? "Time not reported" : utcClock(at, ref)) + (isNum(originMs) ? ", " + quakeWords(min) : "");
  if (!tr) return { timeLine, line: null, short: null };
  const r = valueAt(tr, min);
  const half = c.half;
  let line;
  let short;
  if (r.kind === "reading") {
    // the reading's own time, which can differ from the cursor's by part of a minute
    line = tr.name + ", reading at " + utcClock(tr.rowMs[r.index], ref) + ": " + valueWords(r.value, tr.kind, half) + ".";
    short = isNum(half) && Math.abs(r.value) > half + 1e-9 ? "off scale" : metres(r.value, tr.kind);
  } else if (r.kind === "missing") {
    line = tr.name + ": the reading at this time has no tide-removed value.";
    short = "no value";
  } else if (r.kind === "gap") {
    line = tr.name + ": no reading at this time (a gap in its record).";
    short = "gap";
  } else if (r.kind === "after") {
    line = tr.name + ": no reading at this time; its readings end at " + utcClock(tr.rowMs[tr.n - 1], ref) + ".";
    short = "last " + hhmm(tr.rowMs[tr.n - 1]);
  } else if (r.kind === "before") {
    line = tr.name + ": no reading at this time; its readings start at " + utcClock(tr.rowMs[0], ref) + ".";
    short = "first " + hhmm(tr.rowMs[0]);
  } else {
    line = tr.name + ": no readings in this copy.";
    short = "no data";
  }
  return { timeLine, line, short, reading: r };
}

// Section head facts per kind: count and newest reading.
export function kindLine(traces, kind, clock, nowMs) {
  const list = (traces || []).filter((tr) => (kind === "dart" ? tr.kind === "dart" : tr.kind !== "dart"));
  if (!list.length) return null;
  let newest = null;
  for (const tr of list) {
    const nw = newestReading(tr);
    if (nw && (newest === null || nw.ms > newest)) newest = nw.ms;
  }
  const word = kind === "dart" ? plural(list.length, "buoy", "buoys") : plural(list.length, "gauge", "gauges");
  return word + ". " + (newest === null ? "No readings in this copy." : "Newest reading " + utcClock(newest, nowMs) + ", " + ageWords(newest, clock, nowMs) + ".");
}

// The scale sentence for a kind.
export function scaleLine(scale, kind) {
  if (!scale) return null;
  const ref = kind === "dart" ? "the slow trend" : "the predicted tide";
  const rows = kind === "dart" ? "buoy row" : "gauge row";
  let s = "One scale for every " + rows + ": " + scaleWord(scale.half) + " above to " + scaleWord(scale.half) + " below " + ref + ". A line that leaves its row has left the scale.";
  if (kind === "dart") s += " A few centimetres in deep water can mean much more at the shore.";
  return s;
}

// The caution shared by every station of a list, said once; null when they differ.
export function sharedCaution(traces) {
  const set = new Set((traces || []).map((tr) => tr.caution || ""));
  if (set.size !== 1) return null;
  const only = [...set][0];
  return only || null;
}

// Table rows: facts only. order "coast" (groups) or "name". A time on another
// day than the page clock's now (or, with no clock, the copy's newest record)
// carries its date.
export function tableRows(model, scale, clock, nowMs) {
  const out = [];
  const ref = dateRef(nowMs, model);
  for (const tr of model && model.list ? model.list : []) {
    const nw = newestReading(tr);
    const sc = tr.kind === "dart" ? scale && scale.dart : scale && scale.tide;
    const status = [];
    if (tr.status === "unavailable") status.push("No data: the data service answered " + (tr.error || "with an error " + NOT_REPORTED));
    else if (!tr.n) status.push("No readings in this copy");
    else if (tr.newestIdx < 0) status.push("No tide-removed values in this copy");
    else {
      if (sc && sc.offScale.indexOf(tr.id) >= 0) status.push("Off scale; the lines view has the facts");
      if (tr.kind === "dart") status.push(capital(dartModeWords(tr.dartMode)));
      else if (tr.status === "stale") status.push("Behind its usual reporting when fetched");
      if (!status.length) status.push("Reporting");
    }
    const count = tr.originMin === null ? NOT_REPORTED
      : String(tr.countSince) + (tr.rowsSince > tr.countSince ? " (" + (tr.rowsSince - tr.countSince) + " with no value)" : "");
    out.push({
      id: tr.id,
      name: tr.name,
      kindPlace: tr.kind === "dart" ? "Deep-ocean buoy, position not in this data" : (tr.kind === "tide_gauge" ? "Tide gauge, " : "Station, ") + (tr.state ? regionLabel(tr.state) : "place " + NOT_REPORTED),
      newestTime: nw ? utcClock(nw.ms, ref) : (tr.recordMs !== null ? utcClock(tr.recordMs, ref) : NOT_REPORTED),
      newestMs: nw ? nw.ms : tr.recordMs,
      age: nw ? ageWords(nw.ms, clock, nowMs, true) : (tr.recordMs !== null ? ageWords(tr.recordMs, clock, nowMs, true) : ""),
      residual: nw && nw.value !== null
        ? (sc && Math.abs(nw.value) > sc.half + 1e-9 ? "beyond the scale: " : "") + metres(nw.value, tr.kind) : NOT_REPORTED,
      count,
      status: status.join("; ") + "."
    });
  }
  return out;
}

// Sources named in words from each record's own source address and fetch time.
// refMs (dateRef) adds the date to a fetch time from another day.
export function sourcesLine(model, refMs) {
  const seen = new Map();
  for (const tr of model && model.list ? model.list : []) {
    const key = tr.kind + "|" + (tr.host || "");
    if (!seen.has(key)) seen.set(key, { kind: tr.kind, host: tr.host, retrieved: null });
    const e = seen.get(key);
    if (tr.retrievedMs !== null && (e.retrieved === null || tr.retrievedMs > e.retrieved)) e.retrieved = tr.retrievedMs;
  }
  const parts = [];
  for (const e of seen.values()) {
    let who;
    if (e.host && /tidesandcurrents\.noaa\.gov$/.test(e.host)) who = "NOAA CO-OPS one-minute water levels";
    else if (e.host && /ndbc\.noaa\.gov$/.test(e.host)) who = "NOAA NDBC DART records";
    else who = e.host ? "records from " + e.host : "a source " + NOT_REPORTED;
    parts.push(who + " (" + (e.kind === "dart" ? "buoys" : "tide gauges") + ", fetched " + (e.retrieved === null ? NOT_REPORTED : utcClock(e.retrieved, refMs)) + ")");
  }
  if (!parts.length) return null;
  return "Readings: " + parts.join("; ") + ", relayed by this page's data service, which also removes the tide " +
    "(predicted tide for gauges, a slow trend for buoys). Raw readings, not quality-checked.";
}

// ---- the place card's nearest-gauge line -------------------------------------------

function siteLatLon(site) {
  const s = site || {};
  const lat = isNum(s.lat) ? s.lat : isNum(s.shore_lat) ? s.shore_lat : null;
  const lon = isNum(s.lon) ? s.lon : isNum(s.shore_lon) ? s.shore_lon : null;
  return lat === null || lon === null ? null : { lat, lon };
}

function stationKey(s) {
  return str(s && (s.station_id !== undefined ? s.station_id : s.id));
}

// One words-only line for the gauge nearest a place, only within 25 km
// (else null: the card then says nothing). site: a site view (lib/sites.js) or
// the raw site properties; the modelled window is read from eta_earliest_utc /
// eta_latest_utc (or etaEarliestUtc / etaLatestUtc). stations: station views
// (lib/status.js) or raw observation stations. model: { state, clock, nowMs,
// observations }. Under an official Watch or higher anywhere the line leads
// with "Do not wait for a gauge reading". When the line names the modelled
// window it carries the UNOFFICIAL label right after the words that name it,
// but none of the window's numbers; the card that holds it shows the window
// with its range and method (`label` and `method` are returned for it too).
export function nearestGaugeLine(site, stations, model) {
  const where = siteLatLon(site);
  if (!where) return null;
  const m = model || {};
  let best = null;
  for (const s of stations || []) {
    if (!s || s.kind === "dart" || /dart/i.test(str(s.kind))) continue;
    const lat = isNum(s.latitude) ? s.latitude : isNum(s.lat) ? s.lat : null;
    const lon = isNum(s.longitude) ? s.longitude : isNum(s.lon) ? s.lon : null;
    if (lat === null || lon === null) continue;
    const km = haversineKm(where.lat, where.lon, lat, lon);
    if (!best || km < best.km) best = { s, km };
  }
  if (!best || best.km > NEAR_GAUGE_KM) return null;
  const id = stationKey(best.s);
  // Prefer the raw station (record time, status, error) when the caller has it.
  let raw = best.s.station_id !== undefined ? best.s : null;
  if (!raw && m.observations && Array.isArray(m.observations.stations)) {
    raw = m.observations.stations.find((x) => stationKey(x) === id) || null;
  }
  const series = raw && Array.isArray(raw.series) ? raw.series : Array.isArray(best.s.series) ? best.s.series : [];
  const status = raw ? raw.status : (best.s.statusKey || null);
  const error = raw ? raw.error : best.s.error;
  let newest = raw ? parseTime(raw.record_time) : null;
  if (newest === null && series.length) newest = parseTime(series[series.length - 1][0]);
  const name = (raw && raw.name) || best.s.name || "station " + id;
  const kmText = best.km < 1 ? "under 1 km" : Math.round(best.km) + " km";
  const clock = m.clock || null;
  const nowMs = isNum(m.nowMs) ? m.nowMs : clock && typeof clock.now === "function" ? clock.now() : null;
  const placeName = (site && site.name) || "this place";
  let body = "Water at " + name + " gauge, " + kmText + ": ";
  let modelled = false;
  if (status === "unavailable") {
    body += "no readings in this copy (the data service answered " + (error ? String(error) : "with an error " + NOT_REPORTED) + ").";
  } else if (newest === null) {
    body += "no readings in this copy.";
  } else {
    body += "readings end " + utcClock(newest, nowMs) + " (" + ageWords(newest, clock, nowMs) + ")";
    const e0 = parseTime(site.eta_earliest_utc !== undefined ? site.eta_earliest_utc : site.etaEarliestUtc);
    const e1 = parseTime(site.eta_latest_utc !== undefined ? site.eta_latest_utc : site.etaLatestUtc);
    if (e0 !== null) {
      // The window is the model's: its label stays with the words that name it (rule 2).
      modelled = true;
      const tag = " (" + UNOFFICIAL_LABEL + ")";
      if (newest < e0) body += ", before the modelled window for " + placeName + " opens" + tag + ".";
      else if (e1 === null || newest <= e1) body += ", inside the modelled window for " + placeName + tag + ". Later waves can be larger than the first.";
      else body += ", later than the modelled window for " + placeName + tag + ". Later waves can be larger than the first.";
    } else {
      body += ".";
    }
  }
  const force = inForce(m.state || null);
  const lead = force ? DO_NOT_WAIT + "." : null;
  return {
    text: (lead ? lead + " " : "") + body,
    lead,
    body,
    stationId: id,
    stationName: name,
    km: best.km,
    modelled,
    label: modelled ? UNOFFICIAL_LABEL : null,
    method: modelled ? ((site && (site.method || site.methodText)) || NOT_REPORTED) : null
  };
}
