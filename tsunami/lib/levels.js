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

const MODEL_BAND = {
  warning: "warning band",
  advisory: "advisory band",
  information: "information band"
};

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

// Model bands are information, advisory, warning or null.
export function modelBandLabel(band) {
  if (band === null || band === undefined || band === "") return "not estimated";
  if (Object.prototype.hasOwnProperty.call(MODEL_BAND, band)) return MODEL_BAND[band];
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
