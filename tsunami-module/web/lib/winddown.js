// The wind-down of the model marks on the page (owner, 2026-12-01: "Fade only,
// now"). One pure function says whether the marks of the modelled earthquake
// are drawn faint, why, and in which words. Nothing is removed and nothing
// leaves by itself: the answer is decided again from the records of every
// payload, so a later payload where neither condition holds draws the marks at
// full strength again.
//
// A, the official record: the modelled earthquake's own series has a
//   cancellation or a final message. It is read from state.official when
//   official_context.event_match is true, or from
//   official_context.modelled_event_official. The page does no matching of its
//   own: a cancellation of another earthquake never fades this one, and a
//   missing context or flag never fades.
// B, the windows (guarded form): every modelled first-arrival window ends
//   before the copy's own data time (data_as_of, a record time), and no
//   official watch, advisory or warning is in force. That is: the top level
//   the page shows (shownTop) is information or no threat, and the modelled
//   earthquake's own last message, when it is not a cancellation or a final
//   message, names no higher level either, and the page's tsunami box confirms
//   the quiet status (an NWS zone alert, a tsunami-named alert, an unread feed
//   or an unread NWS list stops it). A missing data time, no window, or an
//   official level that was not read never fades. Waves continue for hours
//   after a first arrival, so the model front does not go faint while an
//   official alert stands.
// When both hold, A's words are used.
//
// The device clock is never read: the function takes no clock, and every time
// in its words is a record time printed with its date (fmtUtcShort). Level
// functions are read only here, never written to (a recorded deviation from
// MULTI_EVENT_DESIGN 6 rule 5); the official views never receive this result.
// Only model marks and model words change. The unofficial label, the
// side-by-side official and model text and every official mark stay as they
// are.

import { fmtUtcShort, parseTime } from "./time.js";
import { RANGE_NOT_ESTIMATED, arrivalWindow, originMsOf } from "./arrivals.js";
import { eventView, officialTopLevel, shownTop } from "./status.js";
import { tsunamiBoxView } from "./statusnotes.js";
import { plateMagnitude } from "./plate.js";

const DAY = 86400000;
// The official levels under which a window may fade the marks (guarded form).
const QUIET = ["information", "no_threat"];
const CENTRE_MISSING = "warning centre not reported";
const TIME_MISSING = "time not reported";
const NUMBER_MISSING = "message number not reported";
const KEPT = "Model lines and rings are kept for reference, drawn faint.";

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const textOf = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function full() {
  return { faint: false, reason: null, basis: null, short: null, sentence: null, keyText: null };
}

// ---- A: the official record ------------------------------------------------------

// The record that holds A, or null.
function endingRecord(state) {
  const ctx = isObj(state.official_context) ? state.official_context : null;
  if (!ctx) return null;
  const off = isObj(state.official) ? state.official : null;
  if (ctx.event_match === true && off && (off.cancelled === true || off.final === true)) return off;
  const own = isObj(ctx.modelled_event_official) ? ctx.modelled_event_official : null;
  if (own && (own.cancelled === true || own.final === true)) return own;
  return null;
}

// The modelled earthquake in the short words: its magnitude as the plate prints
// it ("the M 7.4"), so the row beside "Official message is for another
// earthquake (M 5.1)" says which earthquake's alert ended. A magnitude that is
// not reported is "this earthquake", never a guess.
function quakeName(state) {
  const mag = plateMagnitude(eventView(state));
  return mag ? "the " + mag : "this earthquake";
}

function recordView(rec, quake) {
  const reason = rec.cancelled === true ? "cancelled" : "final";
  const center = textOf(rec.center);
  const n = rec.message_number;
  const number = (typeof n === "number" && Number.isFinite(n)) ? n : textOf(n);
  const issued = parseTime(rec.issued) === null ? null : rec.issued;
  const what = reason === "cancelled"
    ? (center ? center + " cancelled the alert for " + quake : "the alert for " + quake + " was cancelled (" + CENTRE_MISSING + ")")
    : (center ? center + " sent its final message for " + quake : "the final message for " + quake + " was sent (" + CENTRE_MISSING + ")");
  const short = "Wave-front line, faint: " + what + "; model kept for reference, unofficial";
  // A missing part is said in the closing brackets, never filled in.
  const said = [number === null ? NUMBER_MISSING : "message " + number];
  if (!center) said.push(CENTRE_MISSING);
  if (issued === null) said.push(TIME_MISSING);
  const head = reason === "cancelled"
    ? (center ? center + " cancelled the alert for this earthquake" : "The alert for this earthquake was cancelled")
    : (center ? center + " sent its final message for this earthquake" : "The final message for this earthquake was sent");
  const sentence = head + (issued === null ? "" : " at " + fmtUtcShort(issued)) + " (" + said.join("; ") + ").";
  return {
    faint: true, reason,
    basis: { center, number, issued, lastWindow: null, dataAsOf: null },
    short, sentence, keyText: sentence + " " + KEPT
  };
}

// ---- B: the windows, guarded ------------------------------------------------------

// The window that ends last among the raw site properties, or null when no
// place has one. A window that cannot be right (arrivalWindow has false) is
// not a window. `end` is the later of the model's end and the printed end, so
// the words never call a data time "later" than an end it prints as equal.
function lastWindow(state, propsList) {
  if (!propsList || typeof propsList === "string" || typeof propsList[Symbol.iterator] !== "function") return null;
  const origin = originMsOf(state);
  let last = null;
  for (const p of propsList) {
    if (!isObj(p)) continue;
    const w = arrivalWindow(p, undefined, origin);
    if (!w.has) continue;
    const end = Math.max(w.endMs, w.toMs);
    if (last === null || end > last.end) last = { end, fromMs: w.fromMs, toMs: w.toMs, ranged: w.ranged };
  }
  return last;
}

// True only while no official watch, advisory or warning is in force, as far
// as the records say. An unread level is not quiet: the page's own tsunami box
// must confirm the quiet status (tsunamiBoxView: the official feed read, no NWS
// zone at Watch or higher, no tsunami-named NWS or ECCC alert, and with the
// ledger every region read and the NWS alert list read). The box is asked
// without the stale and connection flags, which come from the device clock.
function noAlertInForce(state) {
  const top = shownTop(state).level;
  if (QUIET.indexOf(top) < 0) return false;
  if (tsunamiBoxView(state, top).confirmed !== true) return false;
  const ctx = isObj(state.official_context) ? state.official_context : null;
  const own = ctx && isObj(ctx.modelled_event_official) ? ctx.modelled_event_official : null;
  // Here `own` is never a cancellation or final message (A would hold).
  return !own || QUIET.indexOf(officialTopLevel(own)) >= 0;
}

// "Nov 30 11:26 to 11:46 UTC"; "Nov 30 23:50 to Dec 1 00:10 UTC" across a UTC day.
function windowText(w) {
  const from = fmtUtcShort(w.fromMs);
  const to = fmtUtcShort(w.toMs);
  const sameDay = Math.floor(w.fromMs / DAY) === Math.floor(w.toMs / DAY);
  return from.replace(/ UTC$/, "") + " to " + (sameDay ? to.split(" ").slice(2).join(" ") : to);
}

function windowsView(state, propsList) {
  const dataMs = parseTime(state.data_as_of);
  if (dataMs === null) return null;
  const last = lastWindow(state, propsList);
  if (last === null || !(dataMs > last.end)) return null;
  if (!noAlertInForce(state)) return null;
  const lead = last.ranged
    ? "The last modelled first-arrival window for this earthquake was " + windowText(last)
    : "The last modelled first-arrival time for this earthquake was " + fmtUtcShort(last.fromMs) + ", " + RANGE_NOT_ESTIMATED;
  const sentence = lead + " (model, travel time; unofficial). This copy's data time is later (" +
    fmtUtcShort(dataMs) + "). Waves can continue for many hours after a first arrival.";
  return {
    faint: true, reason: "windows",
    basis: {
      center: null, number: null, issued: null,
      lastWindow: { fromMs: last.fromMs, toMs: last.toMs, ranged: last.ranged },
      dataAsOf: state.data_as_of
    },
    short: "Wave-front line, faint: modelled first windows are before the data time; unofficial",
    sentence, keyText: sentence + " " + KEPT
  };
}

// ---- the one entry point ------------------------------------------------------------

// state: the status payload (or null). propsList: the raw site properties
// (feature.properties, an array or any iterable), not site views: a view
// carries no window ends. Without propsList only A is read.
//   { faint, reason: "cancelled" | "final" | "windows" | null,
//     basis: { center, number, issued, lastWindow: { fromMs, toMs, ranged } | null, dataAsOf } | null,
//     short, sentence, keyText }
// short: the wave row and .wave-sub words; A's name the modelled earthquake by
// its plate magnitude (B's say "modelled", which is only ever that earthquake,
// and state no official status). sentence: the basis in words.
// keyText: the Key row (sentence plus what is drawn). All three are null when
// the marks are at full strength.
export function fadeView(state, propsList) {
  if (!isObj(state)) return full();
  const rec = endingRecord(state);
  if (rec) return recordView(rec, quakeName(state));
  return windowsView(state, propsList) || full();
}
