// Number and range formatting with explicit handling of missing values.
// Rule 3: a missing value is printed as "not reported" (source values) or
// "not estimated" (model values). Nothing is filled in.
// Rule 2: a model number is printed with its range, never the central value alone.

import { fmtUtc, fmtUtcClock, parseTime } from "./time.js";

export const NOT_REPORTED = "not reported";
export const NOT_ESTIMATED = "not estimated";

export function isNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

export function fmtNumber(v, digits = 1, unit = "", missing = NOT_REPORTED) {
  if (!isNumber(v)) return missing;
  return v.toFixed(digits) + (unit ? " " + unit : "");
}

// Signed value for residuals: "+0.02 m", "-0.11 m".
export function fmtSigned(v, digits = 2, unit = "", missing = NOT_REPORTED) {
  if (!isNumber(v)) return missing;
  const s = v.toFixed(digits);
  const signed = v > 0 && Number(s) !== 0 ? "+" + s : s;
  return signed + (unit ? " " + unit : "");
}

export function fmtText(v, missing = NOT_REPORTED) {
  if (v === null || v === undefined) return missing;
  const s = String(v).trim();
  return s === "" ? missing : s;
}

const M_TO_FT = 3.28084;

// Amplitude range, low to high: "0.10 to 0.90 m (0.3 to 3.0 ft)".
// Without both ends there is no range to show, so the answer is
// "not estimated" even if a central value is present.
export function fmtAmplitudeRange(low, high) {
  if (!isNumber(low) || !isNumber(high)) return NOT_ESTIMATED;
  // A negative end or a low end above the high end is not a range: nothing
  // is made of it.
  if (low < 0 || high < 0 || low > high) return NOT_ESTIMATED;
  const lo = low;
  const hi = high;
  return lo.toFixed(2) + " to " + hi.toFixed(2) + " m (" +
    (lo * M_TO_FT).toFixed(1) + " to " + (hi * M_TO_FT).toFixed(1) + " ft)";
}

export function fmtAmplitudeMethods(methods) {
  if (methods === null || methods === undefined || methods === "") return "method not reported";
  if (methods === "E+P") return "envelope of method E (empirical) and method P (physical)";
  if (methods === "E") return "method E (empirical) only";
  if (methods === "P") return "method P (physical) only";
  return "method " + String(methods);
}

// ETA as time plus or minus minutes: "2026-11-30 04:25 UTC +/- 10 min".
// When the half-width is missing the time is still shown, and the missing
// range is stated instead of implied to be zero.
export function fmtEta(etaUtc, uncertaintyMinutes) {
  if (parseTime(etaUtc) === null) return NOT_ESTIMATED;
  const range = isNumber(uncertaintyMinutes)
    ? " +/- " + Math.round(uncertaintyMinutes) + " min"
    : " (range not estimated)";
  return fmtUtc(etaUtc) + range;
}

// The model's arrival range from its earliest and latest times (the range is
// asymmetric since lane V's revision, 752c3ac), in the wording the Python
// snapshot uses (PROPOSED, for the owner; one function so it changes in one place):
//   full     "about 19:25 (earliest 19:15, latest 19:45) AKST"
//   compact  "19:15-19:45 AKST"
// Local times as the record gives them (eta_local, eta_earliest_local,
// eta_latest_local, "YYYY-MM-DD HH:MM ZONE"), in one zone, else UTC from the
// *_utc times. When the window crosses midnight every time carries its date
// ("about 2026-11-30 00:05 (earliest 2026-11-29 23:50, latest 2026-11-30 00:30) PST").
// A record without the new keys (an older payload: no eta_earliest_minutes or
// eta_latest_minutes) keeps the old wording (fmtEta, "+/- N min"); no arrival is
// "not estimated" (rule 3: nothing is filled in).
//   p: the site record's properties; opts: { compact = false }
export function fmtArrivalRange(p, { compact = false } = {}) {
  const r = p || {};
  if (parseTime(r.eta_utc) === null) return NOT_ESTIMATED;
  const isNew = isNumber(r.eta_earliest_minutes) && isNumber(r.eta_latest_minutes);
  const e = parseTime(r.eta_earliest_utc);
  const l = parseTime(r.eta_latest_utc);
  if (!isNew || e === null || l === null) return fmtEta(r.eta_utc, r.eta_uncertainty_minutes);
  const LOCAL = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([A-Za-z][A-Za-z0-9+\-]*)$/;
  const loc = [r.eta_local, r.eta_earliest_local, r.eta_latest_local].map((s) => (typeof s === "string" ? LOCAL.exec(s.trim()) : null));
  let parts;
  if (loc.every(Boolean) && loc[0][3] === loc[1][3] && loc[0][3] === loc[2][3]) {
    parts = { zone: loc[0][3], t: loc.map((m) => ({ date: m[1], clock: m[2] })) };
  } else {
    const utc = (ms) => { const iso = new Date(ms).toISOString(); return { date: iso.slice(0, 10), clock: iso.slice(11, 16) }; };
    parts = { zone: "UTC", t: [utc(parseTime(r.eta_utc)), utc(e), utc(l)] };
  }
  const [c, a, b] = parts.t;
  const dated = !(c.date === a.date && a.date === b.date);
  const at = (x) => (dated ? x.date + " " : "") + x.clock;
  if (compact) return at(a) + "-" + at(b) + " " + parts.zone;
  return "about " + at(c) + " (earliest " + at(a) + ", latest " + at(b) + ") " + parts.zone;
}

// "earliest 04:15 UTC, latest 04:35 UTC"
export function fmtEtaWindow(earliestUtc, latestUtc) {
  if (parseTime(earliestUtc) === null || parseTime(latestUtc) === null) return NOT_ESTIMATED;
  return "earliest " + fmtUtcClock(earliestUtc) + ", latest " + fmtUtcClock(latestUtc);
}

export function fmtDistanceM(m) {
  if (!isNumber(m)) return NOT_REPORTED;
  if (m < 1000) return Math.round(m) + " m";
  return (m / 1000).toFixed(1) + " km";
}

export function fmtLatLon(lat, lon) {
  if (!isNumber(lat) || !isNumber(lon)) return NOT_REPORTED;
  const ns = lat >= 0 ? "N" : "S";
  let l = lon;
  while (l > 180) l -= 360;
  while (l < -180) l += 360;
  const ew = l >= 0 ? "E" : "W";
  return Math.abs(lat).toFixed(2) + " " + ns + ", " + Math.abs(l).toFixed(2) + " " + ew;
}

export function fmtPercent(share, missing = NOT_REPORTED) {
  if (!isNumber(share)) return missing;
  return Math.round(share * 100) + "%";
}
