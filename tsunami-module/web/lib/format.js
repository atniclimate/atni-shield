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
