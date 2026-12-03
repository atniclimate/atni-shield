// Alert level vocabulary for display (CONTRACT section 0, "Levels").
// The UI never computes a level. These helpers only label, order and compare
// the values the API sends.

export const UNOFFICIAL_LABEL = "UNOFFICIAL MODEL ESTIMATE - verify with tsunami.gov";

// Ranked levels, low to high.
export const LEVEL_ORDER = ["no_threat", "information", "watch", "advisory", "warning"];

// Official values that carry no rank.
export const UNRANKED_LEVELS = ["under_evaluation", "not_reported"];

const SHORT = {
  warning: "WARNING",
  advisory: "ADVISORY",
  watch: "WATCH",
  information: "INFORMATION",
  no_threat: "NO THREAT",
  under_evaluation: "UNDER EVALUATION",
  not_reported: "NOT REPORTED"
};

const LONG = {
  warning: "Tsunami Warning",
  advisory: "Tsunami Advisory",
  watch: "Tsunami Watch",
  information: "Tsunami Information Statement",
  no_threat: "No tsunami threat",
  under_evaluation: "Under evaluation",
  not_reported: "Not reported"
};

// The class of a level, the same for an official level and for the model's own
// band (index of MODEL_CLASS_WORDS; lib/frontstrength.js draws the wave-front
// line's strength by it): 2 Warning, 1 Advisory or Watch, 0 below.
export const LEVEL_CLASS = { warning: 2, advisory: 1, watch: 1, information: 0, no_threat: 0 };
export function levelClassOf(level) {
  return typeof level === "string" && Object.prototype.hasOwnProperty.call(LEVEL_CLASS, level) ? LEVEL_CLASS[level] : null;
}

// The model's own band in words that name no official level (rule 1; the owner's
// answer of 2026-12-02, item 6), a colour mark in the wave-front line's colour of
// the band's class (tsunami.css --tsu-front-0/1/2), and one footnote on the panel.
// One place: the owner may change these words here.
export const MODEL_CLASS_WORDS = ["lower", "middle", "higher"];
// The model's colours by class (palette D2): the wave-front line (lib/frontstrength.js
// FRONT_COLOURS.cls), a model stand-in mark on the map (lib/marks.js mk-standin) and the
// list's mark (tsunami.css --tsu-front-0/1/2, the same values). Never an official colour.
export const MODEL_CLASS_COLOURS = ["#A8939B", "#C98A99", "#FF6890"];
// The same three classes drawn faint (a cancelled or ended model, lib/winddown.js): opaque
// colours, darker and quieter, so the steps stay apart where an opacity would grey them into
// one (tsunami.css --tsu-front-0f/1f/2f, the same values). Never an official colour.
export const MODEL_CLASS_FAINT = ["#81777B", "#9B6F7A", "#C66293"];
export const MODEL_LABEL_LEAD = "Model: ";
// The mark's text alternative, by class (the words beside it carry the meaning).
export const MODEL_MARK_ALT = ["grey-rose mark", "dusty rose mark", "rose mark"];
export const MODEL_FOOTNOTE = "Rose marks and the wave-front line are unofficial model estimates. Verify with tsunami.gov.";

// "Model: middle" for a band with a class, else null.
export function modelLabel(band) {
  const c = levelClassOf(band);
  return c === null ? null : MODEL_LABEL_LEAD + MODEL_CLASS_WORDS[c];
}

// Display order, most urgent first. Unranked values sit where a reader needs
// them: "under evaluation" is unresolved, so it is listed above "no threat".
const DISPLAY_ORDER = [
  "warning", "advisory", "watch", "information", "under_evaluation", "no_threat", "not_reported"
];

export function isKnownLevel(level) {
  return typeof level === "string" && Object.prototype.hasOwnProperty.call(SHORT, level);
}

// Rank 0..4 for ranked levels, null for unranked, missing or unknown values.
export function levelRank(level) {
  const i = LEVEL_ORDER.indexOf(level);
  return i === -1 ? null : i;
}

// A key that is safe to use in a class name or a map style expression.
// null and undefined are "not_reported". An unrecognised string is "unknown",
// so a new value from the API is shown as itself and never as a known level.
export function levelKey(level) {
  if (level === null || level === undefined || level === "") return "not_reported";
  return isKnownLevel(level) ? level : "unknown";
}

export function levelShort(level) {
  const key = levelKey(level);
  if (key === "unknown") return "UNRECOGNISED LEVEL: " + String(level);
  return SHORT[key];
}

export function levelLong(level) {
  const key = levelKey(level);
  if (key === "unknown") return "Unrecognised level: " + String(level);
  return LONG[key];
}

// Model bands are information, advisory, warning or null: said by class
// ("higher", "middle", "lower"), never by an official level's name.
export function modelBandLabel(band) {
  if (band === null || band === undefined || band === "") return "not estimated";
  const c = levelClassOf(band);
  if (c !== null) return MODEL_CLASS_WORDS[c];
  return "unrecognised band: " + String(band);
}

// Negative when a ranks below b, positive when above, 0 when equal, and null
// when either side has no rank (no ordering can be stated).
export function compareLevels(a, b) {
  const ra = levelRank(a);
  const rb = levelRank(b);
  if (ra === null || rb === null) return null;
  return ra - rb;
}

// Position for lists and legends, most urgent first.
export function displayOrder(level) {
  const i = DISPLAY_ORDER.indexOf(levelKey(level));
  return i === -1 ? DISPLAY_ORDER.length : i;
}

export function levelsForLegend() {
  return DISPLAY_ORDER.map((level) => ({ key: level, short: SHORT[level], long: LONG[level] }));
}
