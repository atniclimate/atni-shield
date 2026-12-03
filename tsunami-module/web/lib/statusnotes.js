// The status stack and its Details panel as plain data: the band, the notes
// in the order a reader needs them, the "+n more" rule, the freshness line,
// the coastal sentence and every part of Details. Pure functions, no DOM.
// web/ui/status.js draws what these return.
//
// Every word and level comes from the existing view builders (ui.js,
// status.js, coastal.js). Nothing here computes, raises or lowers a level:
// the band shows the bulletin's highest level as the API sends it, a chosen
// region's own level is a note beside it, and the model is only ever a note
// marked unofficial. A missing value is said in words. The device clock is
// used only to tell how old the copy is (liveChipView), never as a record time.

import { UNOFFICIAL_LABEL, compareLevels, levelRank, levelShort, modelLabel } from "./levels.js";
import { VERIFY_TEXT, contextChipView, coastalView, liveChipView, modelChipView, pillView, statusPanelView, tidyHeadline, tsunamiNamedView } from "./ui.js";
import { COASTAL_SEPARATE, coastalAbsenceView, coastalCountText, coastalCounts, coastalStatusRows, coastalStripView } from "./coastal.js";
import {
  LEDGER_REGIONS, LEDGER_TEXT, carriedSentence, comparisonView, eventView, layerWord, ledgerText, ledgerView, missingLayersText,
  modelErrorText, noModelView, officialContextView, officialTopLevel, regionWords, seriesLines, shownReading, sourceEdgeText, statusBarView, statusKey
} from "./status.js";
import { normalizeRegion, regionLabel } from "./sites.js";
import { fmtUtc, fmtUtcShort, parseTime } from "./time.js";
import { isNumber } from "./format.js";

export const VERIFY_URL = "https://www.tsunami.gov";
export { VERIFY_TEXT };

// ---- 1. Ink on a level colour ------------------------------------------------
// The level faces as tsunami.css declares them (--tsu-lvl-*). The band and
// every level badge take whichever ink reads better on the face; the test
// suite holds each pair to 4.5:1.

export const LEVEL_FACES = {
  warning: "#EF4444",
  advisory: "#F97316",
  watch: "#EAB308",
  information: "#9DB4FF",
  no_threat: "#22C55E",
  under_evaluation: "#A855F7",
  not_reported: "#2A3138",
  unknown: "#2A3138"
};
export const INKS = { dark: "#010B13", light: "#FFFFFF" };

function channel(v) {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// WCAG relative luminance of "#RRGGBB".
export function luminance(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
  if (!m) return null;
  return 0.2126 * channel(parseInt(m[1], 16)) + 0.7152 * channel(parseInt(m[2], 16)) + 0.0722 * channel(parseInt(m[3], 16));
}

export function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === null || lb === null) return null;
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

// { ink: "dark" | "light", color, ratio } for a level key. An unrecognised
// key is drawn on the "not reported" face, as the stylesheet does.
export function bandInk(levelKey) {
  const face = Object.prototype.hasOwnProperty.call(LEVEL_FACES, levelKey) ? LEVEL_FACES[levelKey] : LEVEL_FACES.unknown;
  const dark = contrastRatio(face, INKS.dark);
  const light = contrastRatio(face, INKS.light);
  return dark >= light
    ? { ink: "dark", color: INKS.dark, ratio: dark }
    : { ink: "light", color: INKS.light, ratio: light };
}

// ---- 2. Notes ----------------------------------------------------------------
// Each note is one sentence after a small static glyph:
//   struck amber  a source or the connection failed
//   half amber    part of the copy is older than the rest
//   dashed model  the unofficial model (tsunami.css --tsu-model-ink, pale rose)
//   hollow ink    a fact about the official message or the chosen region
// `long` holds the full words for Details. The order is fixed: what decides
// whether the reader can trust the page comes first (the connection, a newer
// build only partly loaded, the bulletin source, the message's own fields
// disagreeing, the model run), then the fact that the official message is
// about another earthquake (it changes what the band means beside a red
// wave line), then the unofficial model (it also explains the model's rings
// on the map), then the chosen region's own level.

export const NOTE_ORDER = ["conn", "partial", "bulletin", "fields", "model_error", "context", "model", "region"];

// The same order with the notes a state that carries the official ledger adds:
// the history of messages and the levels kept from the previous copy come
// right after the trust notes (they decide whether the level can be trusted),
// and another series in force comes before the fact that the newest message is
// about another earthquake. NOTE_ORDER keeps its older members and order, so a
// state without a ledger sorts as before.
export const NOTE_ORDER_LEDGER = ["conn", "partial", "bulletin", "history", "carried", "fields", "model_error", "series", "context", "model", "region"];

// The words of the ledger views (the table of the S1 contract, section 5).
export { LEDGER_TEXT };

// How many notes the stack shows before "+n more" (the rest are in Details,
// and "+n more" is a 44 px control that opens Details at the notes).
// narrow: under 48rem (phone); wide: 48rem and up (stacked tablet and rail).
// A phone shows two: with the live copy's two notes (another earthquake, the
// model higher) both are read on the first screen.
export const NOTE_SLOTS = { narrow: 2, wide: 2 };

function joinWords(list) {
  if (list.length <= 1) return list.join("");
  return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
}

const BULLETIN_WORD = { stale: "stale", unavailable: "unavailable" };

// The wave height method behind one region's model band, in words. From the
// places themselves when the conductor passes their views (siteViews: one
// method, or the methods that differ between places); otherwise the methods
// the payload names for its estimate, described in full under "Earthquake
// modelled here". Never a method that is not in the data.
function regionMethodText(state, region, views) {
  if (Array.isArray(views)) {
    const texts = [];
    for (const v of views) {
      if (!v || v.state !== region || !v.hasAmplitude || !v.amplitudeMethodText) continue;
      if (texts.indexOf(v.amplitudeMethodText) < 0) texts.push(v.amplitudeMethodText);
    }
    if (texts.length === 1) return texts[0];
    if (texts.length > 1) return "methods differ between places: " + texts.join("; ");
  }
  const keys = methodLabels(state).map((m) => m.key);
  return keys.length
    ? (keys.length === 1 ? "method " : "methods ") + joinWords(keys) + " (described under Earthquake modelled here)"
    : "method not reported";
}

// The wave height methods as the payload labels them: [{ key, label }].
function methodLabels(state) {
  const m = state && state.impact_summary && state.impact_summary.methods && typeof state.impact_summary.methods === "object"
    ? state.impact_summary.methods : null;
  if (!m) return [];
  const out = [];
  for (const key of Object.keys(m)) {
    const label = m[key] && typeof m[key].label === "string" ? m[key].label.trim() : "";
    out.push({ key, label: label || key + ": label not reported" });
  }
  return out;
}

// The places where an official message names `level`: its regions, its alert
// areas that are not cancellations, and "elsewhere", in words.
function namedAt(official, level) {
  const out = [];
  const levels = official.region_levels && typeof official.region_levels === "object" ? official.region_levels : {};
  for (const k of Object.keys(levels)) if (levels[k] === level) out.push(regionLabel(k) + " (region level)");
  for (const a of Array.isArray(official.areas) ? official.areas : []) {
    if (!a || a.level !== level) continue;
    if (!(a.cancelled_level === undefined || a.cancelled_level === null || a.cancelled_level === "")) continue;
    const text = typeof a.text === "string" && a.text.trim() ? a.text.trim() : "an alert area (its text is not reported)";
    out.push(text + " (alert area)");
  }
  if (official.elsewhere && official.elsewhere.level === level) out.push("areas elsewhere");
  return out;
}

// The names of the payloads a newer build could not deliver yet, as given.
function partialParts(partialBuild) {
  if (!Array.isArray(partialBuild)) return [];
  const out = [];
  for (const x of partialBuild) if (typeof x === "string" && x && out.indexOf(x) < 0) out.push(x);
  return out;
}

export function statusNotes(state, { region = "all", loading = false, connLost = false, connError = null, views = null, partialBuild = null } = {}) {
  const notes = [];
  const r = normalizeRegion(region);

  if (!state) {
    if (!loading) {
      notes.push({
        key: "conn", tone: "amber", glyph: "struck", door: "copy",
        text: "No data received: the official status is not shown here.",
        long: ["No data has been received from the data service" + (connError ? " (" + String(connError) + ")" : "") +
          ". This page does not substitute example data. Check tsunami.gov for the official status."]
      });
    }
    return notes;
  }

  if (connLost) {
    notes.push({
      key: "conn", tone: "amber", glyph: "struck", door: "copy",
      text: "Connection lost: showing the last data received.",
      long: ["The page could not reach its data service" + (connError ? " (" + String(connError) + ")" : "") +
        ". The status shown is the last one received and may be out of date. Check tsunami.gov."]
    });
  }

  // A newer build was read but some of its files could not be loaded yet:
  // the official status shown is the newer one; the parts named are from the
  // earlier update. Said here, in the stack, never as a banner that moves
  // the page.
  const parts = partialParts(partialBuild);
  if (parts.length) {
    const words = parts.map(layerWord);
    notes.push({
      key: "partial", tone: "amber", glyph: "half", door: "copy",
      text: "A newer official status is shown; these parts are still from the earlier update: " + joinWords(words) + ".",
      long: [
        "The page read a newer update and shows its official status. These parts of that update could not be loaded yet, " +
          "so the page still shows them from the earlier update: " + words.join("; ") + ".",
        "The page tries again at its next refresh. Check tsunami.gov for the official status."
      ]
    });
  }

  const official = state.official || null;
  // The message's own fields disagree: a region or alert area is named at a
  // higher level than the message's overall level. The band shows the
  // highest named (never a lower one); this says why it may differ from the
  // headline beside it.
  if (official) {
    const top = officialTopLevel(official);
    const c = compareLevels(top, official.max_level);
    if (c !== null && c > 0) {
      const where = namedAt(official, top);
      notes.push({
        key: "fields", tone: "ink", glyph: "hollow", door: "status",
        text: "The official message names " + levelShort(top) + " for some areas but " + levelShort(official.max_level) +
          " overall; the highest level named is shown. Check tsunami.gov.",
        long: [
          "The message's overall level is " + levelShort(official.max_level) + ". It names " + levelShort(top) +
            (where.length ? " for: " + where.join("; ") + "." : " for some areas."),
          "This page shows the highest level the message names and never a lower one. Check tsunami.gov for the official wording."
        ]
      });
    }
  }
  if (!official) {
    notes.push({
      key: "bulletin", tone: "amber", glyph: "struck", door: "status",
      text: "No official bulletin was received. Check tsunami.gov.",
      long: [statusBarView(state, "all").scopeNote]
    });
  } else if (statusKey(official.status) !== "ok") {
    const word = BULLETIN_WORD[statusKey(official.status)] || "in an unrecognised state";
    notes.push({
      key: "bulletin", tone: "amber", glyph: "struck", door: "status",
      text: "The official bulletin source is " + word + ": this may not be the latest message.",
      long: [statusBarView(state, "all").bulletinStatusText + "."]
    });
  }

  // The official ledger: how complete the message history is, the levels kept
  // from the previous copy, and other series still in force. All of it is
  // absent from a state without a ledger.
  const ledger = ledgerView(state);
  if (ledger) {
    const hs = ledger.history.state;
    if (hs === "incomplete" || hs === "rebuilt" || hs === "carried") {
      const text = LEDGER_TEXT["history." + hs];
      notes.push({
        key: "history", tone: hs === "rebuilt" ? "ink" : "amber", glyph: hs === "incomplete" ? "struck" : hs === "carried" ? "half" : "hollow",
        door: "copy", text, long: ledger.history.reason ? [text, ledger.history.reason] : [text],
        // Only a history that is incomplete is for the first screen.
        detailsOnly: hs !== "incomplete"
      });
    }
    for (const code of LEDGER_REGIONS) {
      const text = carriedSentence(state, code, ledger);
      if (!text) continue;
      const v = statusBarView(state, code);
      // One note per region, each with a key of its own ("carried:AK"): the page keeps one
      // list item per key. NOTE_ORDER_LEDGER places it by the part before the colon.
      notes.push({
        key: "carried:" + code, tone: "amber", glyph: "half", door: "status",
        text, long: [text, v.levelSource], label: LEDGER_TEXT["carried.label"], region: code, levelKey: v.levelKey, levelShort: v.levelShort
      });
    }
    let unkeyed = 0;
    for (const s of seriesLines(state)) {
      if (s.state !== "in_force" || !s.text) continue;
      // A message read without its series id has no key: number such rows so each keeps its own note.
      const key = s.key === null ? "list-" + (++unkeyed) : s.key;
      notes.push({ key: "series:" + key, tone: "ink", glyph: "hollow", door: "notes", text: s.text, long: s.lines.slice(), series: s.key });
    }
  }

  const merr = modelErrorText(state);
  if (merr) {
    notes.push({
      key: "model_error", tone: "amber", glyph: "struck", door: "model",
      text: "Model unavailable: the wave-front line and arrival times may be missing or out of date.",
      long: [merr]
    });
  }
  // Outside the modelled area: no model ran. Not a failure, so an ink note
  // with a hollow glyph, in the same place in the order as the failed note.
  const nomodel = noModelView(state);
  if (nomodel) {
    notes.push({
      key: "model_error", tone: "ink", glyph: "hollow", door: "model",
      text: nomodel.text,
      long: [nomodel.note, nomodel.more]
    });
  }

  const model = modelChipView(state);
  if (model.show) {
    // Each row carries the model's wave height as a range (comparisonView's
    // own words: the high end of the region's ranges) with its method, as
    // every model number must.
    const rows = comparisonView(state, "all").rows.filter((x) => x.higher).map((x) => {
      const methodText = regionMethodText(state, x.region, views);
      const rangeText = "Model wave height " + (x.amplitudeText === "not estimated" ? "not estimated" : x.amplitudeText) + ", " + methodText + ".";
      return {
        region: x.region,
        regionLabel: x.regionLabel,
        officialKey: x.officialKey,
        officialShort: x.officialShort,
        modelKey: x.modelKey,
        modelText: x.modelText,
        amplitudeText: x.amplitudeText,
        methodText,
        rangeText,
        text: x.regionLabel + ": official " + x.officialShort + ", model: " + x.modelText + " (unofficial). " + rangeText + " The official level stands."
      };
    });
    notes.push({
      key: "model", tone: "model", glyph: "dashed", door: "notes",
      // Region codes, as the arrival list's region switch names them; the
      // full names are in `long` and `rows`.
      text: "Model above official in " + joinWords(model.regions) + ", unofficial.",
      long: rows.map((x) => x.text).concat(["This tool's model never issues, raises or lowers an alert."]),
      rows,
      label: UNOFFICIAL_LABEL
    });
  }

  if (r !== "all" && (official || (ledger && statusBarView(state, r).hasOfficial))) {
    const v = statusBarView(state, r);
    const p = pillView(state, r);
    const long = [];
    // The newest message's own words for the region are only said when the
    // level shown comes from that message.
    if (p.headline && p.headline !== v.levelLong && v.levelFromNewest !== false) long.push(p.headline);
    long.push(v.scopeNote);
    if (v.levelSource) long.push(v.levelSource);
    notes.push({
      key: "region", tone: "ink", glyph: "hollow", door: "status",
      // A region no message gave a level for says so, never "official level NOT REPORTED".
      text: ledger && v.levelKey === "not_reported" ? v.levelSource : v.regionLabel + ": official level " + v.levelShort + ".",
      long,
      levelKey: v.levelKey,
      levelShort: v.levelShort
    });
  }

  const ctx = contextChipView(state);
  if (ctx.show) {
    const eq = official && official.earthquake ? official.earthquake : null;
    const mag = eq && isNumber(eq.magnitude) ? " (M " + eq.magnitude.toFixed(1) + ")" : "";
    const c = officialContextView(state);
    const long = [];
    if (c.note) long.push(c.note);
    if (c.second) {
      long.push(c.second.label + ": " + c.second.headline + " (" + c.second.center + ", " + c.second.message +
        ", issued " + c.second.issued + (c.second.final ? ", final message" : "") + ").");
    }
    notes.push({ key: "context", tone: "ink", glyph: "hollow", door: "notes", text: ctx.text + mag + ".", long });
  }

  const place = (n) => NOTE_ORDER_LEDGER.indexOf(String(n.key).split(":")[0]);
  notes.sort((a, b) => place(a) - place(b));
  return notes;
}

// Which notes the stack shows at a width: the first NOTE_SLOTS of them in
// NOTE_ORDER, so a note about trust (connection, bulletin, model unavailable)
// is never pushed out by a lower one, and a phone shows one note at most.
// The last note shown carries "+n more"; the rest are in Details. When the
// unofficial-model note is among those held back, the label names it, so the
// amber rings on the map stay explained on the first screen. "+n more" is
// kept on one line (a no-break space between the count and "more").
export const NBSP = String.fromCharCode(160);

// A stack row's sentence in the parts ui/status.js draws it in: `last` is the
// last word, kept on one line with the chevron; a magnitude ("M 7.4") is never
// split over two lines either (R-I12-034: at 375 and 390 px the red-line row
// broke between "M" and "7.4"). The words are not changed: pre + keep + post +
// last is the sentence as given. A magnitude that ends the sentence goes into
// `last` whole; one inside it is `keep`, drawn in a nowrap span.
export function chevronLineParts(text) {
  const t = text === null || text === undefined ? "" : String(text);
  let i = t.lastIndexOf(" ");
  if (i > 0 && /(^|\s)M $/.test(t.slice(0, i + 1)) && /^\d/.test(t.slice(i + 1))) i = t.lastIndexOf(" ", i - 1);
  const head = i < 0 ? "" : t.slice(0, i + 1);
  const last = i < 0 ? t : t.slice(i + 1);
  const m = /(^|\s)(M \d[\d.]*)/.exec(head);
  if (!m) return { pre: head, keep: "", post: "", last };
  const at = m.index + m[1].length;
  return { pre: head.slice(0, at), keep: m[2], post: head.slice(at + m[2].length), last };
}

export function noteSlots(notes, layout) {
  const list = Array.isArray(notes) ? notes : [];
  const slots = NOTE_SLOTS[layout] || NOTE_SLOTS.narrow;
  const shown = [];
  for (let i = 0; i < list.length && i < slots; i++) shown.push(i);
  const held = list.slice(shown.length);
  const more = held.length;
  const modelHeld = held.some((n) => n && n.key === "model");
  return {
    shown,
    more,
    moreAt: more && shown.length ? shown[shown.length - 1] : null,
    moreText: more ? "+" + more + NBSP + "more" + (modelHeld ? ", including the unofficial model" : "") : null
  };
}

// The "+n more" control, for one DOM that serves every width: its words at
// each width (null where no note is held back) and the index of the note it
// ends (the last one shown; NOTE_SLOTS are the same at both widths, so one
// place serves both).
export function moreRow(notes) {
  const list = Array.isArray(notes) ? notes : [];
  const n = noteSlots(list, "narrow");
  const w = noteSlots(list, "wide");
  return { narrow: n.moreText, wide: w.moreText, at: n.moreAt !== null ? n.moreAt : w.moreAt };
}

// For one DOM that serves every width: per note, whether it shows at each
// width and the "+n more" words it carries there (null when it carries none).
export function moreLabels(notes) {
  const list = Array.isArray(notes) ? notes : [];
  const n = noteSlots(list, "narrow");
  const w = noteSlots(list, "wide");
  return list.map((x, i) => ({
    narrowShown: n.shown.indexOf(i) >= 0,
    wideShown: w.shown.indexOf(i) >= 0,
    narrow: n.moreAt === i ? n.moreText : null,
    wide: w.moreAt === i ? w.moreText : null
  }));
}

// ---- 3. How current the copy is ---------------------------------------------
// liveChipView's words exactly. A copy that is not live, or may be out of
// date, carries the amber half glyph.
export function freshLine(state, { isStatic = false, nowMs = null, loading = false } = {}) {
  if (!state) {
    return loading
      ? { text: "Loading the official status", tone: "ink", glyph: "empty", stale: false }
      : { text: "Data time not reported", tone: "amber", glyph: "struck", stale: false };
  }
  const live = liveChipView(state, { isStatic, nowMs });
  if (live.show) {
    if (live.stale) return { text: live.short, tone: "amber", glyph: "half", stale: true };
    if (!live.auto) return { text: live.short, tone: "amber", glyph: "half", stale: false };
    return { text: live.short, tone: "ink", glyph: "solid", stale: false };
  }
  return {
    text: parseTime(state.data_as_of) === null ? "Data time not reported" : "Data as of " + fmtUtcShort(state.data_as_of),
    tone: "ink", glyph: "solid", stale: false
  };
}

// ---- 4. The coastal sentence ----------------------------------------------------
// Two lines from coastalStripView: the most serious group with its regions,
// then the other groups and the issuers. Tone "warning" | "advisory" |
// "problem"; never a tsunami level colour.
export function coastalLine(state) {
  const v = coastalStripView(state);
  if (!v.show) return { show: false, tone: null, line1: null, line2: null };
  if (v.tone === "problem") {
    return { show: true, tone: "problem", kind: null, line1: v.lead + ".", line2: v.problems.join(" "), sr: COASTAL_SEPARATE };
  }
  const missing = coastalAbsenceView(state).missing;
  const parts = v.rest.slice();
  if (v.issuerText) parts.push(v.issuerText);
  if (missing.length) parts.push("Not checked: " + missing.join("; "));
  return {
    show: true,
    tone: v.tone === "warning" ? "warning" : "advisory",
    kind: v.tone,
    line1: v.lead + ": " + v.leadWhere,
    line2: parts.join(". ") + ".",
    sr: COASTAL_SEPARATE
  };
}

// ---- 4b. The tsunami box ----------------------------------------------------------
// At a level that asks no action (information, no threat) the top of the
// stack is a box in tsunami.gov's own words. It says "No Tsunami Warning,
// Advisory, Watch, or Threat" only when that is confirmed for this copy: the
// official feed was read at the last update, this copy is current, the page
// reached its data, and no other official source lists a tsunami alert.
// Otherwise it says the status is not confirmed and why, and points to
// tsunami.gov. Never a guess.
export const QUIET_LEVELS = ["information", "no_threat"];
export const NO_ALERT_TEXT = "No Tsunami Warning, Advisory, Watch, or Threat";
export const AREA_TEXT = "AK, BC, WA, OR and CA";
const CENTERS = { NTWC: "NTWC", PTWC: "PTWC" };

export function tsunamiBoxView(state, levelKey, { stale = false, connLost = false } = {}) {
  if (QUIET_LEVELS.indexOf(levelKey) < 0 || !state) return { show: false, confirmed: false, title: null, sub: null };
  const off = state.official && typeof state.official === "object" ? state.official : null;
  const zones = off && off.zones && typeof off.zones === "object" ? Object.values(off.zones) : [];
  const zoneAlert = zones.some((z) => { const r = levelRank(z); return r !== null && r >= levelRank("watch"); });
  let reason = null;
  if (connLost) reason = "The page could not reach its data at the last try.";
  else if (stale) reason = "This copy may be out of date.";
  else if (!off || off.status !== "ok") reason = "The official feed could not be read at the last update.";
  else if (tsunamiNamedView(state).show || zoneAlert) reason = "Another official source lists a tsunami alert.";
  if (reason) return { show: true, confirmed: false, title: "Tsunami status not confirmed", sub: reason + " Check tsunami.gov." };
  // With the official ledger the quiet words need one more thing: a level for
  // every region, none of them under evaluation, a message history that could
  // be read, and the NWS alert list read. A region with no level is not "clear".
  const ledger = ledgerView(state);
  if (ledger) {
    const readings = LEDGER_REGIONS.map((c) => ({ code: c, level: shownReading(state, c, ledger).level }));
    const evaluating = readings.filter((x) => x.level === "under_evaluation").map((x) => x.code);
    const missing = readings.filter((x) => x.level === "not_reported").map((x) => x.code);
    let why = null;
    if (evaluating.length) why = ledgerText("box.under_evaluation", { regions: regionWords(evaluating) });
    else if (missing.length) why = ledgerText("box.region_not_reported", { regions: regionWords(missing) });
    else if (ledger.history.state === "incomplete") why = LEDGER_TEXT["box.history_incomplete"];
    // "No other official source lists a tsunami alert" is not known when the
    // NWS alert list was not read at this build.
    else if (ledger.zonesRead === false) why = LEDGER_TEXT["box.zones_not_read"];
    if (why) return { show: true, confirmed: false, title: LEDGER_TEXT["box.title"], sub: why };
  }
  const center = CENTERS[String(off.center || "").toUpperCase()] || (off.center ? String(off.center) : "the warning center");
  const when = parseTime(off.issued) === null ? "message time not reported" : "message " + fmtUtcShort(off.issued);
  return {
    show: true, confirmed: true, title: NO_ALERT_TEXT,
    sub: "For " + AREA_TEXT + ". tsunami.gov, " + center + " " + when + "."
  };
}

// ---- 5. The stack ---------------------------------------------------------------
// Everything the stack draws, from the model update() receives.
// The headline under the band when the state carries the official ledger. The
// newest message's own headline stands when the level shown comes from that
// message. When it comes from another series, or is kept from the previous
// copy, the headline is that message's own words (or the level's name when the
// ledger holds no headline for it) followed by the message it comes from.
// Null without a ledger: the headline is then the pill's, as before.
function ledgerHeadline(state, p) {
  const L = ledgerView(state);
  if (!L) return null;
  const v = statusBarView(state, "all");
  let head = p.text;
  if (v.levelFromNewest === false || v.carried === true) {
    const base = v.levelFromNewest === false ? (tidyHeadline(v.levelHeadline) || v.levelLong) : p.text;
    head = base + (/[.!?]$/.test(base) ? "" : ".") + " " + v.levelSource;
  }
  if (p.levelKey === "under_evaluation") {
    // Said in the present tense only of a region whose evaluation was read at this update. A
    // level kept from the previous copy has its carried note, which says where it comes from.
    const where = LEDGER_REGIONS.filter((c) => {
      const x = shownReading(state, c, L);
      return x.level === "under_evaluation" && x.carried !== true;
    });
    if (where.length) head += (/[.!?]$/.test(head) ? "" : ".") + " " + ledgerText("box.under_evaluation", { regions: regionWords(where) });
  }
  return { text: head, source: v.levelSource || null, history: L.history.state };
}

// The stack and every note, including the notes that are only for Details.
function buildStack(m) {
  const model = m || {};
  const state = model.state || null;
  const deviceNow = isNumber(model.deviceNowMs) ? model.deviceNowMs : (isNumber(model.nowMs) ? model.nowMs : null);
  // The band is the bulletin's highest level, whatever region is chosen: the
  // band never shows less than the official status.
  const p = pillView(state, "all", { loading: !!model.loading && !state });
  const flags = p.flags.filter((f) => f.key === "flag" || f.key === "unknown").map((f) => f.text);
  const allNotes = statusNotes(state, {
    region: model.region, loading: !!model.loading, connLost: !!model.connLost, connError: model.connError || null,
    views: Array.isArray(model.views) ? model.views : null, partialBuild: model.partialBuild || null
  });
  // A note kept for Details does not take a place on the first screen.
  const notes = allNotes.some((n) => n.detailsOnly) ? allNotes.filter((n) => !n.detailsOnly) : allNotes;
  const lh = ledgerHeadline(state, p);
  const ink = bandInk(p.levelKey);
  // No map (the library or the style failed): there is no red line to explain.
  // Outside the modelled area no model ran, so there is no red line either.
  const wave = !model.noMap && !noModelView(state) && typeof model.waveText === "string" && model.waveText.trim() ? model.waveText.trim() : null;
  const fresh = freshLine(state, { isStatic: !!model.isStatic, nowMs: deviceNow, loading: !!model.loading });
  const box = tsunamiBoxView(state, p.levelKey, { stale: !!fresh.stale, connLost: !!model.connLost });
  const view = {
    band: { levelKey: p.levelKey, levelShort: p.levelShort, levelLong: p.levelLong, flags, ink: ink.ink },
    headline: lh ? lh.text : p.text,
    notes,
    more: moreLabels(notes),
    moreRow: moreRow(notes),
    fresh,
    // A copy that may be out of date says so right under the band, before
    // the headline; otherwise the line sits under the notes.
    freshLead: !!fresh.stale,
    coastal: coastalLine(state),
    // The tsunami box (quiet levels) and one row per coastal product in force.
    box,
    coastalRows: coastalStatusRows(state),
    wave: { show: !!wave, text: wave },
    verify: { text: VERIFY_TEXT, short: "tsunami.gov", href: VERIFY_URL }
  };
  // With a ledger: the message the level comes from, in words, and how
  // complete the message history is. A state without a ledger gets neither
  // key, so its view is exactly as it was.
  if (lh) {
    view.source = lh.source;
    view.history = lh.history;
  }
  return { view, allNotes };
}

export function stackView(m) {
  return buildStack(m).view;
}

// ---- 5b. What a screen reader hears ---------------------------------------------
// The stack itself is not a live region (its links, buttons and freshness
// line would be re-read on every rebuild). Two hidden regions speak instead:
// a polite one when the official level, the message's flags or its headline
// change, and once when the copy turns "May be out of date"; an assertive one
// only when the official level rises. The first update sets the baseline and
// says nothing; a region change, the 5 s tick or a rebuild with the same
// words say nothing.

export function spokenStatus(v) {
  if (!v || !v.band) return "";
  const head = String(v.headline || "").trim();
  return "Official tsunami status: " + v.band.levelShort + "." +
    (v.band.flags.length ? " " + v.band.flags.join(", ") + "." : "") +
    (head ? " " + head + (/[.!?]$/.test(head) ? "" : ".") : "");
}

// `prev` and `next` are stackView results (prev null at the first update).
// Returns { polite, assertive } (either may be null) or null.
export function statusChange(prev, next) {
  if (!prev || !next) return null;
  const before = spokenStatus(prev);
  const said = spokenStatus(next);
  let polite = null;
  let assertive = null;
  if (said !== before) {
    const a = levelRank(prev.band.levelKey);
    const b = levelRank(next.band.levelKey);
    if (a !== null && b !== null && b > a) assertive = said;
    else polite = said;
  }
  if (next.fresh && next.fresh.stale && !(prev.fresh && prev.fresh.stale)) {
    const t = String(next.fresh.text) + ".";
    polite = polite ? polite + " " + t : t;
  }
  return polite || assertive ? { polite, assertive } : null;
}

// ---- 6. Details ---------------------------------------------------------------
// The headed parts of the Details panel, in order. Keys are what
// createStatus().openAt(key) accepts.
export const DETAIL_PARTS = [
  { key: "status", title: "Official message" },
  { key: "notes", title: "Notes" },
  { key: "coastal", title: "Other official coastal alerts" },
  { key: "copy", title: "About this copy" },
  { key: "model", title: "Earthquake modelled here" }
];

export const STANDING = "Official status wins. This tool never issues, cancels or downgrades an alert.";

export function detailsView(m) {
  const model = m || {};
  const state = model.state || null;
  const built = buildStack(model);
  const stack = built.view;
  const deviceNow = isNumber(model.deviceNowMs) ? model.deviceNowMs : (isNumber(model.nowMs) ? model.nowMs : null);

  // Official message. The context lines (another earthquake, the modelled
  // earthquake's own last message) are in Notes, so the bulletin's items are
  // taken without them.
  const sp = statusPanelView(state, "all");
  const items = state ? statusPanelView(Object.assign({}, state, { official_context: null }), "all").items : [];
  const status = {
    levelKey: sp.levelKey,
    levelShort: sp.levelShort,
    levelLong: sp.levelLong,
    headline: sp.headline || "Headline not reported",
    flags: (sp.flags || []).slice(),
    message: sp.center + ", " + sp.message + ", issued " + sp.issued + (sp.issuedText ? " (" + sp.issuedText + ")" : ""),
    facts: [
      ["Data as of", sp.dataAsOf],
      ["Bulletin source", String(sp.bulletinStatusText).replace(/^Bulletin source: /, "")]
    ],
    items,
    sourceUrl: sp.sourceUrl
  };

  // Other official coastal alerts.
  const cv = coastalView(state);
  const absence = coastalAbsenceView(state);
  const counts = coastalCounts(model.coastalIndex || null);
  const ca = state && state.coastal_alerts ? state.coastal_alerts : null;
  const coastal = {
    intro: "From the US National Weather Service and Environment Canada, for coastal flooding, high surf and storm surge. " +
      "These are not tsunami alerts and do not change the tsunami status.",
    items: cv.items.map((a) => ({
      kind: a.kind,
      product: a.product,
      title: a.event + ", " + a.until,
      issuer: a.issuer + (a.region ? ", " + a.region : ""),
      area: a.area,
      headline: a.headline,
      instruction: a.instruction,
      url: a.url,
      linkText: a.url ? "Full alert text (" + a.issuer + ")" : null
    })),
    countText: coastalCountText(counts),
    placesCount: counts.total,
    absence: absence.text,
    problems: cv.problems.slice(),
    checked: ca && parseTime(ca.retrieved_at) !== null ? "Checked " + fmtUtc(ca.retrieved_at) + "." : null
  };

  // About this copy.
  const live = liveChipView(state, { isStatic: !!model.isStatic, nowMs: deviceNow });
  const copyLines = [];
  if (!state) copyLines.push(model.loading ? "The official status is loading." : "No data has been received.");
  else if (live.show) for (const l of live.lines) copyLines.push(l);
  else copyLines.push("Live data from the data service. Data as of " + fmtUtc(state.data_as_of) + ".");
  if (model.connLost && state) {
    copyLines.push("The connection to the data service was lost" + (model.connError ? " (" + String(model.connError) + ")" : "") +
      ". The page shows the last data received.");
  }
  const missing = model.loading ? null : missingLayersText(model.loadErrors || null);
  if (missing) copyLines.push(missing);
  // How complete the message history is, when it is not entirely.
  const ledger = ledgerView(state);
  if (ledger && ledger.history.state !== "complete") {
    copyLines.push(LEDGER_TEXT["history." + ledger.history.state]);
    if (ledger.history.reason) copyLines.push(ledger.history.reason);
  }
  const copy = { fresh: stack.fresh, lines: copyLines };

  // The earthquake this tool models, and which of its models draws what: the
  // wave-front line and the arrival times come from the travel-time model; the
  // model bands from the wave height estimate (the high end of each place's
  // range against the payload's two limits, impact_summary.thresholds), whose
  // methods the payload names. Limits and method labels are read, never assumed.
  const ev = eventView(state);
  const merr = modelErrorText(state);
  const th = state && state.impact_summary && state.impact_summary.thresholds ? state.impact_summary.thresholds : null;
  // The band limits in metres, named by the model's own band words (lib/levels.js
  // modelLabel), never by an official level's name (rule 1).
  const thText = th && isNumber(th.advisory_m) && isNumber(th.warning_m)
    ? "two thresholds (" + modelLabel("warning") + " from " + th.warning_m.toFixed(2) + " m, " + modelLabel("advisory") + " from " +
      th.advisory_m.toFixed(2) + " m, " + modelLabel("information") + " below " + th.advisory_m.toFixed(2) + " m)"
    : "two thresholds (not reported in this copy)";
  const methods = methodLabels(state);
  const nomodel = noModelView(state);
  const quake = {
    text: ev
      ? ev.magnitudeText + ", " + ev.place + ". Origin " + ev.originText + ". Depth " + ev.depthText + ". USGS " + ev.eventId + " (" + ev.reviewText + ")."
      : "Earthquake record: not reported.",
    sourceUrl: ev ? ev.sourceUrl : null,
    about: nomodel ? [nomodel.note, nomodel.more] : [
      "The wave-front line and the arrival times come from this tool's own travel-time model.",
      // The grid edge, only when the record says so (lib/status.js sourceEdgeText).
      ...(sourceEdgeText(state) ? [sourceEdgeText(state)] : []),
      "The model bands come from its wave height estimate: the high end of each place's estimated range, set against " + thText + ".",
      methods.length ? "Wave height methods:" : "Wave height methods: not reported."
    ],
    methods: nomodel ? [] : methods.map((m) => m.label),
    official: "None of this is official.",
    label: UNOFFICIAL_LABEL,
    error: merr
  };

  const labels = state && state.labels ? state.labels : {};
  const details = {
    title: "Official status",
    status,
    // Every note, including the ones the first screen leaves out.
    notes: built.allNotes,
    coastal,
    copy,
    model: quake,
    verify: stack.verify,
    standing: typeof labels.official_first === "string" && labels.official_first.trim() ? labels.official_first.trim() : STANDING
  };
  // With a ledger: where each level comes from, and the series worth a line.
  if (ledger) {
    details.levels = LEDGER_REGIONS.map((c) => {
      const v = statusBarView(state, c);
      return { region: c, regionLabel: v.regionLabel, levelKey: v.levelKey, levelShort: v.levelShort, carried: v.carried === true, source: v.levelSource };
    });
    details.series = seriesLines(state);
    details.history = { state: ledger.history.state, reason: ledger.history.reason };
  }
  return details;
}

// ---- 7. The slim bar past the map ---------------------------------------------
// Whether the pin (createStatus().pin) shows, from live rectangles (as
// getBoundingClientRect gives them) of the map stage and the status stack,
// and the view's top and bottom. Only once the stage has scrolled up and
// away (its top above the view, less than PIN_RATIO of its height still in
// view) and none of the stack is on screen. A stage still below the fold
// (under a tall stack at 200 percent text) never pins, so the pin never
// covers the stack it stands in for. Decided from geometry, not from an
// observer entry: a jump from above the stage to below it (a scroll restore,
// a fling, a link into the sections) changes no intersection of the stage.
export const PIN_RATIO = 0.15;

export function pinWanted(stage, stack, view) {
  if (!stage || !(stage.height > 0) || !view) return false;
  if (!(stage.top < view.top)) return false;
  const visible = Math.max(0, Math.min(stage.bottom, view.bottom) - Math.max(stage.top, view.top));
  if (visible >= PIN_RATIO * stage.height) return false;
  if (stack && stack.height > 0 && stack.bottom > view.top && stack.top < view.bottom) return false;
  return true;
}
