// Emergency contacts and resource links, read from resources.json beside
// embed.js (written and verified by the module's operator; this file does not
// add, change or guess any number). Pure view model: grouping and ordering.

export const US_REGIONS = ["AK", "WA", "OR", "CA"];

const REGION_TEXT = {
  all: "Everywhere", US: "United States", AK: "Alaska", WA: "Washington", OR: "Oregon", CA: "California", BC: "British Columbia"
};

export function regionText(region) {
  return REGION_TEXT[region] || String(region === null || region === undefined ? "Region not stated" : region);
}

// Lower sorts first. With nothing selected the file's own order is kept.
//   0  the entry is for the selected state or province
//   1  the entry is for the whole United States and a US state is selected
//   2  the entry is for everywhere
//   3  the entry is for somewhere else (still shown)
export function regionRank(entryRegion, selected) {
  if (!selected || selected === "all") return 0;
  if (entryRegion === selected) return 0;
  if (entryRegion === "US" && US_REGIONS.indexOf(selected) !== -1) return 1;
  if (entryRegion === "all") return 2;
  return 3;
}

// Only http and https links are used as links. Anything else is dropped.
export function safeUrl(url) {
  if (typeof url !== "string") return null;
  return /^https?:\/\/[^\s]+$/i.test(url.trim()) ? url.trim() : null;
}

function dialable(number) {
  const s = String(number === null || number === undefined ? "" : number).trim();
  const kept = s.replace(/[^0-9+*#-]/g, "");
  return /[0-9]/.test(kept) ? kept : null;
}

export function telHref(phone) {
  const d = dialable(phone);
  return d ? "tel:" + d : null;
}

export function smsHref(sms) {
  const d = dialable(sms);
  return d ? "sms:" + d : null;
}

function grouped(entries, selected, make) {
  const groups = [];
  const byName = new Map();
  entries.forEach((e, order) => {
    if (!e || typeof e !== "object") return;
    const item = make(e);
    if (!item) return;
    item.rank = regionRank(e.region, selected);
    item.relevant = !!selected && selected !== "all" && item.rank <= 2;
    item.order = order;
    const name = e.group ? String(e.group) : "Other";
    if (!byName.has(name)) { byName.set(name, { group: name, items: [], order }); groups.push(byName.get(name)); }
    byName.get(name).items.push(item);
  });
  for (const g of groups) {
    g.items.sort((a, b) => a.rank - b.rank || a.order - b.order);
    g.rank = g.items.reduce((m, i) => Math.min(m, i.rank), 9);
  }
  // The file's first group always leads (Emergency for contacts, the official
  // alert sites for links). After it: groups that hold an entry for the
  // selected state or province, then the rest, each in the file's order.
  const lead = groups.length ? groups[0] : null;
  const near = (g) => (g === lead ? -1 : g.rank === 0 && selected && selected !== "all" ? 0 : 1);
  groups.sort((a, b) => near(a) - near(b) || a.order - b.order);
  return groups;
}

// resources: the parsed file, or null when it could not be read.
// selected: "AK" | "BC" | "WA" | "OR" | "CA" | "all" | null.
export function resourcesView(resources, selected) {
  const ok = !!resources && typeof resources === "object" && (Array.isArray(resources.contacts) || Array.isArray(resources.links));
  if (!ok) {
    return {
      available: false, note: null, checkedText: null, contactGroups: [], linkGroups: [],
      unavailableText: "Resource list unavailable. For official tsunami status go to tsunami.gov."
    };
  }
  const contactGroups = grouped(Array.isArray(resources.contacts) ? resources.contacts : [], selected, (c) => {
    if (!c.name || !c.phone) return null;
    return {
      name: String(c.name),
      phone: String(c.phone),
      telHref: telHref(c.phone),
      sms: c.sms ? String(c.sms) : null,
      smsHref: c.sms ? smsHref(c.sms) : null,
      url: safeUrl(c.url),
      audience: c.audience ? String(c.audience) : null,
      note: c.note ? String(c.note) : null,
      sourceUrl: safeUrl(c.source_url),
      region: c.region === undefined ? null : c.region,
      regionText: regionText(c.region)
    };
  });
  const linkGroups = grouped(Array.isArray(resources.links) ? resources.links : [], selected, (l) => {
    const url = safeUrl(l.url);
    if (!l.name || !url) return null;
    return { name: String(l.name), url, region: l.region === undefined ? null : l.region, regionText: regionText(l.region) };
  });
  return {
    available: true,
    note: resources.note ? String(resources.note) : null,
    checkedText: resources.checked ? "checked " + String(resources.checked) : "check date not reported",
    contactGroups,
    linkGroups,
    unavailableText: null
  };
}

// The two lines that are always at the top of Emergency Contacts, whether or
// not the file could be read.
export const EMERGENCY_LINE = "Emergency: call 911";
export const SHAKING_LINE = "If you feel strong shaking near the coast, go to high ground. Do not wait for an alert.";
