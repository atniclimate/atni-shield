// Location search for the combobox: Tribal locations, states and provinces,
// and administrative areas (US county or equivalent, BC emergency response
// region). Pure functions: build an index from the site views, match a query.

import { REGIONS } from "./sites.js";

// Lower case, accents and punctuation folded, so "Sto:lo" style names and
// apostrophes match however they are typed.
export function normalizeText(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function areaKey(state, name) {
  return String(state || "") + "|" + String(name || "");
}

// Index entries, in the order they are offered when nothing is typed:
//   region  a state or province that has sites
//   area    an administrative area that has sites
//   site    one Tribal location
export function buildSearchIndex(views) {
  const list = Array.isArray(views) ? views : [];
  const entries = [];
  for (const r of REGIONS) {
    if (r.id === "all") continue;
    const count = list.filter((v) => v.state === r.id).length;
    if (!count) continue;
    entries.push({
      kind: "region", id: "region:" + r.id, value: r.id, state: r.id,
      label: r.label, sub: (r.id === "BC" ? "Province" : "State") + ", " + count + (count === 1 ? " location" : " locations"),
      count, keys: [normalizeText(r.label), normalizeText(r.id)]
    });
  }
  const areas = new Map();
  for (const v of list) {
    if (!v.adminArea) continue;
    const key = areaKey(v.state, v.adminArea);
    if (!areas.has(key)) areas.set(key, { name: v.adminArea, state: v.state, type: v.adminAreaType, count: 0 });
    areas.get(key).count += 1;
  }
  const areaList = Array.from(areas.values()).sort((a, b) => a.name.localeCompare(b.name) || String(a.state).localeCompare(String(b.state)));
  for (const a of areaList) {
    const regionName = (REGIONS.find((r) => r.id === a.state) || {}).label || a.state || "";
    entries.push({
      kind: "area", id: "area:" + areaKey(a.state, a.name), value: a.name, state: a.state,
      label: a.name + (a.state ? " (" + a.state + ")" : ""),
      sub: (a.type ? a.type : "Administrative area") + ", " + a.count + (a.count === 1 ? " location" : " locations"),
      count: a.count, keys: [normalizeText(a.name), normalizeText(a.name + " " + a.state), normalizeText(a.name + " " + regionName)]
    });
  }
  const sites = list.slice().sort((a, b) => a.name.localeCompare(b.name));
  for (const v of sites) {
    const regionName = (REGIONS.find((r) => r.id === v.state) || {}).label || "";
    const where = [v.adminArea, v.state].filter(Boolean).join(", ");
    entries.push({
      kind: "site", id: "site:" + v.id, value: v.id, state: v.state,
      label: v.name, sub: where || "Tribal location",
      count: 1,
      keys: [normalizeText(v.name), normalizeText(v.nameFull)],
      // A site is also found by where it is, but ranked after its own name.
      context: [normalizeText(v.state), normalizeText(regionName), normalizeText(v.adminArea)].filter(Boolean)
    });
  }
  return entries;
}

const KIND_ORDER = { region: 0, area: 1, site: 2 };

// Best matches first. Rank: the label starts with the query, then a word in
// it starts with the query, then the query appears anywhere, then a site is
// found by its state, province or administrative area. Ties: regions, then
// areas, then sites, each in index order. An empty query offers the regions
// and areas (the sites are in the arrival list already).
export function searchEntries(index, query, limit = 40) {
  const entries = Array.isArray(index) ? index : [];
  const q = normalizeText(query);
  if (!q) return entries.filter((e) => e.kind !== "site").slice(0, limit);
  const scored = [];
  entries.forEach((e, order) => {
    let score = null;
    for (const k of e.keys) {
      if (!k) continue;
      let s = null;
      if (k === q) s = 0;
      else if (k.startsWith(q)) s = 1;
      else if ((" " + k).indexOf(" " + q) !== -1) s = 2;
      else if (k.indexOf(q) !== -1) s = 3;
      if (s !== null && (score === null || s < score)) score = s;
    }
    if (score === null && e.context) {
      for (const k of e.context) {
        if (k === q || k.startsWith(q) || (" " + k).indexOf(" " + q) !== -1) { score = 4; break; }
      }
    }
    if (score !== null) scored.push({ e, score, order });
  });
  scored.sort((a, b) => a.score - b.score || KIND_ORDER[a.e.kind] - KIND_ORDER[b.e.kind] || a.order - b.order);
  return scored.slice(0, limit).map((x) => x.e);
}

// What the list is filtered to after a choice, in words.
export function filterLabel(entry) {
  if (!entry) return null;
  if (entry.kind === "region") return entry.label;
  if (entry.kind === "area") return entry.label;
  return null;
}
