// Time parsing, formatting and countdowns.
// Record times come from the payloads and are never replaced by the clock.
// A missing or unreadable time is null and prints as "not reported".

export const NOT_REPORTED = "not reported";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

// ISO 8601 string -> epoch milliseconds, or null. Numbers pass through.
export function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// "2026-11-30 04:25 UTC"
export function fmtUtc(value, missing = NOT_REPORTED) {
  const ms = parseTime(value);
  if (ms === null) return missing;
  const d = new Date(ms);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) +
    " " + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + " UTC";
}

// "Nov 30 04:25 UTC" for tight rows. The day is kept because this event
// straddles a date change between UTC and the local zones.
export function fmtUtcShort(value, missing = NOT_REPORTED) {
  const ms = parseTime(value);
  if (ms === null) return missing;
  const d = new Date(ms);
  return MONTHS[d.getUTCMonth()] + " " + d.getUTCDate() + " " +
    pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + " UTC";
}

// "04:25 UTC"
export function fmtUtcClock(value, missing = NOT_REPORTED) {
  const ms = parseTime(value);
  if (ms === null) return missing;
  const d = new Date(ms);
  return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + " UTC";
}

// Whole minutes -> "12 min", "2 h 05 min".
export function fmtDuration(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return NOT_REPORTED;
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60);
  return h + " h " + pad2(m % 60) + " min";
}

// Age in seconds -> "45 s", "29 min", "2 h 04 min", "3 d 02 h".
export function fmtAge(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return NOT_REPORTED;
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return s + " s";
  const m = Math.round(s / 60);
  if (m < 60) return m + " min";
  if (m < 48 * 60) return Math.floor(m / 60) + " h " + pad2(m % 60) + " min";
  const h = Math.round(m / 60);
  return Math.floor(h / 24) + " d " + pad2(h % 24) + " h";
}

// Countdown to a modelled arrival time.
//   before: "in 1 h 12 min"
//   passed: "arrival time passed 12 min ago"
//   no arrival time or no reference time: says so, never a guess.
export function countdown(etaValue, nowMs) {
  const eta = parseTime(etaValue);
  // `short` is the same statement in fewer words, for a tight list row.
  if (eta === null) {
    return { state: "no_eta", minutes: null, text: "not estimated", short: "not estimated" };
  }
  if (nowMs === null || nowMs === undefined || !Number.isFinite(nowMs)) {
    return { state: "no_clock", minutes: null, text: "no reference time", short: "no reference time" };
  }
  const diffMin = (eta - nowMs) / 60000;
  if (diffMin > 0) {
    if (diffMin < 1) return { state: "before", minutes: diffMin, text: "in under 1 min", short: "in under 1 min" };
    // Round down: never tell a reader they have more time than they do.
    const t = "in " + fmtDuration(Math.floor(diffMin));
    return { state: "before", minutes: diffMin, text: t, short: t };
  }
  const ago = Math.floor(-diffMin);
  if (ago < 1) return { state: "passed", minutes: diffMin, text: "arrival time is now", short: "now" };
  return {
    state: "passed", minutes: diffMin,
    text: "arrival time passed " + fmtDuration(ago) + " ago",
    short: "passed " + fmtDuration(ago) + " ago"
  };
}

// Minutes between the event origin and a time. null when either is missing.
export function minutesAfterOrigin(value, originValue) {
  const t = parseTime(value);
  const o = parseTime(originValue);
  if (t === null || o === null) return null;
  return (t - o) / 60000;
}

// Where "now" comes from (CONTRACT section 0: the clock is allowed only for
// the now marker, countdowns and record age).
//
//   kind "server"   a polled API: state.server_time plus the time elapsed on
//                   a monotonic timer since that response arrived.
//   kind "recorded" a replay read from static files: the recorded
//                   state.server_time, frozen. Countdowns are measured from it
//                   and the UI says so.
//   kind "device"   a static copy of live data (a snapshot): this device's
//                   clock, because the copy cannot know how old it is.
//   kind "none"     no usable reference: no now marker and no countdowns.
//
// `monotonicNow` and `wallNow` are functions so tests can drive them.
export function makeClock({ mode, isStatic, serverTime, receivedAtMonotonicMs, monotonicNow, wallNow }) {
  const server = parseTime(serverTime);
  if (!isStatic) {
    if (server === null) return { kind: "none", referenceMs: null, now: () => null };
    return {
      kind: "server",
      referenceMs: server,
      now: () => server + (monotonicNow() - receivedAtMonotonicMs)
    };
  }
  if (mode === "replay") {
    if (server === null) return { kind: "none", referenceMs: null, now: () => null };
    return { kind: "recorded", referenceMs: server, now: () => server };
  }
  // A device clock that reads earlier than the time the copy was made is
  // provably wrong (the copy cannot come from the future). Countdowns are then
  // measured from the copy's own time, and the page says so. A clock that
  // reads later cannot be told from an old copy, and the page already says
  // when a copy may be out of date.
  const behind = () => server !== null && wallNow() < server - DEVICE_CLOCK_SLACK_MS;
  return {
    kind: "device",
    referenceMs: server,
    behind,
    now: () => (behind() ? server : wallNow())
  };
}

// How far behind the copy's own time a device clock may read before it is
// called wrong (clocks drift by seconds, not minutes).
export const DEVICE_CLOCK_SLACK_MS = 90 * 1000;

// One sentence that tells the reader what the countdowns are measured from.
export function clockNote(clock) {
  if (clock.kind === "server") {
    return "Countdowns follow the data service clock (" + fmtUtc(clock.now()) + ").";
  }
  if (clock.kind === "recorded") {
    return "Countdowns are measured from the recorded time " + fmtUtc(clock.referenceMs) +
      ", not from the current time.";
  }
  if (clock.kind === "device") {
    const taken = clock.referenceMs === null ? "at a time that was not reported" : "at " + fmtUtc(clock.referenceMs);
    if (typeof clock.behind === "function" && clock.behind()) {
      return "This copy was made " + taken + ". This device's clock reads earlier than that, so it is wrong: " +
        "countdowns are measured from the time the copy was made.";
    }
    return "This copy was made " + taken + ". Countdowns use this device's clock (" + fmtUtc(clock.now()) + ").";
  }
  return "No reference time was reported, so there is no now marker and no countdown.";
}
