// The time bar's clock line (build contract 2.2, I1b): a pure view builder.
// No DOM and no clock of its own. The time shown is the earthquake's origin
// time from the record plus the slider's minutes; when the origin time is not
// reported there is no clock, only the elapsed time, and the line says so.
//
// The clock is the chosen place's own zone as the payload sends it (zoneOf in
// lib/arrivals.js: "AKST", "PST", "UTC-7"), and only in Local mode; otherwise
// it is UTC. The device's time zone is never read. The weekday is added by the
// list's rule: when the clock's day at that offset is not the day of the
// copy's reference time at the same offset.
//
// Words never say passed, over, ended or arrived: the slider is a modelled
// time, not an observation.

import { clock12, clock24 } from "./arrivals.js";
import { fmtDuration } from "./time.js";

const MIN = 60000;
const DAY = 86400000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function finite(v) { return typeof v === "number" && Number.isFinite(v); }

// Whole days since 1970-01-01 on a clock at a fixed offset from UTC.
function dayIndex(ms, offsetMin) { return Math.floor((ms + offsetMin * MIN) / DAY); }

// 1970-01-01 was a Thursday (4).
function shortDay(index) { return DAYS[((index + 4) % 7 + 7) % 7]; }

// A place's clock is usable only as zoneOf returns it: an offset in minutes
// and a zone word.
function usablePlace(place) {
  return !!place && finite(place.offsetMin) && typeof place.zone === "string" && place.zone.trim() !== "";
}

// { originMs, minutes, place, mode, dayRefMs, before, weightNote } ->
//   { clock, rest, valuetext }
//   originMs    the earthquake's origin time (epoch ms) from the record, or null
//   minutes     the slider's minutes after the origin
//   place       { offsetMin, zone } from zoneOf(props of the chosen place), or null
//   mode        "local" or "utc" (the list's clock switch)
//   dayRefMs    the copy's reference time (S.clock.referenceMs), or null
//   before      true while the slider is before the first modelled line
//   weightNote  a short note on the line weight (I5), or null
// clock:     "9:42 pm PST", "18:07 UTC", "Mon 18:07 UTC", or null when the
//            origin time is not reported
// rest:      "15 h 00 min after the earthquake - modelled wave"
// valuetext: "9:42 pm PST, 15 h 00 min after the earthquake"
export function timeBarClock({ originMs = null, minutes = null, place = null, mode = "utc", dayRefMs = null, before = false, weightNote = null } = {}) {
  const elapsed = fmtDuration(minutes) + " after the earthquake";
  const tail = (before ? " - before the first modelled line" : " - modelled wave") + (weightNote ? "; " + weightNote : "");
  if (!finite(originMs)) {
    const said = elapsed + ", origin time not reported";
    return { clock: null, rest: said + tail, valuetext: said };
  }
  // No minutes, no time to show (fmtDuration already says "not reported").
  if (!finite(minutes)) return { clock: null, rest: elapsed + tail, valuetext: elapsed };
  const t = originMs + minutes * MIN;
  const local = mode === "local" && usablePlace(place);
  const offsetMin = local ? place.offsetMin : 0;
  const time = local ? clock12(t, offsetMin) + " " + place.zone.trim() : clock24(t, 0) + " UTC";
  const day = dayIndex(t, offsetMin);
  const otherDay = finite(dayRefMs) && dayIndex(dayRefMs, offsetMin) !== day;
  const clock = (otherDay ? shortDay(day) + " " : "") + time;
  return { clock, rest: elapsed + tail, valuetext: clock + ", " + elapsed };
}
