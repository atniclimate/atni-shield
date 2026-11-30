// Other official coastal alerts (coastal flood, high surf, storm surge), made
// present across the page: the statement on the first screen, the mark on each
// place, the line in the arrival list, and the words used when there are none
// or an issuer could not be reached. Pure functions, no DOM.
//
// These alerts come from the US National Weather Service and Environment
// Canada. They are never a tsunami level and never change one. The page shows
// what the payload lists, in the payload's order (most serious first). It does
// not rank, merge or drop an alert, and it does not use the device clock to
// decide that an alert has ended.

import { NWS_COASTAL, coastalKindPlural, coastalProduct, coastalView } from "./ui.js";

export { NWS_COASTAL, coastalProduct };
import { fmtUtc, parseTime } from "./time.js";

export const COASTAL_SEPARATE = "Separate from the tsunami status.";

// Which regions each issuer answers for. Used only to say what is not covered
// when one of them could not be reached.
const ISSUER_COVERS = {
  nws: "Alaska, Washington, Oregon and California",
  eccc: "British Columbia"
};

function splitRegions(text) {
  const out = [];
  for (const r of String(text || "").split(",")) {
    const t = r.trim();
    if (t && out.indexOf(t) < 0) out.push(t);
  }
  return out;
}

function joinWords(list) {
  if (list.length <= 1) return list.join("");
  return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
}

// One label for the alerts of a kind. A single event name is kept as the
// issuer wrote it. Names that differ only in the issuer's wording share their
// hazard word ("Coastal Flood Warning" and "Coastal Flooding Warning" are
// "Coastal flood warnings"). Otherwise up to three names are listed, and only
// a longer mix falls back to "Coastal warnings". A name that says "tsunami"
// is never folded into a general label.
const HAZARD_WORDS = [[/flood/i, "Coastal flood"], [/surf/i, "High surf"], [/surge/i, "Storm surge"]];

export function coastalGroupLabel(kind, events) {
  const names = (events || []).filter(Boolean);
  if (names.length === 1) return names[0];
  const plural = coastalKindPlural(kind);
  if (!names.length) return plural;
  for (const [re, word] of HAZARD_WORDS) {
    if (names.every((e) => re.test(e))) return word + plural.slice("Coastal".length);
  }
  if (names.length <= 3 || names.some((e) => /tsunami/i.test(e))) return names.join(", ");
  return plural;
}

// Alerts of one kind, in the order the payload gave them, with every region
// and issuer they name.
export function coastalGroups(state) {
  const v = coastalView(state);
  const groups = [];
  for (const it of v.items) {
    let g = groups.find((x) => x.kind === it.kind);
    if (!g) { g = { kind: it.kind, events: [], regions: [], issuers: [], count: 0 }; groups.push(g); }
    g.count += 1;
    if (g.events.indexOf(it.event) < 0) g.events.push(it.event);
    for (const r of splitRegions(it.region)) if (g.regions.indexOf(r) < 0) g.regions.push(r);
    if (g.issuers.indexOf(it.issuer) < 0) g.issuers.push(it.issuer);
  }
  return groups.map((g) => ({
    kind: g.kind,
    label: coastalGroupLabel(g.kind, g.events),
    regions: g.regions,
    regionText: g.regions.length ? g.regions.join(", ") : "area not reported",
    issuers: g.issuers,
    count: g.count
  }));
}

// The first-screen statement. It shows whenever an alert is in force, and
// also when an issuer could not be reached (so silence is never read as "none").
//   tone "warning" | "watch" | "advisory" | "statement": the most serious kind in force
//   tone "problem": nothing listed, but at least one issuer did not answer
export function coastalStripView(state) {
  const v = coastalView(state);
  const groups = coastalGroups(state);
  const issuers = [];
  for (const g of groups) for (const i of g.issuers) if (issuers.indexOf(i) < 0) issuers.push(i);
  if (!groups.length) {
    if (!v.problems.length) return { show: false, tone: null, lead: null, rest: [], issuers: [], problems: [], ariaLabel: null };
    const lead = "Coastal alerts could not be checked";
    return {
      show: true, tone: "problem", lead, leadWhere: null, rest: [], issuers: [], issuerText: null, problems: v.problems,
      ariaLabel: lead + ". " + v.problems.join(" ") + " " + COASTAL_SEPARATE + " Show details."
    };
  }
  const first = groups[0];
  const rest = groups.slice(1).map((g) => g.label + ": " + g.regionText);
  const issuerText = issuers.join(", ");
  return {
    show: true,
    tone: first.kind,
    lead: first.label,
    leadWhere: first.regionText,
    rest,
    issuers,
    issuerText,
    problems: v.problems,
    ariaLabel: "Official coastal alerts in force. " + groups.map((g) => g.label + " for " + g.regionText).join("; ") + ". " +
      "Issued by " + joinWords(issuers) + ". " + (v.problems.length ? v.problems.join(" ") + " " : "") +
      COASTAL_SEPARATE + " Show details."
  };
}

function covers(item, site) {
  return (site.nwsZone && item.zones.indexOf(String(site.nwsZone)) >= 0) ||
    (site.id && item.siteIds.indexOf(String(site.id)) >= 0);
}

// For each place inside an alerted area: the alerts that cover it. A United
// States place is matched by its NWS public forecast zone, a British Columbia
// place by the alert's own list of places. `kind`, `event`, `issuer` and
// `until` are those of the first (most serious) alert that covers it.
export function coastalSiteIndex(state, views) {
  const out = new Map();
  const v = coastalView(state);
  if (!v.show) return out;
  for (const site of views || []) {
    if (!site) continue;
    const hits = v.items.filter((x) => covers(x, site));
    if (!hits.length) continue;
    const top = hits[0];
    out.set(site.id, { kind: top.kind, event: top.event, issuer: top.issuer, until: top.until, count: hits.length, items: hits,
      product: top.product || coastalProduct(top.event, top.kind) });
  }
  return out;
}

// One line for a list row or a map read-out:
// "Coastal Flood Warning (NWS), until Nov 30 21:00 UTC" and "+1 more" when
// more than one alert covers the place.
export function coastalRowText(entry) {
  if (!entry) return null;
  return entry.event + " (" + entry.issuer + "), " + entry.until + (entry.count > 1 ? ", +" + (entry.count - 1) + " more" : "");
}

// How many listed places are inside an alerted area, by the kind of the most
// serious alert that covers each.
export function coastalCounts(index) {
  const c = { total: 0, warning: 0, watch: 0, advisory: 0, statement: 0, other: 0 };
  if (!index) return c;
  for (const e of index.values()) {
    c.total += 1;
    if (Object.prototype.hasOwnProperty.call(c, e.kind) && e.kind !== "total" && e.kind !== "other") c[e.kind] += 1;
    else c.other += 1;
  }
  return c;
}

// "31 places are inside an official coastal alert area (29 warning, 2 advisory)."
export function coastalCountText(counts) {
  if (!counts || !counts.total) return null;
  const parts = [];
  for (const k of ["warning", "watch", "advisory", "statement", "other"]) if (counts[k]) parts.push(counts[k] + " " + k);
  return counts.total + (counts.total === 1 ? " listed place is" : " listed places are") +
    " inside an official coastal alert area (" + parts.join(", ") + ").";
}

// What to say where a reader looks for coastal alerts and there are none, or
// they could not be checked. Never a guess: an issuer that did not answer is
// named, with the coast that is therefore not covered.
//   state "in_force"  alerts are listed (the lists carry them)
//   state "none"      every issuer answered and none is in force
//   state "partial"   none listed, but an issuer did not answer
//   state "unknown"   no issuer answered
//   state "absent"    this copy carries no coastal alert block at all
export function coastalAbsenceView(state) {
  const sent = state ? state.coastal_alerts : null;
  const c = sent && typeof sent === "object" && !Array.isArray(sent) ? sent : null;
  if (sent !== null && sent !== undefined && !c) {
    // The block is there but cannot be read: unknown, never "none in force".
    return {
      state: "unknown",
      text: "Coastal flood, high surf and storm surge alerts could not be checked: the list in this copy could not be read. Check weather.gov and weather.gc.ca.",
      missing: []
    };
  }
  if (!c) {
    return { state: "absent", text: "Coastal flood, high surf and storm surge alerts are not part of this copy. Check weather.gov and weather.gc.ca.", missing: [] };
  }
  const v = coastalView(state);
  const sources = Array.isArray(c.sources) ? c.sources.filter(Boolean) : [];
  const failed = sources.filter((s) => s.status !== "ok");
  const missing = failed.map((s) => String(s.label || s.id || "an issuer") +
    (ISSUER_COVERS[s.id] ? " (" + ISSUER_COVERS[s.id] + ")" : ""));
  const checked = parseTime(c.retrieved_at) !== null ? " Checked " + fmtUtc(c.retrieved_at) + "." : "";
  if (v.show) {
    return {
      state: "in_force",
      text: missing.length ? "Not checked: " + missing.join("; ") + ". An alert may be in force there." : null,
      missing
    };
  }
  const allFailed = (sources.length > 0 && failed.length === sources.length) || (sources.length === 0 && c.status && c.status !== "ok");
  if (allFailed || v.malformed) {
    return {
      state: "unknown",
      text: "Coastal flood, high surf and storm surge alerts could not be checked" +
        (missing.length ? ": " + missing.join("; ") : "") + ". Check weather.gov and weather.gc.ca.",
      missing
    };
  }
  if (failed.length) {
    const ok = sources.filter((s) => s.status === "ok").map((s) => String(s.label || s.id));
    return {
      state: "partial",
      text: "No coastal alerts received from " + joinWords(ok) + "." + checked + " Not checked: " + missing.join("; ") +
        ". An alert may be in force there.",
      missing
    };
  }
  return {
    state: "none",
    text: "No coastal flood, high surf or storm surge alerts are in force for Alaska, British Columbia, Washington, Oregon or California " +
      "(US National Weather Service and Environment Canada)." + checked,
    missing: []
  };
}

// ---- NWS zone polygons ----------------------------------------------------------
// The official forecast-zone outlines of the coastal alerts in force, from the
// coastal_zones payload (geometry only, from api.weather.gov/zones, simplified
// by the build). Which zones are drawn, and the kind each is drawn as, come
// from the status payload's own alert list: a zone outline that no alert in
// the status names is never drawn, so a zones file from another build cannot
// show an alert that is not in force. A zone named by more than one alert is
// drawn as the most serious kind (the list's own order, most serious first).
const KIND_RANK = { warning: 0, watch: 1, advisory: 2, statement: 3 };

export function coastalZoneFeatures(state, zonesPayload) {
  const empty = { type: "FeatureCollection", features: [] };
  const drawn = new Set();
  const counts = { warning: 0, other: 0 };
  const v = coastalView(state);
  const feats = zonesPayload && Array.isArray(zonesPayload.features) ? zonesPayload.features : [];
  if (!v.show || !feats.length) return { fc: empty, drawn, counts };
  const byZone = new Map();
  for (const it of v.items) {
    for (const z of it.zones) {
      const prev = byZone.get(z);
      const rank = (k) => (Object.prototype.hasOwnProperty.call(KIND_RANK, k) ? KIND_RANK[k] : 9);
      const product = it.product || coastalProduct(it.event, it.kind);
      if (!prev) byZone.set(z, { kind: it.kind, events: [it.event], issuer: it.issuer, until: it.until, product });
      else {
        if (prev.events.indexOf(it.event) < 0) prev.events.push(it.event);
        if (rank(it.kind) < rank(prev.kind)) Object.assign(prev, { kind: it.kind, issuer: it.issuer, until: it.until, product });
      }
    }
  }
  const out = [];
  for (const f of feats) {
    const p = (f && f.properties) || {};
    const zone = p.zone ? String(p.zone) : "";
    const g = f && f.geometry;
    if (!zone || !byZone.has(zone) || drawn.has(zone)) continue;
    if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon") || !Array.isArray(g.coordinates)) continue;
    const a = byZone.get(zone);
    drawn.add(zone);
    if (a.kind === "warning") counts.warning += 1;
    else counts.other += 1;
    out.push({
      type: "Feature",
      properties: { zone, name: p.name ? String(p.name) : zone, kind: a.kind, events: a.events.join(", "), issuer: a.issuer, until: a.until,
        product: a.product, color: NWS_COASTAL[a.product].colour },
      geometry: g
    });
  }
  return { fc: { type: "FeatureCollection", features: out }, drawn, counts };
}

// The coastal index for the map's rings: places whose NWS zone is drawn as an
// outline carry no ring of their own (the outline says it); every other place
// in an alerted area keeps its ring (a British Columbia place, or a zone whose
// outline could not be fetched). The list and the place card keep the full index.
export function ringIndex(index, views, drawn) {
  if (!index || !drawn || !drawn.size) return index;
  const zoneOf = new Map();
  for (const v of views || []) if (v && v.id) zoneOf.set(v.id, v.nwsZone ? String(v.nwsZone) : "");
  const out = new Map();
  for (const [id, e] of index) {
    if (drawn.has(zoneOf.get(id) || "")) continue;
    out.set(id, e);
  }
  return out;
}

// ---- the coastal statuses under the tsunami box ------------------------------------
// One row per NWS product in force (Coastal Flood Warning, Coastal Flood
// Advisory, ...), most serious first, each in its NWS hazard map colour. A
// row names the issuer's own event name when every alert of the product uses
// it, the states or provinces it covers, and the issuers. An issuer that
// could not be checked is said in a row of its own ("problem"), so silence
// is never read as "none in force".
export function coastalStatusRows(state) {
  const v = coastalView(state);
  const rows = [];
  for (const it of v.items) {
    const product = it.product || coastalProduct(it.event, it.kind);
    let r = rows.find((x) => x.product === product);
    if (!r) { r = { key: product, product, kind: it.kind, events: [], regions: [], issuers: [], count: 0 }; rows.push(r); }
    r.count += 1;
    if (r.events.indexOf(it.event) < 0) r.events.push(it.event);
    for (const g of splitRegions(it.region)) if (r.regions.indexOf(g) < 0) r.regions.push(g);
    if (r.issuers.indexOf(it.issuer) < 0) r.issuers.push(it.issuer);
  }
  const out = rows.map((r) => {
    const label = r.events.length === 1 ? r.events[0] : NWS_COASTAL[r.product].name;
    const where = r.regions.length ? r.regions.join(", ") : "area not reported";
    return {
      key: r.key, product: r.product, kind: r.kind, problem: false,
      line1: label + ": " + where,
      line2: joinWords(r.issuers) + (r.count > 1 ? ", " + r.count + " alerts" : ""),
      sr: label + " for " + where + ", issued by " + joinWords(r.issuers) + ". " + COASTAL_SEPARATE + " Show details."
    };
  });
  const missing = coastalAbsenceView(state).missing;
  if (v.problems.length) {
    const lead = out.length ? "Not checked: " + (missing.length ? missing.join("; ") : "part of the list") : "Coastal alerts could not be checked";
    out.push({
      key: "problem", product: null, kind: null, problem: true,
      line1: lead + ".", line2: v.problems.join(" "),
      sr: lead + ". " + v.problems.join(" ") + " " + COASTAL_SEPARATE + " Show details."
    });
  }
  return out;
}

// The map key's coastal rows: one per NWS product drawn, with how many zone
// outlines and how many place rings wear its colour.
//   czones: coastalZoneFeatures(); rings: ringIndex()
export function coastalKeyRows(czones, rings) {
  const by = new Map();
  const add = (product, what) => {
    if (!product || !NWS_COASTAL[product]) return;
    if (!by.has(product)) by.set(product, { product, zones: 0, places: 0 });
    by.get(product)[what] += 1;
  };
  for (const f of (czones && czones.fc && czones.fc.features) || []) add(f.properties && f.properties.product, "zones");
  if (rings && typeof rings.values === "function") for (const e of rings.values()) add(e && e.product, "places");
  const order = Object.keys(NWS_COASTAL);
  return [...by.values()].sort((a, b) => order.indexOf(a.product) - order.indexOf(b.product)).map((r) => {
    const how = [r.zones ? "NWS zone filled and outlined" : null, r.places ? "ring around the place" : null].filter(Boolean).join("; ");
    const counts = [r.zones ? r.zones + (r.zones === 1 ? " zone" : " zones") : null,
      r.places ? r.places + (r.places === 1 ? " place" : " places") : null].filter(Boolean).join(", ");
    return { product: r.product, name: NWS_COASTAL[r.product].name, colour: NWS_COASTAL[r.product].colour, text: NWS_COASTAL[r.product].name + ": " + how, countText: counts };
  });
}
