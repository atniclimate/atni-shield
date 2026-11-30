// ATNI-SHIELD tsunami module: map UI and embed wrapper (CONTRACT section 8).
//
//   import { mount } from "./embed.js";
//   const handle = mount(element, { apiBase, static, region, data, pollSeconds });
//   handle.destroy();
//
// Map first. On a phone the map fills the first screen: the official status
// is a pill floating over its top (tap for the bulletin), a "not live" chip
// stands for a static or replayed copy, map controls sit in one column on the
// right, the wave timeline is a slim bar at the bottom, and touching a place
// opens a bottom sheet with its arrival time and levels. Everything else
// (active warnings, the official-versus-model table, gauges, sources,
// resources, contacts) sits below the map. Class names still follow the
// operator's reference dashboard (docs/reference/tribal-tsunami-dashboard.html)
// where its styles are reused. The map is drawn with the vendored MapLibre GL
// JS and offline layers.
//
// Requests go only to `apiBase` and to the files beside this one (the style
// sheets and the vendored MapLibre GL JS). With `data` given there is no data
// request at all. Nothing is sent anywhere: no analytics, no outside hosts.
// Levels are shown as the API sends them; see lib/sites.js for the one guard.

import { UNOFFICIAL_LABEL } from "./lib/levels.js";
import { clockNote, fmtDuration, fmtUtc, fmtUtcClock, makeClock, parseTime } from "./lib/time.js";
import { fmtLatLon, fmtNumber, fmtText, isNumber } from "./lib/format.js";
import {
  emptyListText, filterSites, normalizeRegion, regionLabel, siteCountdown,
  siteSources, siteViews, sitesGeoJson, sortByEta
} from "./lib/sites.js";
import { buildSearchIndex, searchEntries } from "./lib/search.js";
import {
  ALERT_FILTERS, ATTRIBUTIONS, HAZARD_ZONE_CAVEAT, alertBannerView, alertItemsView,
  bannerView, comparisonView, eventView, layerWord, missingLayersText, modelErrorText, officialContextView, officialRegionLevel,
  sourceSummary, sourcesView, stationViews, usableState, validationView
} from "./lib/status.js";
import { geoMessage, nearestSite, trackingView } from "./lib/tracking.js";
import {
  VERIFY_TEXT, coastalForSite, coastalView, contextChipView, liveChipView, modelChipView, pillView, placeView, sheetReduce,
  statusPanelView, swipeAction, tapPick, tapRadiusKm, tapText, tsunamiNamedView
} from "./lib/ui.js";
import {
  COASTAL_SEPARATE, coastalAbsenceView, coastalCountText, coastalCounts, coastalRowText, coastalSiteIndex, coastalStripView
} from "./lib/coastal.js";
import { EMERGENCY_LINE, SHAKING_LINE, resourcesView } from "./lib/resources.js";
import {
  bounds360, clampMinutes, frontAt, isochroneIndex, landClipBox, lon360, nowMarker, nowMinutes, nowStep, padBounds
} from "./lib/wavefront.js";
import { ONCE, POLLED, endpointUrl, fetchJson, normalizeOptions, relativeToBase, solutionKey } from "./lib/data.js";

const HERE = new URL(".", import.meta.url);
const STYLE_ATTR = "data-tsu-style";
const EMPTY_FC = { type: "FeatureCollection", features: [] };
// How often an auto-published static copy looks in its own folder for a newer build.
const STATIC_REFRESH_SECONDS = 120;
// How soon it looks again when a newer build was only partly readable.
const REFRESH_RETRY_SECONDS = 20;

// Map colours. MapLibre cannot read CSS custom properties, so the values in
// embed.css are repeated here. Level colours are the reference dashboard's
// danger colours; land and ink follow the ATNI interface tokens (see the
// comment at the top of embed.css for the source).
const C = {
  ocean: "#06182B",
  land: "#1E242C",
  landLine: "#8A94A6",
  base: "#010B13",
  ink: "#E8ECF0",
  inkFaint: "#8A94A6",
  white: "#FFFFFF",
  front: "#22D3EE",
  // The modelled wavefront line (owner's choice: red). The isochrones carry no
  // severity, so it is one solid colour, not a gradient.
  wave: "#FF3B30",
  source: "#FF6BD6",
  // Instruments are drawn in ink, not a hue: sea green belongs to coastal alerts.
  gauge: "#E8ECF0",
  // Other official coastal alerts (NWS, Environment Canada): their own sea
  // green, never a tsunami level colour.
  coastal: "#2DD4BF",
  hazard: "#FFD166",
  level: {
    warning: "#EF4444",
    advisory: "#F97316",
    watch: "#EAB308",
    information: "#9DB4FF",
    no_threat: "#22C55E",
    under_evaluation: "#A855F7",
    not_reported: "#2A3138",
    unknown: "#2A3138"
  }
};

// Emergency contacts and resource links come from resources.json beside this
// file (verified by the operator). Nothing is hard-coded here except 911 and
// the official alert site, which are shown even when that file cannot be read.
let mapLibraryPromise = null;
let styleUsers = 0;

// The vendored build is an ES module, so loading it adds no global. A host
// page that already carries a MapLibre build (the single-file snapshot) can
// expose it as `maplibregl` and it is used as is.
function loadMapLibrary() {
  const g = globalThis.maplibregl;
  if (g && typeof g.Map === "function") return Promise.resolve(g);
  if (!mapLibraryPromise) {
    mapLibraryPromise = import(new URL("vendor/maplibre-gl/maplibre-gl.mjs", HERE).href);
    mapLibraryPromise.catch(() => { mapLibraryPromise = null; });
  }
  return mapLibraryPromise;
}

// Add the style sheets once per document, in cascade order. A page that has
// inlined them marks its own <style> elements with the same attribute and
// nothing is added for that sheet.
function ensureStyles(doc) {
  styleUsers += 1;
  const waits = [];
  const wanted = [
    ["maplibre", new URL("vendor/maplibre-gl/maplibre-gl.css", HERE).href],
    ["dashboard", new URL("dashboard.css", HERE).href],
    ["dashboard-photo", new URL("dashboard-photo.css", HERE).href],
    ["embed", new URL("embed.css", HERE).href]
  ];
  for (const [key, href] of wanted) {
    if (doc.querySelector("[" + STYLE_ATTR + "=\"" + key + "\"]")) continue;
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute(STYLE_ATTR, key);
    link.setAttribute("data-tsu-added", "1");
    waits.push(new Promise((resolve) => {
      link.addEventListener("load", resolve, { once: true });
      link.addEventListener("error", resolve, { once: true });
    }));
    doc.head.appendChild(link);
  }
  return Promise.all(waits);
}

function releaseStyles(doc) {
  styleUsers = Math.max(0, styleUsers - 1);
  if (styleUsers > 0) return;
  for (const el of doc.querySelectorAll("link[data-tsu-added]")) el.remove();
}

export function mount(element, options) {
  if (!element || element.nodeType !== 1) {
    throw new TypeError("mount(element, options): element must be a DOM element");
  }
  const opts = normalizeOptions(options);
  const doc = element.ownerDocument;
  const win = doc.defaultView;
  const reducedMotion = !!(win.matchMedia && win.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const abort = new AbortController();

  const S = {
    region: normalizeRegion(opts.region),
    filterText: "",
    alertFilter: "all",
    view: "wave",
    selectedId: null,
    area: null,
    searchIndex: [],
    me: null,
    resources: null,
    resourcesState: "loading",
    closed: new Set(),
    geoText: null,
    geoOk: true,
    tapText: null,
    sheet: "hint",
    statusOpen: false,
    chipOpen: false,
    chipKind: "live",
    searchOpen: false,
    legendOpen: false,
    data: {},
    loadErrors: {},
    views: [],
    viewById: new Map(),
    coastalIndex: new Map(),
    coastalOnly: false,
    stations: [],
    isoIndex: isochroneIndex(null),
    clock: { kind: "none", referenceMs: null, now: () => null },
    t: 0,
    followNow: true,
    playing: false,
    conn: { everLoaded: false, lost: false, error: null },
    solutionKey: null,
    open: new Set(),
    layers: { wavefront: true, areas: true, gauges: true, hazard: false },
    map: null,
    lib: null,
    mapReady: false,
    popup: null,
    epiMarker: null,
    bathyIds: [],
    rows: new Map(),
    timers: [],
    loading: true,
    fitted: false,
    destroyed: false
  };

  // ---- small DOM helpers ---------------------------------------------------

  function h(tag, attrs, ...children) {
    const el = doc.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") el.className = v;
        else if (k.slice(0, 2) === "on" && typeof v === "function") el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, "");
        else el.setAttribute(k, String(v));
      }
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) append(el, c);
      else el.appendChild(c.nodeType ? c : doc.createTextNode(String(c)));
    }
  }

  // Replace an element's children, skipping null, undefined and false.
  function setKids(el, ...children) {
    while (el.firstChild) el.removeChild(el.firstChild);
    append(el, children);
  }

  function svgIcon(pathD) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("fill", "none");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    const p = doc.createElementNS(ns, "path");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    p.setAttribute("stroke-width", "2");
    p.setAttribute("d", pathD);
    svg.appendChild(p);
    return svg;
  }

  function badge(key, text, extra) {
    return h("span", { class: "tsu-badge tsu-lvl-" + key + (extra ? " " + extra : "") }, text);
  }

  function statusTag(key, word) {
    return h("span", { class: "tsu-tag tsu-st-" + key }, word);
  }

  function fact(term, value) {
    return h("div", { class: "tsu-fact" }, h("dt", null, term), h("dd", null, value));
  }

  function unofficial() {
    return h("span", { class: "tsu-unofficial" }, UNOFFICIAL_LABEL);
  }

  // A <details> block that stays open across re-renders.
  function details(key, summaryText, ...children) {
    const d = h("details", { class: "tsu-details" }, h("summary", { "data-fk": "det-" + key }, summaryText), children);
    if (S.open.has(key)) d.open = true;
    d.addEventListener("toggle", () => { if (d.open) S.open.add(key); else S.open.delete(key); });
    return d;
  }

  // The same, but open until the reader closes it.
  function detailsOpen(key, summaryText, ...children) {
    const d = h("details", { class: "tsu-details" }, h("summary", { "data-fk": "det-" + key }, summaryText), children);
    d.open = !S.closed.has(key);
    d.addEventListener("toggle", () => { if (d.open) S.closed.delete(key); else S.closed.add(key); });
    return d;
  }

  // Re-render a block without dropping keyboard focus from inside it.
  function keepFocus(container, render) {
    const active = doc.activeElement;
    const key = active && container.contains(active) ? active.getAttribute("data-fk") : null;
    render();
    if (key) {
      const again = container.querySelector("[data-fk=\"" + key.replace(/"/g, "") + "\"]");
      if (again) again.focus({ preventScroll: true });
    }
  }

  function link(url, text, cls) {
    return h("a", { href: url, rel: "noopener noreferrer", target: "_blank", class: cls || null }, text);
  }

  function uid(name) {
    mount.count = (mount.count || 0) + 1;
    return "tsu-" + name + "-" + mount.count;
  }

  // A card in the reference's dashboard grid.
  function card(title, opt) {
    const o = opt || {};
    const id = uid("card");
    const badgeEl = h("span", { class: "card-badge" }, o.badge || "");
    badgeEl.hidden = !o.badge;
    const body = h("div", { class: "card-body" });
    const footer = h("div", { class: "card-footer" });
    footer.hidden = true;
    const el = h("section", { class: "dashboard-card" + (o.full ? " full-width" : "") + (o.cls ? " " + o.cls : ""), "aria-labelledby": id },
      h("div", { class: "card-header" }, h("h2", { class: "card-title", id }, title), badgeEl),
      body, footer);
    return { el, body, footer, badge: badgeEl };
  }

  // ---- skeleton: map first, everything else below it ---------------------------

  const ICON = {
    chevron: "M6 9l6 6 6-6",
    close: "M6 6l12 12M18 6L6 18",
    search: "M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4.3-4.3",
    me: "M12 2v3m0 14v3M2 12h3m14 0h3M12 8a4 4 0 100 8 4 4 0 000-8z",
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    key: "M4 6h2m4 0h10M4 12h2m4 0h10M4 18h2m4 0h10",
    reset: "M3 12a9 9 0 109-9M3 4v5h5"
  };

  const root = h("div", { class: "tsu-root", lang: "en" });
  const dash = h("div", { class: "flood-dashboard", role: "region", "aria-label": "Tsunami" });

  // Top block, sticky. The local-earthquake message and the connection notice
  // are full width and never compacted. The header under them holds the
  // official status pill and small chips; on a phone it floats over the map.
  const elLocal = h("div", { class: "tsu-local", role: "alert", hidden: true });
  const elConn = h("div", { class: "tsu-conn", role: "alert", hidden: true });
  const elNamed = h("div", { class: "tsu-conn tsu-named", role: "alert", hidden: true });

  const statusPanelId = uid("status-panel");
  const chipPanelId = uid("chip-panel");
  const pillBtn = h("button", { type: "button", class: "tsu-pill-btn", "aria-expanded": "false", "aria-controls": statusPanelId, "data-fk": "pill" });
  const elAlert = h("div", { class: "alert-banner tsu-pill status-unknown", role: "status", "aria-live": "polite", "aria-label": "Official tsunami status" }, pillBtn);
  pillBtn.addEventListener("click", () => setStatusOpen(!S.statusOpen, false, "pill"));

  const liveChip = h("button", { type: "button", class: "tsu-chip tsu-chip-live", "aria-expanded": "false", "aria-controls": chipPanelId, hidden: true, "data-fk": "chip-live" });
  liveChip.addEventListener("click", () => setChipOpen(!(S.chipOpen && S.chipKind === "live"), false, "live"));
  const ctxChip = h("button", { type: "button", class: "tsu-chip tsu-chip-ctx", "aria-expanded": "false", "aria-controls": statusPanelId, hidden: true, "data-fk": "chip-ctx" });
  ctxChip.addEventListener("click", () => setStatusOpen(!(S.statusOpen && S.statusOpener === "ctx"), false, "ctx"));
  const modelChip = h("button", { type: "button", class: "tsu-chip tsu-chip-model", hidden: true, "data-fk": "chip-model" });
  modelChip.addEventListener("click", () => {
    if (compareCard.el.hidden) return;
    compareCard.el.scrollIntoView({ block: "start", behavior: reducedMotion ? "auto" : "smooth" });
    const head = compareCard.el.querySelector(".card-title");
    if (head) { head.tabIndex = -1; head.focus({ preventScroll: true }); }
  });
  // Other official coastal alerts in force: one line under the tsunami status,
  // on the first screen, in its own colour. It opens the full list.
  const coastalChip = h("button", { type: "button", class: "tsu-coastal-strip", "aria-expanded": "false", "aria-controls": chipPanelId, hidden: true, "data-fk": "chip-coastal" });
  coastalChip.addEventListener("click", () => setChipOpen(!(S.chipOpen && S.chipKind === "coastal"), false, "coastal"));
  const verifyChip = link("https://www.tsunami.gov", VERIFY_TEXT, "tsu-chip tsu-chip-verify");
  const elChips = h("div", { class: "tsu-chips" }, liveChip, ctxChip, modelChip, verifyChip);

  const elStatusPanel = h("div", { class: "tsu-status-panel tsu-glass", id: statusPanelId, role: "region", "aria-label": "Official bulletin details", hidden: true });
  const elChipPanel = h("div", { class: "tsu-chip-panel tsu-glass", id: chipPanelId, role: "region", "aria-label": "About this copy", hidden: true });
  const elHeader = h("header", { class: "dashboard-header" },
    h("div", { class: "header-title" }, h("h1", null, "Tsunami")),
    elAlert, coastalChip, elChips);
  const elTop = h("div", { class: "tsu-top" }, elLocal, elConn, elNamed, elHeader, elStatusPanel, elChipPanel);

  function panelHead(title, onClose, fk) {
    return h("div", { class: "tsu-panel-head" },
      h("h2", { class: "tsu-panel-title" }, title),
      h("button", { type: "button", class: "tsu-panel-close", "aria-label": "Close " + title, "data-fk": fk, onclick: onClose }, svgIcon(ICON.close)));
  }

  // Find a location: search (combobox) and region buttons. On a phone the row
  // is hidden and the search opens from the map's search button.
  const comboListId = uid("combo-list");
  const comboInput = h("input", {
    type: "text", id: uid("combo"), class: "tribe-select tsu-combo-input", role: "combobox", autocomplete: "off", spellcheck: "false",
    "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": comboListId, "aria-haspopup": "listbox",
    placeholder: "Search a Tribal location, state, county or region"
  });
  const comboList = h("ul", { class: "tsu-combo-list tsu-glass", role: "listbox", id: comboListId, "aria-label": "Matching locations and areas", hidden: true });
  const searchClose = h("button", { type: "button", class: "tsu-search-close", "aria-label": "Close search" }, svgIcon(ICON.close));
  searchClose.addEventListener("click", () => setSearchOpen(false, true));
  const elRegionButtons = h("div", { class: "state-buttons", role: "group", "aria-label": "Filter by state or province" });
  const elSelector = h("section", { class: "selector-section", "aria-label": "Find a location" },
    h("div", { class: "tsu-find" },
      h("label", { class: "tsu-sr-only", for: comboInput.id }, "Find a location: Tribal location, state or province, county or region"),
      h("div", { class: "tsu-combo" }, comboInput, comboList),
      searchClose, elRegionButtons));

  // Map controls: one column of buttons on the right of the map.
  const ctlBtn = (cls, label, pathD, extra) => h("button", Object.assign({ type: "button", class: "tsu-ctl-btn " + cls, "aria-label": label, title: label }, extra || {}), svgIcon(pathD));
  const searchBtn = ctlBtn("tsu-ctl-search", "Search for a place", ICON.search, { "aria-expanded": "false" });
  searchBtn.addEventListener("click", () => setSearchOpen(!S.searchOpen, true));
  const meBtn = ctlBtn("tsu-me-btn", "My location", ICON.me);
  meBtn.title = "Centre the map on my location. The position stays in this browser.";
  const zoomInBtn = ctlBtn("tsu-ctl-zoom-in", "Zoom in", ICON.plus);
  const zoomOutBtn = ctlBtn("tsu-ctl-zoom-out", "Zoom out", ICON.minus);
  zoomInBtn.addEventListener("click", () => { if (S.mapReady) S.map.zoomIn({ duration: reducedMotion ? 0 : 250 }); });
  zoomOutBtn.addEventListener("click", () => { if (S.mapReady) S.map.zoomOut({ duration: reducedMotion ? 0 : 250 }); });
  const legendId = uid("legend");
  const keyBtn = ctlBtn("tsu-ctl-key", "Map key and layers", ICON.key, { "aria-expanded": "false", "aria-controls": legendId });
  keyBtn.addEventListener("click", () => setLegendOpen(!S.legendOpen, "into"));
  const centerBtn = ctlBtn("tsu-ctl-reset", "Reset map view", ICON.reset);
  centerBtn.addEventListener("click", () => { closePopup(); fitRegion(true); });
  const elCtl = h("div", { class: "tsu-ctl", role: "group", "aria-label": "Map controls" },
    searchBtn, meBtn, zoomInBtn, zoomOutBtn, keyBtn, centerBtn);

  const elMap = h("div", { class: "tribal-map" });
  const elMapMsg = h("div", { class: "tsu-map-msg", hidden: true });
  const elMapLoading = h("div", { class: "map-loading" }, h("div", { class: "loading-spinner" }), h("span", null, "Loading map..."));

  // Wave timeline: a slim bar at the bottom of the map.
  const elWaveClock = h("div", { class: "wave-clock" }, "--");
  const elWaveSub = h("p", { class: "wave-sub" }, "--");
  const playBtn = h("button", { type: "button", class: "wave-btn tsu-play", "aria-label": "Play the wave timeline" }, "Play");
  const nowBtn = h("button", { type: "button", class: "wave-btn tsu-now active", "aria-pressed": "true", title: "Follow the current time" }, "Now");
  const slider = h("input", {
    type: "range", id: uid("slider"), class: "tsu-slider", min: "0", max: "0", step: "5", value: "0",
    "aria-label": "Time after the earthquake, in minutes"
  });
  const nowTick = h("div", { class: "tsu-now-tick", hidden: true, "aria-hidden": "true" });
  const elWavePanel = h("div", { class: "wave-time-panel tsu-glass", role: "group", "aria-label": "Wave timeline, modelled and unofficial" },
    playBtn,
    h("div", { class: "tsu-wave-mid" }, elWaveClock, h("div", { class: "tsu-slider-wrap" }, slider, nowTick)),
    nowBtn, elWaveSub);
  playBtn.addEventListener("click", () => setPlaying(!S.playing));
  nowBtn.addEventListener("click", () => { setPlaying(false); S.followNow = true; goToNow(); });
  slider.addEventListener("input", () => {
    setPlaying(false);
    S.followNow = false;
    setTime(Number(slider.value));
  });
  // A finger that lands on the slider and then scrolls the page did not mean
  // to change the time. The browser cancels the touch when it takes it for a
  // scroll, and the time goes back to what it was.
  let sliderBefore = null;
  slider.addEventListener("pointerdown", (ev) => {
    sliderBefore = ev.pointerType === "touch" ? { t: S.t, follow: S.followNow, playing: S.playing } : null;
  });
  slider.addEventListener("pointerup", () => { sliderBefore = null; });
  slider.addEventListener("pointercancel", () => {
    const b = sliderBefore;
    sliderBefore = null;
    if (!b) return;
    S.followNow = b.follow;
    setTime(b.follow ? currentNowClamped() : b.t);
    if (b.playing) setPlaying(true);
  });

  // Map key and layers, behind the key button (open by default on a wide screen).
  const elLegendItems = h("div", { class: "tsu-legend-items" });
  const elMapCaption = h("div", { class: "tsu-map-caption" });
  const elLayers = h("div", { class: "tsu-layers", role: "group", "aria-label": "Map layers" });
  const elLegend = h("div", { class: "map-legend tsu-glass", id: legendId, role: "region", "aria-label": "Map key and layers", hidden: true },
    h("div", { class: "tsu-legend-head" }, h("span", { class: "tsu-kicker" }, "Map key"),
      h("button", { type: "button", class: "tsu-panel-close", "aria-label": "Close the map key", "data-fk": "legend-close", onclick: () => setLegendOpen(false, true) }, svgIcon(ICON.close))),
    elLegendItems, elLayers, elMapCaption);

  // The selected place: a bottom sheet over the map.
  const elFindMsg = h("div", { class: "tsu-find-msg", role: "status", "aria-live": "polite", hidden: true });
  const elSheetBody = h("div", { class: "tsu-sheet-body" });
  const elSheetGrip = h("div", { class: "tsu-sheet-grip", "aria-hidden": "true" });
  const elSheet = h("section", { class: "tsu-sheet tsu-glass", "data-mode": "hint", "aria-label": "Selected place" }, elSheetGrip, elFindMsg, elSheetBody);
  const elHazardNote = h("p", { class: "tsu-hazard-cap tsu-glass", hidden: true });
  const elMapFoot = h("div", { class: "tsu-mapfoot" }, elHazardNote, elWavePanel, elSheet);

  const elMapContainer = h("div", { class: "tribal-map-container" },
    elMap, elCtl, elLegend, elMapFoot, elMapLoading, elMapMsg);
  const elMapNote = h("p", { class: "tsu-map-note" });

  const filterInput = h("input", {
    type: "search", id: uid("filter"), class: "tsu-input", placeholder: "Filter by name", autocomplete: "off",
    spellcheck: "false"
  });
  filterInput.addEventListener("input", () => { S.filterText = filterInput.value; renderList(); });
  const elListInfo = h("div", { class: "tsu-list-info" });
  const elList = h("div", {
    class: "tsu-list", role: "listbox", id: uid("list"), tabindex: "-1",
    "aria-label": "Tribal locations, earliest modelled arrival first"
  });
  elList.addEventListener("keydown", onListKey);
  elList.addEventListener("click", (ev) => {
    const row = ev.target.closest ? ev.target.closest(".tsu-row") : null;
    if (row && elList.contains(row)) selectSite(row.getAttribute("data-site"), "list");
  });
  const elSideHead = h("h2", { class: "tsu-h", tabindex: "-1" }, "Earliest arrival by location");
  const elSide = h("aside", { class: "tsu-side tsu-glass", "aria-label": "Tribal locations by arrival time" },
    h("div", { class: "tsu-side-head" },
      elSideHead,
      h("div", { class: "tsu-filter" }, h("label", { class: "tsu-sr-only", for: filterInput.id }, "Filter the list by name"), filterInput),
      elListInfo),
    elList);
  const elStage = h("section", { class: "tsu-stage", "aria-label": "Tsunami map and arrival times" },
    elSelector,
    h("div", { class: "tsu-main" }, h("div", { class: "tsu-mapcol" }, elMapContainer, elMapNote), elSide));

  // Official vs model, shown only when they differ.
  const compareCard = card("Official Status and Model Estimate Differ", { cls: "tsu-compare-card", badge: "Unofficial model" });
  compareCard.el.hidden = true;

  // Active Warnings and Hazards.
  const alertsCard = card("Active Warnings and Hazards", { full: true, badge: "...", cls: "tsu-alerts-card" });
  const elAlertFilters = h("div", { class: "alert-filter-buttons", role: "group", "aria-label": "Filter alert areas by level" });
  const elAlertsList = h("div", { class: "active-alerts-list" });
  // Coastal flood, high surf and storm surge alerts: always stated here, also
  // when there are none or an issuer could not be reached.
  const elCoastalBlock = h("div", { class: "tsu-coastal-block" });
  const elBulletin = h("div", { class: "tsu-bulletin" });
  append(alertsCard.body, [
    elAlertFilters, elAlertsList, elCoastalBlock, elBulletin,
    link("https://www.tsunami.gov", "Official Status at tsunami.gov", "forecast-link-btn btn-yellow")
  ]);

  // Quick Resources and Emergency Contacts, both filled from resources.json.
  const resourcesCard = card("Quick Resources");
  const contactsCard = card("Emergency Contacts");

  // Instruments and source status.
  const gaugesCard = card("Tide Gauges and DART Buoys", { full: true, badge: "Observed" });
  const sourcesCard = card("Data Sources", { full: true, badge: "Status" });

  const elFooter = h("footer", { class: "dashboard-footer" });
  const elGrid = h("div", { class: "dashboard-grid" },
    alertsCard.el, compareCard.el, contactsCard.el, resourcesCard.el, gaugesCard.el, sourcesCard.el);
  append(dash, [elTop, elStage, elGrid, elFooter]);
  root.appendChild(dash);
  // The host page may leave a "loading, or go to tsunami.gov" line in the
  // mount point for the case where this script never arrives. It goes now.
  for (const boot of Array.from(element.querySelectorAll("[data-tsu-boot]"))) boot.remove();
  element.appendChild(root);

  // Heights the layout needs (the floating header, the banners above it and
  // the stack at the bottom of the map) are measured, not guessed.
  function measure() {
    const head = elHeader.offsetHeight;
    const pre = elLocal.offsetHeight + elConn.offsetHeight + elNamed.offsetHeight;
    dash.style.setProperty("--tsu-head-h", head + "px");
    dash.style.setProperty("--tsu-pre-h", pre + "px");
    dash.style.setProperty("--tsu-foot-h", elMapFoot.offsetHeight + "px");
    queuePastMap();
  }
  // The header goes compact once the map has scrolled away, and comes back
  // only when the map has returned by more than the header's own change in
  // height. Without that gap the two states undo each other: a smaller
  // header moves the page (or the browser moves the scroll position to
  // compensate), which brought the map back into view, which grew the header
  // again, about sixty times a second.
  const mapObserver = null;
  let pastQueued = false;
  let pastMap = false;
  const headH = { open: 0, compact: 0 };
  function checkPastMap() {
    pastQueued = false;
    if (S.destroyed) return;
    const m = elMapContainer.getBoundingClientRect();
    if (!m.height) return;
    headH[pastMap ? "compact" : "open"] = elTop.offsetHeight;
    const change = headH.open && headH.compact ? Math.abs(headH.open - headH.compact) : 220;
    const goCompact = m.height * 0.15 + 64;
    const next = pastMap ? m.bottom < goCompact + change + 32 : m.bottom < goCompact;
    if (next === pastMap) return;
    pastMap = next;
    dash.classList.toggle("tsu-past-map", pastMap);
  }
  function queuePastMap() {
    if (pastQueued) return;
    pastQueued = true;
    win.requestAnimationFrame(checkPastMap);
  }
  doc.addEventListener("scroll", queuePastMap, { capture: true, passive: true, signal: abort.signal });
  win.addEventListener("resize", queuePastMap, { passive: true, signal: abort.signal });
  const resizeObserver = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(() => { if (!S.destroyed) measure(); }) : null;
  if (resizeObserver) for (const el of [elHeader, elLocal, elConn, elNamed, elMapFoot]) resizeObserver.observe(el);
  measure();

  // ---- panels: status, chip, search, key, sheet --------------------------------

  // On a phone the panels share one small screen, so opening one closes the
  // others: no panel may cover another panel's close button.
  function closeOthers(keep) {
    if (!isNarrow()) return;
    if (keep !== "status" && S.statusOpen) setStatusOpen(false);
    if (keep !== "chip" && S.chipOpen) setChipOpen(false);
    if (keep !== "search" && S.searchOpen) setSearchOpen(false);
    if (keep !== "legend" && S.legendOpen) setLegendOpen(false);
  }

  // `opener` is the control that asked (the pill or the other-earthquake
  // chip); closing with the keyboard returns focus to it.
  function setStatusOpen(open, focusBack, opener) {
    S.statusOpen = !!open;
    if (S.statusOpen) { S.chipOpen = false; S.statusOpener = opener === "ctx" ? "ctx" : "pill"; closeOthers("status"); }
    renderStatusPanel();
    renderChipPanel();
    if (S.statusOpen) {
      const close = elStatusPanel.querySelector(".tsu-panel-close");
      if (close) close.focus({ preventScroll: true });
    } else if (focusBack) {
      (S.statusOpener === "ctx" && !ctxChip.hidden ? ctxChip : pillBtn).focus({ preventScroll: true });
    }
  }

  function setChipOpen(open, focusBack, kind) {
    S.chipOpen = !!open;
    if (kind) S.chipKind = kind;
    else if (open) S.chipKind = "live";
    if (S.chipOpen) { S.statusOpen = false; closeOthers("chip"); }
    renderChipPanel();
    renderStatusPanel();
    if (!S.chipOpen && focusBack) (S.chipKind === "coastal" ? coastalChip : liveChip).focus({ preventScroll: true });
    if (S.chipOpen) { const c = elChipPanel.querySelector(".tsu-panel-close"); if (c) c.focus({ preventScroll: true }); }
  }

  function setSearchOpen(open, focus) {
    S.searchOpen = !!open;
    if (S.searchOpen) closeOthers("search");
    dash.classList.toggle("tsu-search-open", S.searchOpen);
    searchBtn.setAttribute("aria-expanded", S.searchOpen ? "true" : "false");
    searchBtn.classList.toggle("active", S.searchOpen);
    if (!focus) return;
    if (S.searchOpen) { comboInput.focus(); openCombo(); } else { closeCombo(); searchBtn.focus({ preventScroll: true }); }
  }

  function setLegendOpen(open, focusBack) {
    S.legendOpen = !!open;
    if (S.legendOpen) closeOthers("legend");
    elLegend.hidden = !S.legendOpen;
    keyBtn.setAttribute("aria-expanded", S.legendOpen ? "true" : "false");
    keyBtn.classList.toggle("active", S.legendOpen);
    if (!S.legendOpen && focusBack) keyBtn.focus({ preventScroll: true });
    if (S.legendOpen && focusBack === "into") { const c = elLegend.querySelector(".tsu-panel-close"); if (c) c.focus({ preventScroll: true }); }
  }

  function setSheet(action) {
    const next = sheetReduce(S.sheet, action);
    if (next === S.sheet) return;
    S.sheet = next;
    renderSheet();
  }

  // Escape unwinds one step: a map popup, then the innermost open panel, then
  // the selected place when focus is in its sheet or on the map.
  root.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    const at = doc.activeElement;
    const onMap = elMap.contains(at);
    if (S.popup) { ev.preventDefault(); closePopup(); }
    else if (S.statusOpen) { ev.preventDefault(); setStatusOpen(false, true); }
    else if (S.chipOpen) { ev.preventDefault(); setChipOpen(false, true); }
    else if (S.legendOpen && (elLegend.contains(at) || at === keyBtn || onMap)) { ev.preventDefault(); setLegendOpen(false, !onMap); }
    else if (S.searchOpen && !combo.open && elSelector.contains(at)) { ev.preventDefault(); setSearchOpen(false, true); }
    else if (S.sheet === "full" && elSheet.contains(at)) {
      ev.preventDefault();
      setSheet("collapse");
      // What was focused may have been in the part that just closed.
      if (!elSheet.contains(doc.activeElement)) {
        const more = elSheetBody.querySelector(".tsu-sheet-more");
        if (more) more.focus({ preventScroll: true });
      }
    }
    else if (S.selectedId && elSheet.contains(at)) { ev.preventDefault(); closeSheet(); }
    else if (S.selectedId && onMap) { ev.preventDefault(); selectSite(null, "map"); }
  });

  // A press outside an open status or copy panel closes it. The control that
  // opens a panel is left alone: its own click decides.
  doc.addEventListener("pointerdown", (ev) => {
    if (S.destroyed || (!S.statusOpen && !S.chipOpen)) return;
    const t = ev.target;
    if (!t || !t.nodeType) return;
    if (elStatusPanel.contains(t) || elChipPanel.contains(t) || elHeader.contains(t) || elSheet.contains(t)) return;
    if (S.statusOpen) setStatusOpen(false);
    if (S.chipOpen) setChipOpen(false);
  }, { signal: abort.signal });

  // Swipe the sheet's grip up for more, down for less; a tap toggles.
  let gripStart = null;
  elSheetGrip.addEventListener("pointerdown", (ev) => {
    gripStart = { y: ev.clientY, id: ev.pointerId };
    try { elSheetGrip.setPointerCapture(ev.pointerId); } catch (err) { /* capture is optional */ }
  });
  elSheetGrip.addEventListener("pointerup", (ev) => {
    if (!gripStart || gripStart.id !== ev.pointerId) return;
    const dy = ev.clientY - gripStart.y;
    gripStart = null;
    const action = swipeAction(dy);
    setSheet(action || "toggle");
  });
  elSheetGrip.addEventListener("pointercancel", () => { gripStart = null; });

  // ---- data ------------------------------------------------------------------

  function applyData() {
    const d = S.data;
    // A place never shows an official level below the one the official
    // message gives for its state or province.
    const official = d.state && d.state.official ? d.state.official : null;
    S.views = sortByEta(siteViews(d.sites, (code) => officialRegionLevel(official, code)));
    S.viewById = new Map(S.views.map((v) => [v.id, v]));
    S.coastalIndex = coastalSiteIndex(d.state || null, S.views);
    if (!S.coastalIndex.size) S.coastalOnly = false;
    S.searchIndex = buildSearchIndex(S.views);
    S.stations = stationViews(d.observations);
    S.isoIndex = isochroneIndex(d.isochrones);
    if (S.selectedId && !S.viewById.has(S.selectedId)) { S.selectedId = null; S.sheet = sheetReduce(S.sheet, "clear"); }
    const max = S.isoIndex.last === null ? 0 : S.isoIndex.last;
    slider.max = String(max);
    slider.step = String(S.isoIndex.step);
    slider.disabled = max === 0;
    playBtn.disabled = max === 0;
    if (S.followNow) S.t = currentNowClamped();
    else S.t = clampMinutes(S.t, max, S.isoIndex.step);
    slider.value = String(S.t);
    renderAll();
    updateMapData();
  }

  function setClock(state) {
    S.clock = makeClock({
      mode: state ? state.mode : null,
      isStatic: opts.isStatic,
      serverTime: state ? state.server_time : null,
      receivedAtMonotonicMs: win.performance.now(),
      monotonicNow: () => win.performance.now(),
      wallNow: () => Date.now()
    });
  }

  // Every data request of the page: <apiBase>/<name>, nothing else. The
  // promise never rejects: a failure is a result with its reason.
  function fetchOne(name) {
    return fetchJson(win.fetch.bind(win), endpointUrl(opts.apiBase, name, opts.isStatic), abort.signal).then(
      (value) => ({ name, ok: true, value }),
      (err) => ({ name, ok: false, error: err && err.message ? err.message : "request failed" }));
  }

  function fetchEndpoints(names) {
    return Promise.all(names.map(fetchOne));
  }

  async function loadEndpoints(names) {
    const out = {};
    for (const r of await fetchEndpoints(names)) {
      if (r.ok) { out[r.name] = r.value; delete S.loadErrors[r.name]; }
      else S.loadErrors[r.name] = r.error;
    }
    return out;
  }

  // A static copy that a scheduled job rebuilds (state.publication.auto):
  // look in the same folder for a newer build and take it. A failed look
  // changes nothing and shows no error bar: the chip already says when the
  // copy has stopped being rebuilt. Selection, open panels, the map view and
  // the slider stay as they are.
  async function refreshStatic() {
    if (S.destroyed || S.refreshing || !opts.isStatic || opts.data) return;
    const cur = S.data.state || null;
    if (!cur || !cur.publication || cur.publication.auto !== true) return;
    S.refreshing = true;
    try {
      const peek = (await fetchEndpoints(["state"]))[0];
      if (S.destroyed || !peek.ok || !usableState(peek.value)) return;
      // The same build as on screen: nothing to do, unless part of it is still missing.
      if (peek.value.server_time === cur.server_time && !S.partialBuild) return;
      // Read the three polled payloads together so they belong to one build.
      const got = {};
      for (const r of await fetchEndpoints(POLLED)) if (r.ok && r.value) got[r.name] = r.value;
      if (S.destroyed) return;
      if (!usableState(got.state)) got.state = peek.value;
      const missing = POLLED.filter((name) => !got[name]);
      if (missing.length) {
        // A newer build exists but one of its files did not arrive. The
        // official status is never held back by another file: it is shown
        // now, the page says that the rest is from the earlier build, and it
        // looks again soon instead of waiting for the next round. Places keep
        // at least the level the new status gives their state or province.
        S.partialBuild = missing;
        S.data.state = got.state;
        setClock(got.state);
        applyData();
        if (!S.refreshRetry) {
          S.refreshRetry = win.setTimeout(() => { S.refreshRetry = null; refreshStatic().catch(() => {}); }, REFRESH_RETRY_SECONDS * 1000);
        }
        return;
      }
      S.partialBuild = null;
      Object.assign(S.data, got);
      setClock(got.state);
      const key = solutionKey(S.data.state, S.data.sites);
      if (key !== S.solutionKey) {
        S.solutionKey = key;
        const again = await fetchEndpoints(["isochrones", "source", "site_areas", "hazard_zones"]);
        if (S.destroyed) return;
        for (const r of again) if (r.ok && r.value) S.data[r.name] = r.value;
      }
      applyData();
    } catch (err) {
      /* keep the last data */
    } finally {
      S.refreshing = false;
    }
  }

  async function firstLoad() {
    if (opts.data) {
      // Preloaded payloads: no request of any kind.
      S.data = Object.assign({}, opts.data);
      if (!S.data.state) {
        S.conn.error = "The preloaded data has no state payload.";
      } else {
        S.conn.everLoaded = true;
        setClock(S.data.state);
        S.solutionKey = solutionKey(S.data.state, S.data.sites);
      }
      applyData();
      return;
    }
    // Every payload is asked for at once, and each part of the page is drawn
    // as its payload arrives. The official status never waits for the map
    // layers: it is on screen as soon as state has been read.
    const pending = {};
    for (const name of POLLED.concat(ONCE)) pending[name] = fetchOne(name);
    const take = async (names) => {
      const got = {};
      for (const name of names) {
        const r = await pending[name];
        if (r.ok) { got[name] = r.value; delete S.loadErrors[name]; }
        else S.loadErrors[name] = r.error;
      }
      return got;
    };
    const first = await take(["state"]);
    if (S.destroyed) return;
    if (first.state && !usableState(first.state)) {
      // Readable, but not a status: say so and show no event data.
      first.state = null;
      S.loadErrors.state = "the status file has no official status block";
    }
    if (!first.state) {
      S.conn.error = S.loadErrors.state || "request failed";
      S.conn.lost = true;
      // With no status there is no event to show. Only the coastline and the
      // sea floor are kept, so the map frame is usable; wave lines, places
      // and gauges that did arrive are not drawn without the status they
      // belong to.
      const frame = await take(["land", "basemap"]);
      if (S.destroyed) return;
      S.data = frame;
      applyData();
      return;
    }
    S.conn.everLoaded = true;
    S.conn.lost = false;
    S.conn.error = null;
    S.data.state = first.state;
    setClock(first.state);
    applyData();
    // Places as soon as they are read; a slow gauge file does not hold them.
    Object.assign(S.data, await take(["sites"]));
    if (S.destroyed) return;
    S.solutionKey = solutionKey(S.data.state, S.data.sites);
    applyData();
    Object.assign(S.data, await take(["observations"]));
    if (S.destroyed) return;
    applyData();
    Object.assign(S.data, await take(ONCE));
    if (S.destroyed) return;
    applyData();
  }

  async function poll() {
    if (S.destroyed || opts.isStatic || opts.data) return;
    if (!S.conn.everLoaded) { await firstLoad(); return; }
    const missing = ONCE.filter((name) => S.loadErrors[name]);
    const got = await loadEndpoints(POLLED.concat(missing));
    if (S.destroyed) return;
    if (got.state && !usableState(got.state)) {
      got.state = null;
      S.loadErrors.state = "the status file has no official status block";
    }
    if (!got.state) {
      // Keep the last data on screen and say that it is stale.
      S.conn.lost = true;
      S.conn.error = S.loadErrors.state || "request failed";
      renderBanners();
      renderAlertBanner();
      renderMapMeta();
      renderSources();
      return;
    }
    S.conn.lost = false;
    S.conn.error = null;
    Object.assign(S.data, got);
    setClock(got.state);
    const key = solutionKey(S.data.state, S.data.sites);
    if (key !== S.solutionKey) {
      S.solutionKey = key;
      const again = await loadEndpoints(["isochrones", "source", "site_areas", "hazard_zones"]);
      if (S.destroyed) return;
      Object.assign(S.data, again);
    }
    applyData();
  }

  function retry() {
    const run = S.conn.everLoaded ? poll() : firstLoad();
    run.catch(() => {}).then(() => { if (!S.destroyed) { renderBanners(); renderAlertBanner(); } });
  }

  // ---- time ------------------------------------------------------------------

  function originTime() {
    const st = S.data.state;
    if (st && st.event && st.event.origin_time) return st.event.origin_time;
    const meta = S.data.sites && S.data.sites.metadata ? S.data.sites.metadata : null;
    return meta ? meta.origin_time : null;
  }

  function sliderMax() {
    return S.isoIndex.last === null ? 0 : S.isoIndex.last;
  }

  function currentNowMinutes() {
    return nowMinutes(originTime(), S.clock.now());
  }

  // "Now" on the slider is the last step already reached, never the next one:
  // the wave line drawn for now must not run ahead of the clock.
  function currentNowClamped() {
    const n = currentNowMinutes();
    if (n === null) return 0;
    return nowStep(n, sliderMax(), S.isoIndex.step);
  }

  function goToNow() {
    setTime(currentNowClamped());
  }

  function setTime(t) {
    S.t = clampMinutes(t, sliderMax(), S.isoIndex.step);
    slider.value = String(S.t);
    renderTime();
    updateMapTime();
  }

  function setPlaying(on) {
    if (on === S.playing) return;
    if (on && sliderMax() === 0) return;
    S.playing = on;
    // The name says what a press does; no pressed state on top of it.
    playBtn.textContent = on ? "Pause" : "Play";
    playBtn.setAttribute("aria-label", on ? "Pause the wave timeline" : "Play the wave timeline");
    playBtn.classList.toggle("active", on);
    if (S.playTimer) { win.clearInterval(S.playTimer); S.playTimer = null; }
    if (on) {
      S.followNow = false;
      if (S.t >= sliderMax()) setTime(0);
      S.playTimer = win.setInterval(() => {
        if (S.t >= sliderMax()) { setPlaying(false); return; }
        setTime(S.t + S.isoIndex.step);
      }, 350);
    }
    renderTime();
  }

  function renderTime() {
    const origin = parseTime(originTime());
    const max = sliderMax();
    const nowMin = currentNowMinutes();
    const marker = nowMarker(nowMin, max);
    nowTick.hidden = !marker.visible;
    if (marker.visible) nowTick.style.setProperty("--tsu-now", String(marker.fraction));
    const following = S.followNow && !S.playing;
    nowBtn.classList.toggle("active", following);
    nowBtn.setAttribute("aria-pressed", following ? "true" : "false");

    if (max === 0) {
      elWaveClock.textContent = S.loading ? "--" : "No wave lines received";
      slider.setAttribute("aria-valuetext", "no wavefront lines");
    } else {
      const at = origin === null ? "origin time not reported" : fmtUtc(origin + S.t * 60000);
      const front = frontAt(S.isoIndex, S.t);
      slider.setAttribute("aria-valuetext", fmtDuration(S.t) + " after the earthquake, " + at);
      // One short line: elapsed time first, clock time after; "modelled"
      // because the wave line is this module's estimate, not an observation.
      setKids(elWaveClock,
        h("span", { class: "tsu-wave-plus" }, "+" + fmtDuration(S.t)),
        " " + (origin === null ? at : fmtUtcClock(origin + S.t * 60000)),
        h("span", { class: "tsu-wave-what" }, front.before ? " - before the first modelled line" : " - modelled wave"));
    }
    let nowText;
    if (nowMin === null) nowText = "Now: no reference time reported.";
    else if (marker.where === "before_origin") nowText = "Now (" + fmtUtcClock(S.clock.now()) + ") is before the origin time.";
    else if (marker.where === "after_end") nowText = "Now (" + fmtUtc(S.clock.now()) + ") is after the modelled period.";
    else nowText = "Now " + fmtUtcClock(S.clock.now()) + " = +" + fmtDuration(nowMin) + (following ? " (following)" : "") + ".";
    setKids(elWaveSub, "Modelled wavefront, unofficial. " + nowText);
  }

  function tick() {
    if (S.destroyed) return;
    const nowMs = S.clock.now();
    for (const [id, row] of S.rows) {
      const v = S.viewById.get(id);
      if (!v) continue;
      const cd = siteCountdown(v, nowMs);
      if (row.cd.textContent !== cd.short) { row.cd.textContent = cd.short; row.cd.title = cd.text; }
      row.cd.className = "tsu-row-cd tsu-cd-" + cd.state;
    }
    if (S.followNow && !S.playing) {
      const t = currentNowClamped();
      if (t !== S.t) setTime(t);
    }
    renderTime();
    updateMapTime();
    renderListInfo();
    if (liveView().stale !== !!S.liveStale) renderChips();
    // Only the countdown changes with the clock; the rest of the sheet (and
    // its scroll position) is left alone.
    const sel = S.selectedId ? S.viewById.get(S.selectedId) : null;
    const cdEl = sel ? elSheetBody.querySelector(".tsu-sheet-cd") : null;
    if (cdEl) {
      const cd = siteCountdown(sel, nowMs);
      if (cdEl.textContent !== cd.text) cdEl.textContent = cd.text;
      cdEl.className = "tsu-sheet-cd tsu-cd-" + cd.state;
    }
  }

  // ---- render ------------------------------------------------------------------

  function renderAll() {
    renderBanners();
    renderAlertBanner();
    renderSelector();
    renderCompare();
    renderMapMeta();
    renderLegend();
    renderList();
    renderTime();
    renderAlerts();
    renderSheet();
    renderResources();
    renderGauges();
    renderSources();
    renderFooter();
  }

  function retryButton() {
    return h("button", { type: "button", class: "wave-btn tsu-btn-inline", "data-fk": "retry", onclick: retry }, "Try again");
  }

  function renderBanners() {
    keepFocus(elConn, () => {
      const state = S.data.state || null;
      const b = bannerView(state, { isStatic: opts.isStatic });
      // An alert region: its words are replaced only when they change, so a
      // screen reader does not repeat the same message at every rebuild.
      const localText = b.localSource ? String(b.localSourceMessage) : "";
      if (localText !== S.localText) {
        S.localText = localText;
        elLocal.hidden = !localText;
        setKids(elLocal, localText ? h("strong", null, localText) : null);
      }
      const where = opts.data ? "the preloaded data" : opts.apiBase;
      if (!S.conn.everLoaded && S.conn.error) {
        elConn.hidden = false;
        setKids(elConn,
          h("strong", null, "Cannot reach the data service."),
          h("span", null, " No data has been received from " + where + " (" + S.conn.error + "), so no event data is shown. " +
            "This page does not substitute example data. Check tsunami.gov for official status."),
          opts.data ? null : retryButton());
      } else if (S.conn.lost) {
        elConn.hidden = false;
        const last = state ? fmtUtc(state.server_time) : "not reported";
        setKids(elConn,
          h("strong", null, "Connection to the data service lost - STALE."),
          h("span", null, " Showing the last data received (data service time " + last + "). It may be out of date (" +
            S.conn.error + "). Check tsunami.gov for official status."),
          retryButton());
      } else if (S.partialBuild && S.partialBuild.length) {
        elConn.hidden = false;
        setKids(elConn,
          h("strong", null, "A newer official status has been read and is shown above."),
          h("span", null, " The rest of that update could not be loaded yet (" + S.partialBuild.map(layerWord).join("; ") +
            "), so those parts are from the earlier update. Trying again. Check tsunami.gov for official status."));
      } else {
        elConn.hidden = true;
        setKids(elConn);
      }
      // An official tsunami alert that another issuer lists: said first and
      // plainly, never drawn as a coastal alert.
      const named = tsunamiNamedView(state);
      const namedText = named.show ? named.text : "";
      if (namedText !== S.namedText) {
        S.namedText = namedText;
        elNamed.hidden = !namedText;
        setKids(elNamed, namedText ? [h("strong", null, "Official tsunami alert listed elsewhere. "), namedText, " ",
          link("https://www.tsunami.gov", "tsunami.gov")] : null);
      }
    });
    renderChips();
    measure();
  }

  // Small chips under the pill: "not live" for a static or replayed copy, a
  // different-earthquake note, model-higher-than-official, and tsunami.gov.
  function renderChips() {
    const state = S.data.state || null;
    const live = liveView();
    S.liveStale = live.stale;
    liveChip.hidden = !live.show;
    liveChip.classList.toggle("tsu-chip-stale", live.stale);
    if (live.show) {
      setKids(liveChip, live.short);
      liveChip.setAttribute("aria-label", live.short + ". Show details about this copy.");
    }
    // The coastal statement. Its accessible name is its visible words, in
    // order, with the joining words added for a screen reader.
    const strip = coastalStripView(state);
    coastalChip.hidden = !strip.show;
    if (strip.show) {
      const sr = (t) => h("span", { class: "tsu-sr-only" }, t);
      coastalChip.className = "tsu-coastal-strip tsu-coastal-tone-" + strip.tone;
      coastalChip.title = "Official coastal alerts. " + COASTAL_SEPARATE;
      setKids(coastalChip,
        strip.tone === "problem" ? null : sr("Official coastal alert in force: "),
        h("span", { class: "tsu-coastal-main" },
          h("span", { class: "tsu-coastal-lead" }, strip.lead + (strip.leadWhere ? ":" : "")),
          strip.leadWhere ? [" ", h("span", { class: "tsu-coastal-where" }, strip.leadWhere)] : null),
        strip.rest.map((t) => [sr("; "), h("span", { class: "tsu-coastal-rest" }, t)]),
        strip.issuerText ? [sr(". Issued by "), h("span", { class: "tsu-coastal-by" }, strip.issuerText)] : null,
        strip.problems.map((t) => [sr(". "), h("span", { class: "tsu-coastal-problem" }, t)]),
        sr(". " + COASTAL_SEPARATE + " Show details."),
        svgChevron());
    }
    const ctx = contextChipView(state);
    ctxChip.hidden = !ctx.show;
    if (ctx.show) setKids(ctxChip, ctx.text);
    const model = modelChipView(state);
    modelChip.hidden = !model.show;
    if (model.show) {
      setKids(modelChip, model.text);
      modelChip.title = model.title;
      modelChip.setAttribute("aria-label", model.text + ". " + model.title + ". Go to the comparison table.");
    }
    renderChipPanel();
  }

  // The device clock is used here only to measure how old the build is.
  function liveView() {
    return liveChipView(S.data.state || null, { isStatic: opts.isStatic, nowMs: Date.now() });
  }

  function renderChipPanel() {
    const state = S.data.state || null;
    const live = liveView();
    const coastal = coastalView(state);
    const kind = S.chipKind === "coastal" ? "coastal" : "live";
    // The coastal panel also opens when no alert is listed but an issuer
    // could not be reached: the statement is on screen then, and it says why.
    const open = S.chipOpen && (kind === "coastal" ? coastalStripView(state).show : live.show);
    if (!open && S.chipOpen) {
      // What the panel was about is gone (an alert ended, the copy went live):
      // close it and keep keyboard focus on the page.
      S.chipOpen = false;
      if (elChipPanel.contains(doc.activeElement)) pillBtn.focus({ preventScroll: true });
    }
    liveChip.setAttribute("aria-expanded", open && kind === "live" ? "true" : "false");
    coastalChip.setAttribute("aria-expanded", open && kind === "coastal" ? "true" : "false");
    elChipPanel.hidden = !open;
    elChipPanel.setAttribute("aria-label", kind === "coastal" ? "Official coastal alerts" : "About this copy");
    if (!open) { setKids(elChipPanel); return; }
    if (kind === "coastal") {
      const fetched = state && state.coastal_alerts && state.coastal_alerts.retrieved_at ? " Fetched " + fmtUtc(state.coastal_alerts.retrieved_at) + "." : "";
      const absence = coastalAbsenceView(state);
      const countText = coastalCountText(coastalCounts(S.coastalIndex));
      keepFocus(elChipPanel, () => setKids(elChipPanel,
        panelHead("Coastal alerts", () => setChipOpen(false, true), "chip-close"),
        h("p", { class: "tsu-coastal-note" }, "Official alerts from the US National Weather Service and Environment Canada for coastal flooding, high surf and storm surge. " +
          "They are separate from the tsunami status and do not change it."),
        coastal.show ? coastalList(coastal, true) : null,
        absence.text ? h("p", { class: "tsu-coastal-absence" }, absence.text) : null,
        coastal.problems.map((t) => h("p", { class: "tsu-card-err" }, t)),
        countText ? h("p", { class: "tsu-coastal-count" }, countText + " They are marked on the map and in the arrival list.") : null,
        h("p", null, "Check ", link("https://www.weather.gov", "weather.gov"), " and ", link("https://weather.gc.ca/warnings/index_e.html?prov=bc", "weather.gc.ca"), " for the latest." + fetched)));
      return;
    }
    keepFocus(elChipPanel, () => setKids(elChipPanel,
      panelHead("About this copy", () => setChipOpen(false, true), "chip-close"),
      live.lines.map((l) => h("p", null, l)),
      h("p", null, "For current alerts go to ", link("https://www.tsunami.gov", "tsunami.gov"), ".")));
  }

  // The official coastal alerts as a list: event and end time, issuer and
  // region, area; with the issuer's headline and instruction when asked.
  function coastalList(coastal, withText) {
    return h("ul", { class: "tsu-coastal-list" }, coastal.items.map((a) => h("li", { class: "tsu-coastal-item tsu-coastal-" + a.kind },
      h("p", { class: "tsu-coastal-event" }, a.event, " ", h("span", { class: "tsu-coastal-until" }, a.until)),
      h("p", { class: "tsu-coastal-issuer" }, a.issuer + (a.region ? ", " + a.region : "")),
      h("p", { class: "tsu-coastal-area" }, a.area),
      withText && a.headline ? h("p", { class: "tsu-coastal-headline" }, a.headline) : null,
      withText && a.instruction ? h("p", { class: "tsu-coastal-instr" }, a.instruction) : null,
      a.url ? h("p", null, link(a.url, "Full alert text (" + a.issuer + ")")) : null)));
  }

  // The official status pill: level word and colour plus the bulletin
  // headline, in one line. A tap opens the full bulletin context.
  function renderAlertBanner() {
    const state = S.data.state || null;
    const p = pillView(state, S.region, { loading: S.loading, connLost: S.conn.lost && S.conn.everLoaded });
    const sig = JSON.stringify([p.statusClass, p.levelKey, p.levelShort, p.text, p.flags, p.ariaLabel]);
    // Rebuild only when something changed, so a poll does not make a screen
    // reader repeat the same status every minute.
    if (sig !== S.alertSig) {
      S.alertSig = sig;
      elAlert.className = "alert-banner tsu-pill " + p.statusClass;
      setKids(pillBtn,
        h("span", { class: "tsu-badge tsu-lvl-" + p.levelKey + " tsu-pill-level" }, p.levelShort),
        h("span", { class: "tsu-pill-text" }, p.text),
        p.flags.length ? h("span", { class: "tsu-pill-flags" }, p.flags.map((f) => {
          const t = statusTag(f.key, f.text);
          if (f.title) t.title = f.title;
          return t;
        })) : null,
        svgChevron());
      pillBtn.setAttribute("aria-label", p.ariaLabel);
    }
    pillBtn.setAttribute("aria-expanded", S.statusOpen ? "true" : "false");
    renderStatusPanel();
    measure();
  }

  function svgChevron() {
    const s = svgIcon(ICON.chevron);
    s.setAttribute("class", "tsu-chev");
    return s;
  }

  // Everything the old header and its scrolling line carried, as a still list.
  function renderStatusPanel() {
    pillBtn.setAttribute("aria-expanded", S.statusOpen ? "true" : "false");
    ctxChip.setAttribute("aria-expanded", S.statusOpen ? "true" : "false");
    elStatusPanel.hidden = !S.statusOpen;
    if (!S.statusOpen) { setKids(elStatusPanel); return; }
    const state = S.data.state || null;
    const v = statusPanelView(state, S.region);
    const ev = v.event;
    keepFocus(elStatusPanel, () => setKids(elStatusPanel,
      panelHead(v.title, () => setStatusOpen(false, true), "status-close"),
      h("p", { class: "tsu-status-level" }, badge(v.levelKey, v.levelShort), " ", v.levelLong + "."),
      v.headline ? h("p", { class: "tsu-status-headline" }, v.headline, v.flags.length ? [" ", v.flags.map((f) => [statusTag("flag", f), " "])] : null) : null,
      h("dl", { class: "tsu-facts" },
        fact("Message", v.center + ", " + v.message),
        fact("Issued", v.issued + (v.issuedText ? " (" + v.issuedText + ")" : "")),
        fact("Data as of", v.dataAsOf),
        fact("Bulletin source", v.bulletinStatusText)),
      v.items.length ? h("ul", { class: "tsu-plain tsu-status-items" }, v.items.map((t) => h("li", null, t))) : null,
      ev ? h("p", { class: "tsu-status-event" }, h("strong", null, "Earthquake modelled here: "),
        ev.magnitudeText + ", " + ev.place + ". Origin " + ev.originText + ". Depth " + ev.depthText + ". USGS " + ev.eventId + " (" + ev.reviewText + ").") : null,
      h("p", { class: "tsu-status-note" }, "Official status wins. This tool never issues, cancels or downgrades an alert. Verify at ",
        link("https://www.tsunami.gov", "tsunami.gov"), ".",
        v.sourceUrl ? [" ", link(v.sourceUrl, "Bulletin as fetched")] : null)));
  }

  // Region buttons (wide screens): the name only. The official level for the
  // region is in the button's title and accessible name, and in the pill when
  // the region is chosen.
  function renderSelector() {
    keepFocus(elRegionButtons, () => {
      const v = alertBannerView(S.data.state || null, S.region);
      setKids(elRegionButtons, v.chips.map((c) => h("button", {
        type: "button", class: "state-btn" + (c.selected ? " active" : ""), "aria-pressed": c.selected ? "true" : "false",
        "data-fk": "region-" + c.region, "data-region": c.region,
        title: c.label + ": official level " + c.long,
        "aria-label": c.label + ", official level: " + c.long,
        onclick: () => setRegion(c.selected ? "all" : c.region, true)
      }, c.label)));
    });
    renderFindMsg();
  }

  // What the list and the map are narrowed to, the "My location" message and
  // the touch-the-map message, at the top of the sheet.
  function renderFindMsg() {
    keepFocus(elFindMsg, () => {
      const parts = [];
      if (S.area || S.region !== "all") {
        const n = filterSites(S.views, { region: S.region, text: "", area: S.area }).length;
        parts.push(h("span", { class: "tsu-find-chip" },
          "Showing " + (S.area ? S.area.label : regionLabel(S.region)) + ": " + n + (n === 1 ? " location. " : " locations. "),
          h("button", { type: "button", class: "wave-btn tsu-btn-inline", "data-fk": "clear-filter", onclick: () => setRegion("all", true) }, "Show all")));
      }
      if (S.geoText) parts.push(h("span", { class: "tsu-geo-msg" + (S.geoOk ? "" : " tsu-geo-bad") }, S.geoText));
      if (S.tapText) parts.push(h("span", { class: "tsu-geo-msg" }, S.tapText));
      elFindMsg.hidden = parts.length === 0;
      setKids(elFindMsg, parts);
    });
    measure();
  }

  function renderCompare() {
    const c = comparisonView(S.data.state || null, S.region);
    compareCard.el.hidden = !c.show;
    // Alone, "Active Warnings and Hazards" takes the whole row; with the
    // comparison it shares the row, two columns on a wide container.
    alertsCard.el.classList.toggle("full-width", !c.show);
    if (!c.show) { setKids(compareCard.body); return; }
    const head = h("tr", null,
      h("th", { scope: "col" }, "Region"),
      h("th", { scope: "col" }, "Official level"),
      h("th", { scope: "col" }, "Model band (unofficial)"),
      h("th", { scope: "col" }, "Model amplitude"),
      h("th", { scope: "col" }, "Relation"),
      h("th", { scope: "col" }, "Sites"));
    const rows = c.rows.map((r) => h("tr", { class: (r.higher ? "tsu-row-higher" : "") + (r.selected ? " tsu-row-selected" : "") },
      h("th", { scope: "row" }, r.region + " - " + r.regionLabel),
      h("td", null, badge(r.officialKey, r.officialShort, "tsu-badge-small")),
      h("td", null, r.modelKey ? badge(r.modelKey, "MODEL: " + r.modelText.toUpperCase(), "tsu-badge-small tsu-badge-model") : r.modelText),
      h("td", null, r.amplitudeText),
      h("td", null, r.relationText),
      h("td", null, r.sites === null ? "not reported" : String(r.sites))));
    setKids(compareCard.body,
      h("p", { class: "tsu-compare-note" },
        "Official status wins. The model estimate is shown beside it and never replaces it. ", unofficial()),
      h("div", { class: "tsu-table-wrap", tabindex: "0", role: "region", "aria-label": "Official level and model band by region" },
        h("table", { class: "tsu-table" }, h("thead", null, head), h("tbody", null, rows))));
  }

  // One small line under the map: what an arrival time means, source status
  // and data-as-of. The earthquake is labelled on the map and in the pill's panel.
  function renderMapMeta() {
    const state = S.data.state || null;
    const labels = state && state.labels ? state.labels : {};
    const summary = sourceSummary(state);
    // Parts of the picture that did not arrive, in plain words.
    const missing = S.loading ? null : missingLayersText(S.loadErrors);
    setKids(elMapNote,
      h("span", null, "Arrival times: " + fmtText(labels.eta_definition, "definition not reported") + " "),
      h("span", { class: "tsu-source-line" }, "Sources: ",
        summary.length ? summary.map((s, i) => [i ? " | " : null, h("span", { class: "tsu-src tsu-src-" + s.statusKey }, s.text)])
          : "no source status received", ". "),
      h("span", null, "Data as of " + fmtUtc(state ? state.data_as_of : null) + "."),
      missing ? h("span", { class: "tsu-missing" }, " " + missing) : null);
  }

  // ---- render: list ----------------------------------------------------------

  function visibleViews() {
    const views = filterSites(S.views, { region: S.region, text: S.filterText, area: S.area });
    return S.coastalOnly ? views.filter((v) => S.coastalIndex.has(v.id)) : views;
  }

  // Rebuilt only when its words change, so a control in it is not replaced
  // under a finger every few seconds.
  function renderListInfo() {
    const shown = S.rows.size;
    const inRegion = filterSites(S.views, { region: S.region, text: "", area: S.area }).length;
    const where = S.area ? S.area.label : regionLabel(S.region);
    const countLine = shown + " of " + inRegion + " in " + where + ", earliest first. " +
      (S.coastalOnly ? "Only places inside a coastal alert area are listed. " : "") + clockNote(S.clock);
    const coastalLine = coastalCountText(coastalCounts(S.coastalIndex));
    // A failed model run is said here, beside the model times and badges it
    // affects, not only in the sources card at the foot of the page.
    const modelError = modelErrorText(S.data.state || null);
    const sig = countLine + "|" + coastalLine + "|" + S.coastalOnly + "|" + modelError;
    if (sig === S.listInfoSig) return;
    S.listInfoSig = sig;
    keepFocus(elListInfo, () => setKids(elListInfo,
      h("p", { class: "tsu-list-count" }, countLine),
      coastalLine ? h("p", { class: "tsu-list-coastal" }, coastalLine + " ",
        h("button", {
          type: "button", class: "wave-btn tsu-btn-inline" + (S.coastalOnly ? " active" : ""), "aria-pressed": S.coastalOnly ? "true" : "false",
          "data-fk": "coastal-only", onclick: () => { S.coastalOnly = !S.coastalOnly; renderList(); }
        }, "List only these")) : null,
      modelError ? h("p", { class: "tsu-card-err tsu-list-modelerr" }, h("strong", null, "Model unavailable. "), modelError) : null,
      h("p", { class: "tsu-list-label" }, "Times, ranges and dashed MODEL badges: ", unofficial())));
  }

  // The model band as a badge that can never be read as an official level:
  // dashed, prefixed MODEL, with the exact unofficial label as its title and
  // accessible name.
  function modelBadge(v) {
    const b = badge(v.modelKey, "MODEL " + String(v.modelBand).toUpperCase(), "tsu-badge-small tsu-badge-model");
    b.title = UNOFFICIAL_LABEL;
    b.setAttribute("aria-label", "Model " + v.modelBandText + ". " + UNOFFICIAL_LABEL);
    return b;
  }

  function renderList() {
    const hadFocus = elList.contains(doc.activeElement);
    const focusedId = hadFocus && doc.activeElement.getAttribute ? doc.activeElement.getAttribute("data-site") : null;
    const views = visibleViews();
    const nowMs = S.clock.now();
    S.rows = new Map();
    const nodes = [];
    for (const v of views) {
      const cd = siteCountdown(v, nowMs);
      const cdEl = h("span", { class: "tsu-row-cd tsu-cd-" + cd.state, title: cd.text }, cd.short);
      const selected = v.id === S.selectedId;
      const coastal = S.coastalIndex.get(v.id) || null;
      // Two lines: name with both badges, then UTC and local arrival with the
      // countdown; a third when the place is inside an official coastal alert
      // area. Everything else is in the sheet when the row is selected.
      const row = h("div", {
        class: "tsu-row" + (selected ? " tsu-row-on" : "") + (v.showBoth ? " tsu-row-both" : ""),
        role: "option", id: elList.id + "-" + cssId(v.id), "data-site": v.id,
        "aria-selected": selected ? "true" : "false", tabindex: "-1"
      },
        h("div", { class: "tsu-row-head" },
          h("span", { class: "tsu-row-name" }, v.name),
          h("span", { class: "tsu-row-state" }, v.stateText),
          h("span", { class: "tsu-row-badges" },
            v.displayIsModel ? badge(v.officialKey, v.officialShort, "tsu-badge-small") : badge(v.displayKey, v.displayShort, "tsu-badge-small"),
            v.modelBand !== null ? modelBadge(v) : null)),
        h("div", { class: "tsu-row-eta" },
          h("span", { class: "tsu-row-times" }, v.etaRow, v.etaLocalRow ? h("span", { class: "tsu-row-local" }, " | " + v.etaLocalRow) : null),
          cdEl),
        coastal ? h("div", { class: "tsu-row-coastal tsu-coastal-" + coastal.kind }, coastalRowText(coastal)) : null,
        v.inconsistency ? h("div", { class: "tsu-row-warn" }, v.inconsistency) : null);
      S.rows.set(v.id, { el: row, cd: cdEl });
      nodes.push(row);
    }
    if (!nodes.length) {
      const inRegion = filterSites(S.views, { region: S.region, text: "", area: S.area }).length;
      const msg = S.data.sites ? emptyListText(S.region, S.filterText, inRegion)
        : (S.loadErrors.sites ? "Tribal locations could not be loaded (" + S.loadErrors.sites + ")."
          : (S.loading ? "Loading Tribal locations..." : "No Tribal location data received."));
      nodes.push(h("p", { class: "tsu-empty" }, msg));
    }
    // Swapped in one step, and the scroll position put back: a refresh must
    // not move the reader's place in the list.
    const keepTop = elList.scrollTop;
    elList.replaceChildren(...nodes);
    if (elList.scrollTop !== keepTop) elList.scrollTop = keepTop;
    // One row is in the tab order: the selected one, or the first.
    const tabRow = (S.selectedId && S.rows.get(S.selectedId)) || S.rows.values().next().value;
    if (tabRow) tabRow.el.tabIndex = 0;
    if (focusedId && S.rows.has(focusedId)) {
      for (const r of S.rows.values()) r.el.tabIndex = -1;
      const r = S.rows.get(focusedId);
      r.el.tabIndex = 0;
      r.el.focus({ preventScroll: true });
      if (elList.scrollTop !== keepTop) elList.scrollTop = keepTop;
    }
    renderListInfo();
  }

  function cssId(id) {
    return String(id).replace(/[^A-Za-z0-9_-]/g, "_");
  }

  function siteDetails(v) {
    return h("dl", { class: "tsu-row-details" },
      v.showBoth || v.displayIsModel ? h("div", { class: "tsu-row-both-note" },
        "Model estimate is higher than, or stands in for, the official level. Both are shown. ", unofficial()) : null,
      v.modelLower ? h("div", { class: "tsu-row-lower" }, "Model band is lower than official. The official level stands.") : null,
      fact("Name in the site layer", v.nameFull),
      fact("Area type", v.areaType),
      fact("Area", v.adminArea === null ? "not reported" : v.adminArea + (v.adminAreaType ? " (" + v.adminAreaType + ")" : "")),
      fact("Official level", v.officialLong + ". Basis: " + v.officialBasis + "."),
      fact("NWS forecast zone", v.zoneNote),
      fact("Modelled arrival", v.etaText + " (" + v.etaWindowText + ")"),
      fact("Local time", v.etaLocalText),
      fact("Measured at", v.etaScope === null ? "not reported" : v.etaScope),
      fact("Arrival method", v.methodText),
      fact("Model band", v.modelBand === null ? "not estimated" : v.modelBandText + " (set by the high end of the range)"),
      fact("Model amplitude", v.hasAmplitude ? v.amplitudeText + ", " + v.amplitudeMethodText : "not estimated"),
      fact("Official and model", v.relationText),
      fact("Water", v.waterClass + "; nearest tidal-water cell " + v.wetCellText + " from the site boundary"),
      fact("Notes", v.notes.join(" | ")),
      fact("Label", UNOFFICIAL_LABEL));
  }

  function onListKey(ev) {
    const ids = Array.from(S.rows.keys());
    if (!ids.length) return;
    const current = doc.activeElement && doc.activeElement.getAttribute ? doc.activeElement.getAttribute("data-site") : null;
    const i = current ? ids.indexOf(current) : -1;
    let next = null;
    if (ev.key === "ArrowDown") next = Math.min(ids.length - 1, i + 1);
    else if (ev.key === "ArrowUp") next = Math.max(0, i - 1);
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = ids.length - 1;
    else if (ev.key === "PageDown") next = Math.min(ids.length - 1, i + 10);
    else if (ev.key === "PageUp") next = Math.max(0, i - 10);
    else if ((ev.key === "Enter" || ev.key === " ") && current) {
      ev.preventDefault();
      selectSite(current, "list");
      return;
    } else if (ev.key === "Escape" && S.selectedId && !S.popup && !S.statusOpen && !S.chipOpen) {
      ev.preventDefault();
      selectSite(null, "list");
      if (current && S.rows.has(current)) S.rows.get(current).el.focus({ preventScroll: true });
      return;
    }
    if (next === null) return;
    ev.preventDefault();
    for (const r of S.rows.values()) r.el.tabIndex = -1;
    const row = S.rows.get(ids[next]);
    row.el.tabIndex = 0;
    row.el.focus();
  }

  // Closing the sheet puts keyboard focus back where the place was opened
  // from. A list row is remembered by its place, not by its node: the list is
  // redrawn on every selection and refresh.
  function closeSheet() {
    const o = S.sheetOrigin || null;
    selectSite(null, "sheet");
    S.sheetOrigin = null;
    let target = null;
    if (o && o.row && S.rows.has(o.row)) target = S.rows.get(o.row).el;
    else if (o && o.node && o.node.isConnected) target = o.node;
    if (!target) target = elSheetBody.querySelector(".tsu-sheet-listbtn") || searchBtn;
    if (!target) return;
    // A row may be further down the page (phone): go back to it.
    target.focus({ preventScroll: !(o && o.row) });
  }

  // True when most of the map is inside the window. On a phone the list is
  // below the map, so a row can be chosen while the map is out of sight.
  function mapOnScreen() {
    const r = elMapContainer.getBoundingClientRect();
    const seen = Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0);
    return seen >= Math.min(r.height, win.innerHeight) * 0.6;
  }

  // One selection shared by the search, the list, the map and the sheet.
  // Choosing the selected place again keeps it selected and shows it again;
  // a place is cleared with the sheet's close button, Escape, or (with a
  // mouse) a click on open water.
  function selectSite(id, from) {
    closePopup();
    if (id && from !== "sheet") {
      const a = doc.activeElement;
      S.sheetOrigin = from === "list" ? { row: id }
        : from === "map" || from === "tap" ? { node: S.mapReady ? S.map.getCanvas() : null }
          : a && a !== doc.body && root.contains(a) && !elSheet.contains(a) ? { node: a } : null;
    }
    S.selectedId = id || null;
    if (S.selectedId && !S.viewById.has(S.selectedId)) S.selectedId = null;
    if (from !== "tap") S.tapText = null;
    S.sheet = sheetReduce(S.sheet, S.selectedId ? "select" : "clear");
    const focusInList = from === "list";
    renderList();
    syncComboText();
    const row = S.selectedId ? S.rows.get(S.selectedId) : null;
    if (row) {
      if (focusInList) row.el.focus({ preventScroll: true });
      scrollRowIntoView(row.el, from !== "list");
    } else if (focusInList && id && S.rows.get(id)) {
      S.rows.get(id).el.focus({ preventScroll: true });
    }
    renderFindMsg();
    renderSheet();
    renderResources();
    updateMapSelection(from === "list" || from === "select" ? "fly" : from === "map" || from === "tap" ? "reveal" : null);
    // On a phone the map and the sheet are above the list. Go to them, so
    // that choosing a row shows its place and does not change something
    // off screen.
    if (focusInList && S.selectedId && !mapOnScreen()) {
      elMapContainer.scrollIntoView({ block: "start", behavior: reducedMotion ? "auto" : "smooth" });
      const title = elSheetBody.querySelector(".tsu-sheet-title");
      if (title) title.focus({ preventScroll: true });
    }
  }

  // Scroll inside the list only when the list is its own scroll box (wide
  // layout). On a phone the page scrolls, and jumping the page away from the
  // map on a marker tap would hide what the reader just touched.
  function scrollRowIntoView(el, onlyIfScrollBox) {
    const scrollBox = elList.scrollHeight > elList.clientHeight + 4;
    if (!scrollBox) { if (!onlyIfScrollBox) el.scrollIntoView({ block: "nearest" }); return; }
    const top = el.getBoundingClientRect().top - elList.getBoundingClientRect().top + elList.scrollTop;
    if (top < elList.scrollTop || top + el.offsetHeight > elList.scrollTop + elList.clientHeight) {
      elList.scrollTop = Math.max(0, top - 8);
    }
  }

  // `keepArea` is set when the region is being changed for an administrative
  // area inside it; any other region change clears the area filter.
  function setRegion(region, fit, keepArea) {
    S.region = normalizeRegion(region);
    if (!keepArea) S.area = null;
    // A selection that is no longer in what is shown is cleared, as in the reference.
    const sel = S.selectedId ? S.viewById.get(S.selectedId) : null;
    if (sel && ((S.region !== "all" && sel.state !== S.region) ||
        (S.area && (sel.adminArea !== S.area.name || sel.state !== S.area.state)))) {
      S.selectedId = null;
      S.sheet = sheetReduce(S.sheet, "clear");
      updateMapSelection(null);
    }
    renderAlertBanner();
    renderSelector();
    renderCompare();
    renderList();
    renderSheet();
    renderResources();
    syncComboText();
    if (fit) fitRegion(true);
  }

  function setArea(area) {
    S.area = area;
    setRegion(area && area.state ? area.state : S.region, true, true);
  }

  // ---- location search: ARIA combobox ------------------------------------------

  const combo = { open: false, items: [], active: -1 };

  function syncComboText() {
    if (doc.activeElement === comboInput && combo.open) return;
    const sel = S.selectedId ? S.viewById.get(S.selectedId) : null;
    comboInput.value = sel ? sel.name : (S.area ? S.area.label : (S.region !== "all" ? regionLabel(S.region) : ""));
  }

  function openCombo() {
    combo.items = searchEntries(S.searchIndex, comboInput.value, 40);
    combo.active = combo.items.length && comboInput.value.trim() ? 0 : -1;
    combo.open = true;
    renderCombo();
  }

  function closeCombo() {
    if (!combo.open) return;
    combo.open = false;
    combo.active = -1;
    renderCombo();
  }

  function renderCombo() {
    comboInput.setAttribute("aria-expanded", combo.open ? "true" : "false");
    comboList.hidden = !combo.open;
    if (!combo.open) { comboInput.removeAttribute("aria-activedescendant"); setKids(comboList); return; }
    const kindWord = { region: "State or province", area: "Area", site: "Tribal location" };
    const nodes = combo.items.map((e, i) => h("li", {
      class: "tsu-combo-opt" + (i === combo.active ? " tsu-combo-active" : ""), role: "option", id: comboListId + "-" + i,
      "aria-selected": i === combo.active ? "true" : "false", "data-i": i
    },
      h("span", { class: "tsu-combo-label" }, e.label),
      h("span", { class: "tsu-combo-sub" }, kindWord[e.kind] + ": " + e.sub)));
    if (!nodes.length) {
      nodes.push(h("li", { class: "tsu-combo-none", role: "option", "aria-disabled": "true", "aria-selected": "false" },
        S.searchIndex.length ? "No Tribal location, state, province, county or region matches." : "No Tribal locations received yet."));
    }
    setKids(comboList, nodes);
    if (combo.active >= 0) {
      comboInput.setAttribute("aria-activedescendant", comboListId + "-" + combo.active);
      const el = comboList.children[combo.active];
      if (el) {
        if (el.offsetTop < comboList.scrollTop) comboList.scrollTop = el.offsetTop;
        else if (el.offsetTop + el.offsetHeight > comboList.scrollTop + comboList.clientHeight) comboList.scrollTop = el.offsetTop + el.offsetHeight - comboList.clientHeight;
      }
    } else {
      comboInput.removeAttribute("aria-activedescendant");
    }
  }

  // A site is selected; a state, province or administrative area filters the
  // list and fits the map to its sites.
  function chooseEntry(e) {
    if (!e) return;
    closeCombo();
    S.geoText = null;
    if (e.kind === "site") {
      const v = S.viewById.get(e.value);
      const hidden = v && ((S.region !== "all" && v.state !== S.region) ||
        (S.area && (v.adminArea !== S.area.name || v.state !== S.area.state)));
      if (hidden) setRegion("all", false);
      selectSite(e.value, "select");
    } else if (e.kind === "region") {
      setRegion(e.value, true);
    } else {
      setArea({ name: e.value, state: e.state, label: e.label });
    }
    renderFindMsg();
    syncComboText();
    // On a phone the search was opened over the map; close it so the map and
    // the sheet are visible again.
    if (S.searchOpen) setSearchOpen(false, e.kind !== "site");
    if (e.kind === "site") {
      const title = elSheetBody.querySelector(".tsu-sheet-title");
      if (title) title.focus({ preventScroll: true });
    }
  }

  comboInput.addEventListener("input", openCombo);
  comboInput.addEventListener("click", () => { if (!combo.open) openCombo(); });
  comboInput.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const down = ev.key === "ArrowDown";
      if (!combo.open) openCombo();
      const n = combo.items.length;
      if (!n) return;
      if (combo.active < 0) combo.active = down ? 0 : n - 1;
      else combo.active = down ? (combo.active + 1) % n : (combo.active - 1 + n) % n;
      renderCombo();
    } else if (ev.key === "Enter") {
      if (combo.open && combo.items.length && (combo.active >= 0 || comboInput.value.trim())) {
        ev.preventDefault();
        chooseEntry(combo.items[combo.active >= 0 ? combo.active : 0]);
      }
    } else if (ev.key === "Escape") {
      if (combo.open) { ev.preventDefault(); closeCombo(); }
      else if (comboInput.value) { ev.preventDefault(); comboInput.value = ""; }
    } else if (ev.key === "Tab") {
      closeCombo();
    }
  });
  comboInput.addEventListener("blur", () => { closeCombo(); syncComboText(); });
  // Keep focus in the input while an option is clicked.
  comboList.addEventListener("mousedown", (ev) => ev.preventDefault());
  comboList.addEventListener("click", (ev) => {
    const li = ev.target.closest ? ev.target.closest(".tsu-combo-opt") : null;
    if (li) chooseEntry(combo.items[Number(li.getAttribute("data-i"))]);
  });

  // ---- "My location" ------------------------------------------------------------
  // Asked only on a click. The position is used in this browser to mark the
  // map and find the nearest listed location. It is not sent to the data
  // service or anywhere else, not written to storage and not put in the URL.

  function setGeo(result) {
    const m = geoMessage(result);
    S.geoText = m.text;
    S.geoOk = m.ok;
    meBtn.disabled = false;
    renderFindMsg();
  }

  function locateMe() {
    const nav = win.navigator;
    if (win.isSecureContext === false) { setGeo({ kind: "insecure" }); return; }
    if (!nav || !nav.geolocation) { setGeo({ kind: "unsupported" }); return; }
    meBtn.disabled = true;
    S.geoText = "Asking the browser for your location...";
    S.geoOk = true;
    renderFindMsg();
    nav.geolocation.getCurrentPosition((pos) => {
      if (S.destroyed) return;
      const lat = pos.coords.latitude;
      const lon = pos.coords.longitude;
      const nearest = nearestSite(S.views, lat, lon);
      const clip = landClipBox(S.data.land);
      const outside = !!clip && !(lon360(lon) >= clip[0][0] && lon360(lon) <= clip[1][0] && lat >= clip[0][1] && lat <= clip[1][1]);
      S.me = { lon, lat };
      updateMe();
      renderLegend();
      if (nearest) {
        if (S.region !== "all" || S.area) setRegion("all", false);
        selectSite(nearest.site.id, "geo");
      }
      if (S.mapReady && !outside) {
        const pts = [[lon, lat]];
        if (nearest) pts.push([nearest.site.lon, nearest.site.lat]);
        try {
          S.map.fitBounds(padBounds(bounds360(pts), 0.5, 0.3), { padding: fitPadding(), maxZoom: 9, duration: reducedMotion ? 0 : 800 });
        } catch (err) { /* the view limits can refuse a box; the marker is still drawn */ }
        elMapContainer.scrollIntoView({ block: "nearest" });
      }
      setGeo({ kind: "ok", nearest, outside });
    }, (err) => {
      if (S.destroyed) return;
      setGeo({ kind: err && err.code === 1 ? "denied" : err && err.code === 3 ? "timeout" : "unavailable" });
    }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 });
  }
  meBtn.addEventListener("click", locateMe);

  function updateMe() {
    if (!S.mapReady) return;
    const src = S.map.getSource("me");
    if (!src) return;
    src.setData(S.me ? { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [S.me.lon, S.me.lat] } }] } : EMPTY_FC);
  }

  // The wave lines can be hidden from the map key, which leaves the official
  // level at each location on its own. The timeline goes with them.
  function setWaveLines(on) {
    S.layers.wavefront = !!on;
    S.view = S.layers.wavefront ? "wave" : "alerts";
    if (!S.layers.wavefront) setPlaying(false);
    elWavePanel.hidden = !S.layers.wavefront;
    updateMapVisibility();
    renderLegend();
    measure();
  }

  // ---- render: Active Warnings and Hazards -------------------------------------

  function renderAlerts() {
    const state = S.data.state || null;
    const a = alertItemsView(state, S.alertFilter);
    alertsCard.badge.textContent = S.loading && !state ? "Loading..." : a.countText + (a.count === 1 ? " tsunami alert area" : a.count === null ? "" : " tsunami alert areas");
    alertsCard.badge.hidden = false;

    keepFocus(elAlertFilters, () => {
      setKids(elAlertFilters, ALERT_FILTERS.map((f) => h("button", {
        type: "button", class: "alert-filter-btn" + (f.id === a.filter ? " active" : ""), "data-filter": f.id,
        "aria-pressed": f.id === a.filter ? "true" : "false", "data-fk": "af-" + f.id,
        onclick: () => { S.alertFilter = f.id; renderAlerts(); }
      }, f.label)));
    });

    if (a.empty) {
      setKids(elAlertsList, h("div", { class: "no-active-alerts tsu-no-alerts" },
        h("p", { class: "no-active-alerts-text tsu-neutral" }, S.loading && !state ? "Loading the official bulletin..." : a.empty.title),
        h("p", { class: "no-active-alerts-sub" }, S.loading && !state ? "" : a.empty.sub)));
    } else {
      setKids(elAlertsList, a.items.map((it) => h("div", { class: "active-alert-item " + it.severityClass + (it.isTsunami ? " is-tsunami" : "") },
        h("div", { class: "active-alert-header" },
          h("span", { class: "active-alert-type" }, it.type),
          badge(it.levelKey, it.tag, "tsu-badge-small")),
        h("p", { class: "active-alert-headline" }, it.headline),
        h("div", { class: "active-alert-meta" }, it.meta.map((m) => h("span", null, m))))));
    }

    const ctx = officialContextView(state);
    if (ctx.second) {
      const s2 = ctx.second;
      append(elAlertsList, [
        h("p", { class: "tsu-kicker tsu-second-head" }, s2.label + " (" + s2.center + ", " + s2.message + ", issued " + s2.issued + ")"),
        h("div", { class: "active-alert-item severity-cancelled" },
          h("div", { class: "active-alert-header" },
            h("span", { class: "active-alert-type" }, s2.headline),
            s2.cancelled ? badge("cancelled", "CANCELLED", "tsu-badge-small") : badge(s2.levelKey, s2.levelShort, "tsu-badge-small")),
          s2.areas.map((a) => h("p", { class: "active-alert-headline" }, badge(a.levelKey, a.short, "tsu-badge-small"), " " + a.text)),
          s2.elsewhere ? h("p", { class: "active-alert-headline" }, badge(s2.elsewhere.levelKey, s2.elsewhere.short, "tsu-badge-small"), " " + s2.elsewhere.text) : null,
          h("div", { class: "active-alert-meta" },
            s2.final ? h("span", null, "Final message for that earthquake") : null,
            s2.sourceUrl ? link(s2.sourceUrl, "Message as fetched") : null))
      ]);
    }

    keepFocus(elCoastalBlock, () => {
      if (!state) { setKids(elCoastalBlock); return; }
      const coastal = coastalView(state);
      const absence = coastalAbsenceView(state);
      const countText = coastalCountText(coastalCounts(S.coastalIndex));
      setKids(elCoastalBlock,
        h("h3", { class: "tsu-kicker tsu-coastal-head" }, "Other official coastal alerts (not tsunami)"),
        coastal.show ? coastalList(coastal, false) : null,
        absence.text ? h("p", { class: "tsu-coastal-absence" }, absence.text) : null,
        countText ? h("p", { class: "tsu-coastal-count" }, countText + " They are marked on the map and in the arrival list.") : null,
        h("p", { class: "tsu-coastal-links" }, "Issuers: ", link("https://www.weather.gov", "US National Weather Service"), " and ",
          link("https://weather.gc.ca/warnings/index_e.html?prov=bc", "Environment Canada"), ". " + COASTAL_SEPARATE));
    });

    keepFocus(elBulletin, () => {
      const official = state && state.official ? state.official : null;
      if (!official) { setKids(elBulletin); return; }
      const v = alertBannerView(state, S.region);
      const inner = [];
      if (Array.isArray(official.forecast_start) && official.forecast_start.length) {
        inner.push(h("p", { class: "tsu-kicker" }, "Official forecast start of tsunami (" + v.center + ")"));
        inner.push(h("ul", { class: "tsu-plain" }, official.forecast_start.map((f) =>
          h("li", null, fmtText(f.site) + ": " + fmtUtc(f.time_utc) + (f.time_text ? " (" + f.time_text + ")" : "")))));
      }
      inner.push(h("p", { class: "tsu-kicker" }, "Official observations"));
      if (Array.isArray(official.observations) && official.observations.length) {
        inner.push(h("ul", { class: "tsu-plain" }, official.observations.map((o) =>
          h("li", null, fmtText(o.site) + ": " + (isNumber(o.max_height_m) ? "maximum height " + fmtNumber(o.max_height_m, 2, "m") : "height not reported") +
            ", " + fmtUtc(o.time_utc, "time not reported") + (o.text ? " - " + o.text : "")))));
      } else {
        inner.push(h("p", null, fmtText(official.observations_text, "not reported")));
      }
      if (v.nextUpdate) inner.push(h("p", null, v.nextUpdate));
      if (official.raw_text) inner.push(h("pre", { class: "tsu-raw", tabindex: "0", "aria-label": "Official bulletin text" }, String(official.raw_text)));
      setKids(elBulletin, details("bulletin", "Official bulletin: forecast start times, observations and full text (" + v.message + ")", inner));
    });

    const v2 = alertBannerView(state, S.region);
    alertsCard.footer.hidden = false;
    setKids(alertsCard.footer,
      h("span", null, "Source: the official bulletin only (" + v2.center + ", " + v2.message + "). ",
        v2.sourceUrl ? link(v2.sourceUrl, "Bulletin as fetched") : "Bulletin link: not reported", ". ",
        "British Columbia: ", link("https://www.emergencyinfobc.gov.bc.ca", "EmergencyInfoBC"), "."),
      h("span", null, "Issued " + v2.issued));
  }

  // ---- render: the sheet for the selected place -------------------------------

  function trackItem(t) {
    const levelBadge = t.levelKey
      ? badge(t.levelKey, t.key === "model_beside" ? "MODEL" : "OFFICIAL", "tsu-badge-small" + (t.key === "model_beside" ? " tsu-badge-model" : ""))
      : null;
    return h("div", { class: "track-item" + (t.wide ? " track-wide" : "") + (t.cls ? " " + t.cls : "") },
      h("div", { class: "track-label" }, t.label),
      h("div", { class: "track-value" }, levelBadge, levelBadge ? " " : null, t.value),
      t.sub.map((s) => h("div", { class: "track-sub" }, s)),
      t.unofficial ? h("div", { class: "track-sub" }, unofficial()) : null,
      t.key === "gauge" && t.stationId !== null && t.stationId !== undefined ? h("div", { class: "track-sub" },
        h("button", { type: "button", class: "wave-btn", "data-fk": "track-gauge", onclick: () => {
          const s = S.stations.find((x) => String(x.id) === String(t.stationId));
          if (s) { setSheet("collapse"); showStation(s, true); }
        } }, "Show gauge on map")) : null,
      t.key === "hazard" && t.hazardLayerLoaded ? h("div", { class: "track-sub" },
        h("button", { type: "button", class: "wave-btn", "data-fk": "track-hazard", "aria-pressed": S.layers.hazard ? "true" : "false", onclick: () => {
          S.layers.hazard = !S.layers.hazard; updateMapVisibility(); renderLegend(); renderSheet();
        } }, S.layers.hazard ? "Hide hazard zones on map" : "Show hazard zones on map")) : null);
  }

  // Nothing selected: one line on how to pick a place. A place selected: its
  // name, arrival time with range and countdown, official level, model band
  // with its range and the unofficial label, and the hazard-zone note. "More"
  // adds everything the old tracking panel had.
  function renderSheet() {
    elSheet.setAttribute("data-mode", S.sheet);
    keepFocus(elSheet, () => {
      const site = S.selectedId ? S.viewById.get(S.selectedId) : null;
      if (!site) {
        setKids(elSheetBody,
          h("p", { class: "tsu-sheet-hint" }, S.views.length
            ? (S.noMap ? "Choose a place from the list or the search for its wave arrival time." : "Choose a place on the map for its wave arrival time.")
            : (S.loading ? "Loading Tribal locations..." : "No Tribal locations received.")),
          S.views.length ? h("button", {
            type: "button", class: "wave-btn tsu-sheet-listbtn", "data-fk": "sheet-list",
            onclick: () => { elSide.scrollIntoView({ block: "start", behavior: reducedMotion ? "auto" : "smooth" }); elSideHead.focus({ preventScroll: true }); }
          }, "List by arrival time") : null);
        measure();
        return;
      }
      const hazard = S.data.hazard_zones;
      const hazardCount = hazard && Array.isArray(hazard.features) ? hazard.features.length : 0;
      const p = placeView(site, { nowMs: S.clock.now(), hazardCount });
      const full = S.sheet === "full";
      const moreId = elSheet.id || (elSheet.id = uid("sheet"));
      const head = h("div", { class: "tsu-sheet-head" },
        h("div", null,
          h("h2", { class: "tsu-sheet-title", tabindex: "-1", "data-fk": "sheet-title" }, p.title),
          p.where ? h("p", { class: "tsu-sheet-where" }, p.where) : null),
        h("div", { class: "tsu-sheet-actions" },
          h("button", {
            type: "button", class: "wave-btn tsu-sheet-more", "aria-expanded": full ? "true" : "false", "aria-controls": moreId,
            "data-fk": "sheet-more", onclick: () => setSheet("toggle")
          }, full ? "Less" : "More"),
          h("button", {
            type: "button", class: "tsu-panel-close", "aria-label": "Close " + p.title, "data-fk": "sheet-close",
            onclick: () => closeSheet()
          }, svgIcon(ICON.close))));
      const eta = p.eta.has
        ? h("div", { class: "tsu-sheet-eta" },
          h("p", { class: "tsu-sheet-when" },
            h("span", { class: "tsu-k" }, "Earliest arrival "),
            h("span", { class: "tsu-sheet-local" }, p.eta.local),
            h("span", { class: "tsu-sheet-cd tsu-cd-" + p.eta.countdown.state }, p.eta.countdown.text)),
          h("p", { class: "tsu-sheet-utc" }, p.eta.utc + " (" + p.eta.window + ")"),
          h("p", { class: "tsu-sheet-method" }, p.eta.method + ". ", h("span", { class: "tsu-unofficial" }, p.eta.label)))
        : h("div", { class: "tsu-sheet-eta" }, h("p", { class: "tsu-sheet-utc" }, p.eta.text));
      const official = h("p", { class: "tsu-sheet-row tsu-sheet-official" },
        h("span", { class: "tsu-k" }, "Official "), badge(p.official.key, p.official.short), h("span", { class: "tsu-sheet-long" }, p.official.long));
      const model = p.model
        ? h("p", { class: "tsu-sheet-row tsu-sheet-model" + (p.model.higher ? " tsu-sheet-model-higher" : "") },
          h("span", { class: "tsu-k" }, "Model "),
          badge(p.model.key, p.model.short, "tsu-badge-model"),
          h("span", { class: "tsu-sheet-range" }, p.model.range + "."),
          p.model.note ? h("span", { class: "tsu-sheet-note" }, p.model.note) : null,
          h("span", { class: "tsu-unofficial" }, p.model.label))
        : h("p", { class: "tsu-sheet-row tsu-sheet-model" }, p.modelMissing);
      let more = null;
      if (full) {
        const t = trackingView(site, { state: S.data.state || null, stations: S.stations, hazard: S.data.hazard_zones || null, nowMs: S.clock.now() });
        more = h("div", { class: "tsu-sheet-more-body" },
          h("div", { class: "track-grid" }, trackItem(t.official), t.modelBeside ? trackItem(t.modelBeside) : null, t.tiles.map(trackItem)),
          siteDetails(site),
          h("p", { class: "track-note" }, h("strong", null, "If an alert is issued for your area: "), t.whatToDo),
          link(t.link.url, t.link.label, "forecast-link-btn btn-yellow"));
      }
      setKids(elSheetBody, head,
        p.inconsistency ? h("p", { class: "tsu-row-warn" }, p.inconsistency) : null,
        official, eta, model,
        coastalForSite(S.data.state || null, site).map((a) => h("p", { class: "tsu-sheet-row tsu-sheet-coastal tsu-coastal-" + a.kind },
          h("span", { class: "tsu-k" }, a.issuer + " "), h("strong", null, a.event), " for this area, " + a.until + ". ",
          h("button", { type: "button", class: "wave-btn tsu-btn-inline", "data-fk": "sheet-coastal", onclick: () => setChipOpen(true, false, "coastal") }, "Details"))),
        h("p", { class: "tsu-sheet-hazard" }, p.hazard),
        more);
    });
    measure();
  }

  // ---- render: Quick Resources and Emergency Contacts ----------------------------

  // The state or province the reader is looking at: the selected site's, else
  // the selected region. Entries for it are listed first; nothing is hidden.
  function resourceRegion() {
    const sel = S.selectedId ? S.viewById.get(S.selectedId) : null;
    if (sel && sel.state) return sel.state;
    return S.region !== "all" ? S.region : null;
  }

  function renderResources() {
    const region = resourceRegion();
    const v = resourcesView(S.resourcesState === "ok" ? S.resources : null, region);
    const top = [
      h("div", { class: "contact-item tsu-contact-911" },
        h("span", { class: "contact-name" }, EMERGENCY_LINE), h("a", { href: "tel:911", class: "contact-phone" }, "911")),
      h("p", { class: "tsu-shaking" }, SHAKING_LINE)
    ];
    keepFocus(contactsCard.body, () => {
      if (!v.available) {
        setKids(contactsCard.body, top,
          h("p", { class: "tsu-card-err" }, S.resourcesState === "loading" ? "Loading the contact list..." : v.unavailableText),
          link("https://www.tsunami.gov", "Official alerts: tsunami.gov", "forecast-link-btn btn-yellow"));
        return;
      }
      setKids(contactsCard.body, top,
        h("p", { class: "tsu-panel-note" }, (v.note ? v.note + " " : "") + "(" + v.checkedText + ")" +
          (region ? " Entries for " + regionLabel(region) + " are listed first." : "")),
        h("div", { class: "tsu-contact-groups" }, v.contactGroups.map((g) => detailsOpen("contacts-" + g.group, g.group + " (" + g.items.length + ")",
          h("ul", { class: "tsu-contact-list" }, g.items.map((c) => h("li", { class: "tsu-contact" + (c.relevant && c.rank < 2 ? " tsu-contact-near" : "") },
            h("div", { class: "tsu-contact-head" },
              h("span", { class: "tsu-contact-name" }, c.name),
              h("span", { class: "tsu-contact-region" }, c.regionText)),
            h("div", { class: "tsu-contact-nums" },
              c.telHref ? h("a", { href: c.telHref, class: "contact-phone" }, c.phone) : h("span", { class: "contact-phone" }, c.phone),
              c.smsHref ? h("a", { href: c.smsHref, class: "tsu-contact-sms" }, "Text " + c.sms) : null),
            c.note || c.audience ? h("p", { class: "tsu-contact-note" }, [c.note, c.audience ? "For: " + c.audience + "." : null].filter(Boolean).join(" ")) : null,
            h("p", { class: "tsu-contact-links" },
              c.url ? [link(c.url, "website"), " | "] : null,
              c.sourceUrl ? link(c.sourceUrl, "source") : "source link not given"))))))),
        h("p", { class: "track-note" }, "For local instructions contact your Tribal or local emergency management office. " +
          "This dashboard does not list Nation-specific contacts."));
    });
    keepFocus(resourcesCard.body, () => {
      if (!v.available) {
        setKids(resourcesCard.body,
          h("p", { class: "tsu-card-err" }, S.resourcesState === "loading" ? "Loading the resource list..." : v.unavailableText),
          link("https://www.tsunami.gov", "Official alerts: tsunami.gov", "forecast-link-btn btn-yellow"));
        return;
      }
      setKids(resourcesCard.body,
        h("div", { class: "tsu-link-groups" }, v.linkGroups.map((g) => h("div", { class: "tsu-link-group" },
          h("h3", { class: "tsu-kicker" }, g.group),
          h("ul", { class: "tsu-link-list" }, g.items.map((l) => h("li", { class: l.relevant && l.rank < 2 ? "tsu-contact-near" : null },
            link(l.url, l.name), h("span", { class: "tsu-contact-region" }, " " + l.regionText))))))),
        h("p", { class: "tsu-footer-small" }, "Links open the agency's own site. " + (v.checkedText ? "List " + v.checkedText + "." : "")));
    });
  }

  // resources.json sits beside embed.js. With preloaded data it is taken
  // from data.resources and nothing is requested.
  async function loadResources() {
    if (opts.data) {
      S.resources = opts.data.resources || null;
      S.resourcesState = S.resources ? "ok" : "failed";
    } else {
      try {
        S.resources = await fetchJson(win.fetch.bind(win), new URL("resources.json", HERE).href, abort.signal);
        S.resourcesState = "ok";
      } catch (err) {
        if (err && err.name === "AbortError") return;
        S.resources = null;
        S.resourcesState = "failed";
      }
    }
    if (!S.destroyed) renderResources();
  }

  // ---- render: gauges, sources, footer ---------------------------------------

  function sparkline(series) {
    const useResidual = series.length > 1 && series.every((r) => isNumber(r[2]));
    const pts = series.map((r) => [parseTime(r[0]), useResidual ? r[2] : r[1]]).filter((p) => p[0] !== null && isNumber(p[1]));
    if (pts.length < 2) return null;
    const t0 = pts[0][0];
    const t1 = pts[pts.length - 1][0];
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of pts) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
    if (!(t1 > t0)) return null;
    const span = hi - lo || 1;
    const W = 160;
    const H = 34;
    const d = pts.map((p, i) => (i ? "L" : "M") + ((p[0] - t0) / (t1 - t0) * W).toFixed(1) + " " + (H - 2 - (p[1] - lo) / span * (H - 4)).toFixed(1)).join(" ");
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "tsu-spark");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", (useResidual ? "Detided residual" : "Water level") + " from " + fmtUtcClock(t0) + " to " + fmtUtcClock(t1) +
      ", lowest " + lo.toFixed(2) + " m, highest " + hi.toFixed(2) + " m");
    const origin = parseTime(originTime());
    const originInside = origin !== null && origin > t0 && origin < t1;
    if (originInside) {
      const x = ((origin - t0) / (t1 - t0) * W).toFixed(1);
      const line = doc.createElementNS(ns, "line");
      line.setAttribute("x1", x); line.setAttribute("x2", x); line.setAttribute("y1", "0"); line.setAttribute("y2", String(H));
      line.setAttribute("class", "tsu-spark-origin");
      svg.appendChild(line);
    }
    const path = doc.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", "tsu-spark-line");
    svg.appendChild(path);
    return h("div", { class: "tsu-spark-box" }, svg,
      h("span", { class: "tsu-spark-cap" }, (useResidual ? "Detided residual, " : "Water level (tide included), ") +
        fmtUtcClock(t0) + " to " + fmtUtcClock(t1) + ", " + lo.toFixed(2) + " to " + hi.toFixed(2) + " m" +
        (originInside ? "; vertical line = earthquake origin" : "")));
  }

  function renderGauges() {
    keepFocus(gaugesCard.body, () => {
      const items = S.stations.map((s) => h("li", { class: "tsu-card tsu-card-" + s.statusKey },
        h("div", { class: "tsu-card-head" },
          h("strong", null, s.name), h("span", { class: "tsu-card-kind" }, s.kind + (s.state ? ", " + s.state : "") + ", station " + fmtText(s.id)),
          statusTag(s.statusKey, s.statusWord),
          s.lon !== null ? h("button", {
            type: "button", class: "wave-btn tsu-btn-inline", "data-fk": "gauge-" + s.id,
            "aria-label": "Show " + s.name + " on the map",
            onclick: () => showStation(s, true)
          }, "Show on map") : null),
        h("dl", { class: "tsu-facts" },
          fact("Latest level", s.levelText),
          fact("Detided residual", s.residualText + " (" + s.detideText + ")"),
          fact("Largest residual since origin", s.maxResidualText),
          fact("Newest sample", s.recordTime),
          fact("Age", s.age)),
        s.caution ? h("p", { class: "tsu-card-caution" }, h("strong", null, "Caution: "), s.caution) : null,
        s.suspectText || s.noiseText || s.detideNote ? h("p", { class: "tsu-card-detail" },
          [s.suspectText, s.noiseText, s.detideNote].filter(Boolean).join("; ") + ".") : null,
        s.error ? h("p", { class: "tsu-card-err" }, "Error reported by the source: " + s.error) : null,
        sparkline(s.series)));
      let body;
      if (items.length) body = h("ul", { class: "tsu-cards" }, items);
      else if (S.loadErrors.observations) body = h("p", { class: "tsu-empty" }, "Observations could not be loaded (" + S.loadErrors.observations + ").");
      else body = h("p", { class: "tsu-empty" }, S.loading ? "Loading observations..." : "No gauge or buoy observations received.");
      setKids(gaugesCard.body,
        h("p", { class: "tsu-panel-note" }, "Measured water levels (instrument observations). The residual is the level with the predicted tide removed."),
        body);
    });
  }

  function renderSources() {
    keepFocus(sourcesCard.body, () => {
      const rows = sourcesView(S.data.state || null);
      const items = rows.map((s) => h("li", { class: "tsu-card tsu-card-" + s.statusKey },
        h("div", { class: "tsu-card-head" }, h("strong", null, s.label), statusTag(s.statusKey, s.statusWord)),
        h("p", { class: "tsu-card-detail" }, s.detail),
        h("dl", { class: "tsu-facts" },
          fact("Newest record", s.recordTime),
          fact("Age", s.age),
          fact("Fetched", s.retrievedAt),
          fact("Stale after", s.limit)),
        s.sourceUrl ? h("p", { class: "tsu-card-url" }, link(s.sourceUrl, s.sourceUrl)) : null));
      const errs = Object.keys(S.loadErrors).map((name) => h("li", null, layerWord(name) + ": " + S.loadErrors[name]));
      const modelError = modelErrorText(S.data.state || null);
      setKids(sourcesCard.body,
        modelError ? h("p", { class: "tsu-card-err" }, h("strong", null, "Model: UNAVAILABLE. "), modelError) : null,
        S.conn.lost && S.conn.everLoaded ? h("p", { class: "tsu-card-err" },
          "Connection to the data service is lost. The statuses below are the last ones received and may be out of date.") : null,
        items.length ? h("ul", { class: "tsu-cards" }, items)
          : h("p", { class: "tsu-empty" }, S.loading ? "Loading source status..." : "No source status received."),
        errs.length ? h("div", { class: "tsu-card-err" }, h("p", null, "Could not load from the data service:"), h("ul", { class: "tsu-plain" }, errs)) : null);
    });
  }

  function renderFooter() {
    keepFocus(elFooter, () => {
      const state = S.data.state || null;
      const labels = state && state.labels ? state.labels : {};
      const val = validationView(state ? state.validation : null);
      const meta = S.data.sites && S.data.sites.metadata ? S.data.sites.metadata : null;
      const basemap = S.data.basemap || null;
      const sep = () => h("span", { "aria-hidden": "true" }, "|");
      setKids(elFooter,
        h("div", { class: "footer-sources" },
          link("https://www.tsunami.gov", "NOAA NTWC"), sep(),
          link("https://www.weather.gov", "NOAA/NWS"), sep(),
          link("https://earthquake.usgs.gov", "USGS Earthquakes"), sep(),
          link("https://tidesandcurrents.noaa.gov", "NOAA CO-OPS"), sep(),
          link("https://www.ndbc.noaa.gov", "NDBC"), sep(),
          link("https://maplibre.org", "MapLibre")),
        h("div", { class: "tsu-about" },
          h("p", null, h("strong", null, "Arrival time (ETA): "), fmtText(labels.eta_definition, "definition not reported")),
          h("p", null, h("strong", null, "Method: "), fmtText(meta ? meta.method : null, "not reported") + ". ", unofficial()),
          labels.official_first ? h("p", null, String(labels.official_first)) : null,
          val ? h("div", { class: "tsu-validation" },
            h("p", null, h("strong", null, "Travel-time check against official forecast arrival times for this event:")),
            h("ul", { class: "tsu-plain" }, val.lines.map((l) => h("li", null, l))),
            val.sourceUrl ? h("p", null, "Official times: ", link(val.sourceUrl, val.sourceUrl)) : null) : null,
          h("p", null, h("strong", null, "Sources: "), ATTRIBUTIONS.join("; ") + "."),
          siteSources(S.views).length ? h("p", null, h("strong", null, "Tribal location layer (as named in the data): "), siteSources(S.views).join("; ") + ".") : null,
          basemap && basemap.attribution ? h("p", null, "Basemap: " + String(basemap.attribution) + ".") : null,
          h("p", { class: "tsu-footer-small" },
            "ATNI-SHIELD tsunami module. Public (T0) data only. This page sends nothing to anyone: no analytics and no requests other than to its own data service. " +
            "It does not issue, cancel or downgrade any alert. Official status: tsunami.gov.")));
    });
  }

  // ---- legend and layer toggles ----------------------------------------------

  function renderLegend() {
    const item = (cls, text) => h("div", { class: "legend-item" }, h("span", { class: "legend-swatch " + cls, "aria-hidden": "true" }), h("span", null, text));
    const levels = [
      item("tsu-sw-dot tsu-lvl-warning", "Warning"),
      item("tsu-sw-dot tsu-lvl-advisory", "Advisory"),
      item("tsu-sw-dot tsu-lvl-watch", "Watch"),
      item("tsu-sw-dot tsu-lvl-information", "Information"),
      item("tsu-sw-dot tsu-lvl-no_threat", "No threat"),
      item("tsu-sw-dot tsu-lvl-under_evaluation", "Under evaluation"),
      item("tsu-sw-dot tsu-lvl-not_reported", "Not reported"),
      item("tsu-sw-ring", "Ring: model estimate higher than official (unofficial)")
    ];
    const wave = S.view === "wave" ? [
      item("tsu-sw-source", "Epicentre and candidate rupture"),
      item("tsu-sw-reached", "Travel time passed"),
      item("tsu-sw-line tsu-sw-front", "Modelled wavefront"),
      item("tsu-sw-line tsu-sw-now", "Wavefront now"),
      item("tsu-sw-line tsu-sw-iso", "Every 15 min")
    ] : [item("tsu-sw-source", "Epicentre")];
    keyBtn.setAttribute("aria-expanded", S.legendOpen ? "true" : "false");
    keyBtn.classList.toggle("active", S.legendOpen);
    elLegend.hidden = !S.legendOpen;
    // Coastal alert marks are in the key only while such an alert is in force.
    const cc = coastalCounts(S.coastalIndex);
    const coastalKey = [
      cc.warning ? item("tsu-sw-coastal tsu-sw-coastal-warning", "Inside an official coastal warning area (halo with a ring)") : null,
      cc.total - cc.warning > 0 ? item("tsu-sw-coastal", "Inside an official coastal advisory, watch or statement area (halo)") : null
    ];
    setKids(elLegendItems, wave, levels, coastalKey,
      item("tsu-sw-gauge", "Gauge or buoy"),
      item("tsu-sw-area", "Tribal lands"),
      S.layers.hazard ? item("tsu-sw-hazard", "Official hazard zone") : null,
      S.me ? item("tsu-sw-me", "Your location") : null);

    keepFocus(elLayers, () => {
      const hazard = S.data.hazard_zones;
      const hazardCount = hazard && Array.isArray(hazard.features) ? hazard.features.length : 0;
      if (hazardCount === 0) S.layers.hazard = false;
      const toggle = (key, text, disabled) => {
        const id = uid("layer");
        const box = h("input", { type: "checkbox", id, "data-fk": "layer-" + key, disabled: disabled ? true : null });
        box.checked = !!S.layers[key];
        box.addEventListener("change", () => {
          if (key === "wavefront") { setWaveLines(box.checked); return; }
          S.layers[key] = box.checked; updateMapVisibility(); renderLegend(); renderSheet();
        });
        return h("div", { class: "tsu-toggle" }, box, h("label", { for: id }, text));
      };
      setKids(elLayers,
        h("span", { class: "tsu-kicker" }, "Layers"),
        toggle("wavefront", "Wave lines and timeline (modelled)"),
        toggle("areas", "Tribal lands"),
        toggle("gauges", "Gauges and buoys"),
        toggle("hazard", "Official hazard zones (" + HAZARD_ZONE_CAVEAT + ")" + (hazardCount === 0 ? " - not loaded" : ""), hazardCount === 0));
    });
    renderMapCaption();
  }

  // The scenario label of the hazard zones stays on the map while they are
  // shown, whether or not the key is open.
  function renderMapCaption() {
    setKids(elMapCaption, h("span", null, "Wavefront, arrival times, model bands: ", unofficial()));
    const parts = [];
    if (S.layers.hazard) {
      const hazard = S.data.hazard_zones;
      const seen = new Set();
      const names = [];
      for (const f of (hazard && hazard.features) || []) {
        const p = f.properties || {};
        const scenario = fmtText(p.scenario, "not reported");
        const text = "scenario " + (scenario.length > 70 ? scenario.slice(0, scenario.indexOf(":") > 0 ? scenario.indexOf(":") : 70) : scenario) +
          ", publisher " + fmtText(p.publisher, "not reported");
        if (!seen.has(text)) { seen.add(text); names.push(text); }
      }
      parts.push("Official hazard zones shown (" + names.slice(0, 4).join("; ") + (names.length > 4 ? "; and more" : "") + "): " + HAZARD_ZONE_CAVEAT + ".");
    }
    elHazardNote.hidden = parts.length === 0;
    setKids(elHazardNote, parts);
    measure();
  }

  // ---- map -------------------------------------------------------------------

  const levelMatch = (values, fallback) => {
    const expr = ["match", ["get", "lvl"]];
    for (const k of Object.keys(values)) expr.push(k, values[k]);
    expr.push(fallback);
    return expr;
  };

  function strokeExpr() {
    return ["case", ["<=", ["get", "eta_minutes"], S.t], C.white,
      ["match", ["get", "lvl"], ["not_reported", "unknown"], C.inkFaint, C.base]];
  }

  async function startMap() {
    let lib;
    try {
      lib = await loadMapLibrary();
    } catch (err) {
      mapMessage("The map library could not be loaded, so there is no map. The alert banner, the list and the panels still work.");
      return;
    }
    if (S.destroyed) return;
    S.lib = lib;
    let map;
    try {
      map = new lib.Map({
        container: elMap,
        style: {
          version: 8,
          sources: {},
          layers: [{ id: "ocean", type: "background", paint: { "background-color": C.ocean } }]
        },
        center: [-150, 50],
        zoom: 2.2,
        minZoom: 0.6,
        maxZoom: 13,
        renderWorldCopies: true,
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        fadeDuration: 0,
        // The page scrolls, so a plain wheel or one-finger drag must not be
        // swallowed by the map: zoom is ctrl + wheel, the + and - buttons,
        // double click or the keyboard; touch pan is two fingers. A tap
        // still selects a place.
        cooperativeGestures: true
      });
    } catch (err) {
      mapMessage("The map could not start in this browser (WebGL is needed). The status, the list and the panels still work.");
      return;
    }
    S.map = map;
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new lib.ScaleControl({ maxWidth: 100, unit: "metric" }), "bottom-right");
    const canvas = map.getCanvas();
    canvas.setAttribute("aria-label", "Map of the North Pacific: epicentre, modelled wavefront, Tribal locations and gauges. " +
      "Arrow keys pan, plus and minus zoom. Touch or click a location to see its arrival time. The same locations are in the list.");
    // A missing optional layer must not stop the page, but it is logged.
    map.on("error", (e) => { win.console.warn("tsunami map:", e && e.error ? e.error.message : e); });
    map.on("load", () => {
      if (S.destroyed) return;
      addLayers();
      S.mapReady = true;
      elMapLoading.classList.add("hidden");
      updateMapData();
      if (!S.fitted && !S.loading) fitRegion(false);
    });
    map.on("click", onMapClick);
    map.on("dblclick", () => { if (S.waterTimer) { win.clearTimeout(S.waterTimer); S.waterTimer = null; } });
    // Once the reader has moved the map themselves, the page does not move
    // it again unless they ask.
    map.on("movestart", (e) => {
      if (!e || !e.originalEvent) return;
      S.moved = true;
      if (S.tapText) { S.tapText = null; renderFindMsg(); }
    });
    map.on("mousemove", (e) => {
      const hit = hitTest(e.point);
      map.getCanvas().style.cursor = hit ? "pointer" : "";
    });
  }

  // No map: the controls that only move the map go, and the hint stops
  // pointing at dots that are not there.
  function mapMessage(text) {
    S.noMap = true;
    dash.classList.add("tsu-no-map");
    for (const b of [zoomInBtn, zoomOutBtn, centerBtn, keyBtn]) b.hidden = true;
    if (S.legendOpen) setLegendOpen(false);
    setPlaying(false);
    elWavePanel.hidden = true;
    renderSheet();
    elMapLoading.classList.add("hidden");
    elMapMsg.hidden = false;
    elMapMsg.textContent = text;
  }

  function addLayers() {
    const map = S.map;
    const src = (id) => map.addSource(id, { type: "geojson", data: EMPTY_FC });
    ["land", "hazard", "areas", "iso", "quake", "gauges", "sites", "me"].forEach(src);

    map.addLayer({ id: "land-fill", type: "fill", source: "land", paint: { "fill-color": C.land, "fill-antialias": true } });
    map.addLayer({ id: "land-line", type: "line", source: "land", paint: { "line-color": C.landLine, "line-width": 0.6, "line-opacity": 0.55 } });

    map.addLayer({ id: "hazard-fill", type: "fill", source: "hazard", layout: { visibility: "none" }, paint: { "fill-color": C.hazard, "fill-opacity": 0.28 } });
    map.addLayer({ id: "hazard-line", type: "line", source: "hazard", layout: { visibility: "none" }, paint: { "line-color": C.hazard, "line-width": 1.2, "line-dasharray": [3, 2] } });

    const isArea = ["match", ["geometry-type"], ["Polygon", "MultiPolygon"], true, false];
    map.addLayer({ id: "areas-fill", type: "fill", source: "areas", filter: isArea, paint: { "fill-color": C.ink, "fill-opacity": 0.08 } });
    map.addLayer({ id: "areas-line", type: "line", source: "areas", filter: isArea, paint: { "line-color": C.ink, "line-width": 0.9, "line-opacity": 0.6 } });

    const none = ["==", ["get", "minutes"], -1];
    map.addLayer({
      id: "iso-context", type: "line", source: "iso", filter: ["==", ["get", "major"], true],
      paint: {
        "line-color": C.inkFaint,
        "line-width": ["case", ["==", ["%", ["get", "minutes"], 60], 0], 1.1, 0.6],
        "line-opacity": ["case", ["==", ["%", ["get", "minutes"], 60], 0], 0.6, 0.3]
      }
    });
    map.addLayer({ id: "iso-passed", type: "line", source: "iso", filter: none, paint: { "line-color": C.wave, "line-width": 0.9, "line-opacity": 0.45 } });
    map.addLayer({ id: "iso-now", type: "line", source: "iso", filter: none, paint: { "line-color": C.ink, "line-width": 1.8, "line-dasharray": [2, 2] } });
    map.addLayer({ id: "iso-front-case", type: "line", source: "iso", filter: none, layout: { "line-join": "round" }, paint: { "line-color": C.base, "line-width": 6, "line-opacity": 0.7 } });
    map.addLayer({ id: "iso-front", type: "line", source: "iso", filter: none, layout: { "line-join": "round" }, paint: { "line-color": C.wave, "line-width": 3 } });

    const patch = ["==", ["get", "kind"], "rupture_patch"];
    const epi = ["==", ["get", "kind"], "epicenter"];
    map.addLayer({ id: "rupture-fill", type: "fill", source: "quake", filter: patch, paint: { "fill-color": C.source, "fill-opacity": 0.22 } });
    map.addLayer({ id: "rupture-line", type: "line", source: "quake", filter: patch, paint: { "line-color": C.source, "line-width": 1.6 } });
    map.addLayer({ id: "epi-ring", type: "circle", source: "quake", filter: epi, paint: { "circle-radius": 11, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": C.source, "circle-stroke-width": 2 } });
    map.addLayer({ id: "epi-dot", type: "circle", source: "quake", filter: epi, paint: { "circle-radius": 4.5, "circle-color": C.source, "circle-stroke-color": C.white, "circle-stroke-width": 1.5 } });

    map.addLayer({
      id: "gauges", type: "circle", source: "gauges",
      paint: {
        "circle-radius": 4.5, "circle-color": C.base, "circle-stroke-width": 2,
        "circle-stroke-color": ["match", ["get", "status"], "ok", C.gauge, C.inkFaint]
      }
    });

    const radius = levelMatch({ warning: 8, advisory: 7, watch: 6.5, information: 6, under_evaluation: 6 }, 5);
    const zoomed = (extra) => ["interpolate", ["linear"], ["zoom"],
      2, ["+", ["*", 0.62, radius], extra], 6, ["+", radius, extra], 10, ["+", ["*", 1.35, radius], extra]];
    // Places inside an official coastal alert area: a sea-green halo under
    // the dot. A warning also has a crisp ring, so the two kinds are not told
    // apart by strength of colour alone. The words are in the list, the sheet
    // and the key.
    map.addLayer({
      id: "sites-coastal", type: "circle", source: "sites", filter: ["!=", ["get", "coastal"], ""],
      paint: {
        "circle-radius": zoomed(5),
        "circle-color": C.coastal,
        "circle-opacity": ["match", ["get", "coastal"], "warning", 0.4, 0.28],
        "circle-stroke-color": C.coastal,
        "circle-stroke-width": ["match", ["get", "coastal"], "warning", 1.5, 0]
      }
    });
    map.addLayer({
      id: "sites-ring", type: "circle", source: "sites", filter: ["!=", ["get", "ring"], ""],
      paint: {
        "circle-radius": zoomed(3), "circle-color": "rgba(0,0,0,0)",
        "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 2, 1.2, 6, 2],
        "circle-stroke-color": ["match", ["get", "ring"], "warning", C.level.warning, "advisory", C.level.advisory, "information", C.level.information, C.inkFaint]
      }
    });
    map.addLayer({
      id: "sites", type: "circle", source: "sites",
      layout: { "circle-sort-key": levelMatch({ warning: 6, advisory: 5, watch: 4, information: 3, under_evaluation: 2, no_threat: 1 }, 0) },
      paint: {
        "circle-radius": zoomed(0),
        "circle-color": levelMatch(C.level, C.level.unknown),
        "circle-stroke-width": 1.5,
        "circle-stroke-color": strokeExpr()
      }
    });
    // The selected place: a white ring over a dark casing. White, not a hue:
    // sea green belongs to coastal alerts and the level colours to levels.
    map.addLayer({
      id: "site-selected-case", type: "circle", source: "sites", filter: ["==", ["get", "site_id"], ""],
      paint: { "circle-radius": zoomed(7), "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 6, "circle-stroke-color": C.base, "circle-stroke-opacity": 0.85 }
    });
    map.addLayer({
      id: "site-selected", type: "circle", source: "sites", filter: ["==", ["get", "site_id"], ""],
      paint: { "circle-radius": zoomed(7), "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 3, "circle-stroke-color": C.white }
    });
    // The reader's own position, drawn only after they ask for it.
    map.addLayer({ id: "me-halo", type: "circle", source: "me", paint: { "circle-radius": 13, "circle-color": "rgba(255,255,255,0.18)", "circle-stroke-color": C.white, "circle-stroke-width": 1.5 } });
    map.addLayer({ id: "me-dot", type: "circle", source: "me", paint: { "circle-radius": 5.5, "circle-color": "#3B82F6", "circle-stroke-color": C.white, "circle-stroke-width": 2 } });
  }

  function updateMapData() {
    if (!S.mapReady) return;
    const map = S.map;
    const d = S.data;
    const set = (id, fc) => { const s = map.getSource(id); if (s) s.setData(fc && Array.isArray(fc.features) ? fc : EMPTY_FC); };
    let refit = false;
    set("land", d.land);
    // The land layer is clipped to the basin. Keep the view inside that box
    // so its straight cut edges are never on screen.
    if (d.land && S.landBoxFor !== d.land) {
      S.landBoxFor = d.land;
      const clip = landClipBox(d.land);
      try { map.setMaxBounds(clip && isNarrow() ? [[clip[0][0], 0], [clip[1][0], 84]] : clip); } catch (err) { win.console.warn("tsunami map: could not set the view limits", err); }
      if (S.fitted && !S.moved && !S.selectedId) refit = true;
    }
    set("hazard", d.hazard_zones);
    set("areas", d.site_areas);
    set("iso", d.isochrones);
    set("quake", d.source);
    set("sites", sitesGeoJson(S.views, S.coastalIndex));
    set("gauges", {
      type: "FeatureCollection",
      features: S.stations.filter((s) => s.lon !== null && s.lat !== null).map((s) => ({
        type: "Feature", properties: { station_id: String(s.id), status: s.statusKey },
        geometry: { type: "Point", coordinates: [s.lon, s.lat] }
      }))
    });
    updateMe();
    updateBathymetry();
    updateEpicentreLabel();
    updateMapVisibility();
    updateMapTime();
    updateMapSelection(false);
    if (!S.fitted && S.views.length) { S.fitted = true; fitRegion(false); }
    else if (refit) fitRegion(false);
  }

  // Optional shaded-depth images listed by the basemap payload. With preloaded
  // data only inline (data:) images are used, so there is still no request.
  function updateBathymetry() {
    const map = S.map;
    const list = S.data.basemap && Array.isArray(S.data.basemap.bathymetry) ? S.data.basemap.bathymetry : [];
    const wanted = list.filter((b) => b && typeof b.url === "string" && Array.isArray(b.coordinates) && b.coordinates.length === 4)
      .filter((b) => !opts.data || /^data:/i.test(b.url));
    const key = JSON.stringify(wanted.map((b) => [b.url.slice(0, 200), b.coordinates]));
    if (key === S.bathyKey) return;
    S.bathyKey = key;
    for (const id of S.bathyIds) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
    S.bathyIds = [];
    wanted.forEach((b, i) => {
      const id = "bathy-" + i;
      map.addSource(id, { type: "image", url: new URL(relativeToBase(opts.apiBase, b.url), doc.baseURI).href, coordinates: b.coordinates });
      map.addLayer({ id, type: "raster", source: id, paint: { "raster-opacity": 0.85, "raster-fade-duration": 0 } }, "land-fill");
      S.bathyIds.push(id);
    });
  }

  function updateEpicentreLabel() {
    const ev = eventView(S.data.state || null);
    if (S.epiMarker) { S.epiMarker.remove(); S.epiMarker = null; }
    if (!ev || ev.lon === null || ev.lat === null) return;
    const el = h("div", { class: "tsu-epi-label" }, ev.magnitudeText + " | origin " + ev.originText);
    S.epiMarker = new S.lib.Marker({ element: el, anchor: "left", offset: [16, 0] }).setLngLat([ev.lon, ev.lat]).addTo(S.map);
    el.removeAttribute("tabindex");
    el.setAttribute("aria-hidden", "true");
  }

  function updateMapVisibility() {
    if (!S.mapReady) return;
    const map = S.map;
    const vis = (ids, on) => ids.forEach((id) => { if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none"); });
    vis(["areas-fill", "areas-line"], S.layers.areas);
    vis(["gauges"], S.layers.gauges);
    vis(["iso-context", "iso-passed", "iso-now", "iso-front-case", "iso-front", "rupture-fill", "rupture-line"], S.layers.wavefront);
    vis(["hazard-fill", "hazard-line"], S.layers.hazard);
  }

  function updateMapTime() {
    if (!S.mapReady) return;
    const map = S.map;
    const front = frontAt(S.isoIndex, S.t);
    const fm = front.minutes === null ? -1 : front.minutes;
    const nowMin = currentNowMinutes();
    const nowFront = nowMin === null ? { minutes: null } : frontAt(S.isoIndex, nowMin);
    const nm = nowFront.minutes === null ? -1 : nowFront.minutes;
    const key = fm + "|" + S.t;
    if (S.lastFront !== key) {
      S.lastFront = key;
      map.setFilter("iso-front", ["==", ["get", "minutes"], fm]);
      map.setFilter("iso-front-case", ["==", ["get", "minutes"], fm]);
      map.setFilter("iso-passed", ["all", ["==", ["get", "major"], true], ["<=", ["get", "minutes"], S.t]]);
      map.setPaintProperty("sites", "circle-stroke-color", strokeExpr());
    }
    // The dashed now line is drawn only when the slider is somewhere else.
    const showNow = (S.followNow && !S.playing) || nm === fm ? -1 : nm;
    if (S.lastNowFront !== showNow) {
      S.lastNowFront = showNow;
      map.setFilter("iso-now", ["==", ["get", "minutes"], showNow]);
    }
  }

  // `how`: "fly" moves the map to the site (search, list); "reveal" pans only
  // when the site is hidden under the header, the controls or the sheet (a
  // touch on the map); null leaves the view alone.
  function updateMapSelection(how) {
    if (!S.mapReady) return;
    const map = S.map;
    map.setFilter("site-selected", ["==", ["get", "site_id"], S.selectedId || ""]);
    map.setFilter("site-selected-case", ["==", ["get", "site_id"], S.selectedId || ""]);
    const v = S.selectedId ? S.viewById.get(S.selectedId) : null;
    if (!v || v.lon === null) return;
    if (how === "fly") moveTo([v.lon, v.lat], Math.max(map.getZoom(), 6.5));
    else if (how === "reveal") {
      const at = [v.lon, v.lat];
      win.requestAnimationFrame(() => win.setTimeout(() => { if (!S.destroyed && S.mapReady) reveal(at); }, reducedMotion ? 0 : 260));
    }
  }

  function isNarrow() {
    return root.clientWidth < 768;
  }

  // The part of the map not covered by the floating header, the control
  // column and the bottom stack (time bar and sheet).
  function clearArea() {
    const mapH = elMap.clientHeight;
    const narrow = isNarrow();
    const top = narrow ? elHeader.offsetHeight + 8 : 8;
    const bottom = Math.min(elMapFoot.offsetHeight + 12, Math.round(mapH * (narrow ? 0.6 : 0.45)));
    return { top, bottom, left: narrow ? 8 : 16, right: elCtl.offsetWidth + 16 };
  }

  function moveTo(center, zoom) {
    const map = S.map;
    const a = clearArea();
    const offset = [Math.round((a.left - a.right) / 2), Math.round((a.top - a.bottom) / 2)];
    if (reducedMotion) map.easeTo({ center, zoom, offset, duration: 0 });
    else map.flyTo({ center, zoom, offset, duration: 900, essential: false });
  }

  function reveal(lngLat) {
    const map = S.map;
    const a = clearArea();
    const w = elMap.clientWidth;
    const hgt = elMap.clientHeight;
    const p = map.project(lngLat);
    const margin = 24;
    const inside = p.x >= a.left + margin && p.x <= w - a.right - margin && p.y >= a.top + margin && p.y <= hgt - a.bottom - margin;
    if (inside) return;
    const cx = a.left + (w - a.left - a.right) / 2;
    const cy = a.top + (hgt - a.top - a.bottom) / 2;
    map.panBy([p.x - cx, p.y - cy], { duration: reducedMotion ? 0 : 400 });
  }

  function regionBox() {
    const pts = filterSites(S.views, { region: S.region, text: "", area: S.area })
      .filter((v) => v.lon !== null).map((v) => [v.lon, v.lat]);
    if (S.region === "all" && !S.area) {
      const ev = eventView(S.data.state || null);
      if (ev && ev.lon !== null) pts.push([ev.lon, ev.lat]);
      for (const s of S.stations) if (s.lon !== null) pts.push([s.lon, s.lat]);
    }
    if (!pts.length) return [[160, 30], [245, 66]];
    return padBounds(bounds360(pts));
  }

  // Room for the overlays that sit on the map.
  function fitPadding() {
    const a = clearArea();
    return { top: a.top + 8, bottom: a.bottom + 4, left: a.left + 12, right: a.right };
  }

  function fitRegion(animate) {
    if (!S.mapReady) return;
    const box = regionBox();
    if (!box) return;
    try {
      S.map.fitBounds(box, { padding: fitPadding(), maxZoom: 8.5, duration: animate && !reducedMotion ? 800 : 0 });
    } catch (err) {
      S.map.jumpTo({ center: [-150, 50], zoom: 2.2 });
    }
  }

  function hitTest(point) {
    if (!S.mapReady) return null;
    const map = S.map;
    // A finger is wider than a pointer.
    const pad = isNarrow() ? 14 : 6;
    const box = [[point.x - pad, point.y - pad], [point.x + pad, point.y + pad]];
    const order = ["sites", "gauges", "epi-dot", "epi-ring", "rupture-fill", "hazard-fill"];
    const layers = order.filter((id) => map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== "none");
    if (!layers.length) return null;
    const feats = map.queryRenderedFeatures(box, { layers });
    if (!feats.length) return null;
    if (feats.some((x) => x.layer.id === "sites")) {
      // Of several dots under the finger, the one nearest its centre.
      let best = null;
      for (const f of feats) {
        if (f.layer.id !== "sites" || !f.geometry || !Array.isArray(f.geometry.coordinates)) continue;
        const q = map.project(f.geometry.coordinates);
        const d = (q.x - point.x) * (q.x - point.x) + (q.y - point.y) * (q.y - point.y);
        if (!best || d < best.d) best = { f, d };
      }
      if (best) return best.f;
    }
    for (const id of order) {
      const f = feats.find((x) => x.layer.id === id);
      if (f) return f;
    }
    return null;
  }

  // True when the event came from a mouse (or a pen), not a finger. A finger
  // covers what it touches, so it gets help finding the nearest place; a
  // mouse pointer is exact and gets exactly what it clicked.
  function isMouseEvent(e) {
    const o = e && e.originalEvent ? e.originalEvent : null;
    if (o && typeof o.pointerType === "string" && o.pointerType) return o.pointerType !== "touch";
    return !(win.matchMedia && win.matchMedia("(pointer: coarse)").matches);
  }

  function onMapClick(e) {
    const f = hitTest(e.point);
    const mouse = isMouseEvent(e);
    if (S.waterTimer) { win.clearTimeout(S.waterTimer); S.waterTimer = null; }
    if (!f || f.layer.id === "rupture-fill" || f.layer.id === "hazard-fill") {
      if (mouse) {
        if (!f) {
          // A click on open water closes a popup, or else lets go of the
          // selected place. It waits a moment first, so that a double click
          // to zoom changes nothing.
          S.waterTimer = win.setTimeout(() => {
            S.waterTimer = null;
            if (S.destroyed) return;
            if (S.popup) closePopup();
            else if (S.selectedId) selectSite(null, "map");
          }, 280);
          return;
        }
      } else {
        // A finger, not on a dot: the nearest Tribal location within its
        // reach, with the distance said in the sheet.
        const pick = tapPick(filterSites(S.views, { region: S.region, text: "", area: S.area }),
          e.lngLat.lat, e.lngLat.lng, tapRadiusKm(e.lngLat.lat, S.map.getZoom()));
        if (pick.site) {
          S.tapText = tapText(pick);
          selectSite(pick.site.id, "tap");
          return;
        }
        if (!f) {
          if (S.popup) closePopup();
          else if (!S.selectedId) { S.tapText = tapText(pick); renderFindMsg(); }
          return;
        }
      }
    }
    const id = f.layer.id;
    if (id === "sites") {
      selectSite(f.properties.site_id, "map");
    } else if (id === "gauges") {
      const s = S.stations.find((x) => String(x.id) === String(f.properties.station_id));
      if (s) showStation(s, false);
    } else if (id === "epi-dot" || id === "epi-ring") {
      openPopup(e.lngLat, epicentrePopup(), "other");
    } else if (id === "rupture-fill") {
      openPopup(e.lngLat, rupturePopup(f.properties), "other");
    } else if (id === "hazard-fill") {
      openPopup(e.lngLat, hazardPopup(f.properties), "other");
    }
  }

  function showStation(s, fly) {
    if (!S.mapReady || s.lon === null) return;
    if (!S.layers.gauges) { S.layers.gauges = true; renderLegend(); updateMapVisibility(); }
    openPopup([s.lon, s.lat], stationPopup(s), "other", fly ? "bottom" : null);
    if (fly) {
      moveTo([s.lon, s.lat], Math.max(S.map.getZoom(), 5.5));
      elMapContainer.scrollIntoView({ block: "center" });
    }
  }

  function closePopup() {
    if (S.popup) { const p = S.popup; S.popup = null; p.remove(); }
  }

  function openPopup(lngLat, node, kind, anchor) {
    closePopup();
    const popupOptions = { closeButton: true, closeOnClick: false, focusAfterOpen: false, maxWidth: "320px", offset: 12 };
    if (anchor) popupOptions.anchor = anchor;
    const popup = new S.lib.Popup(popupOptions);
    popup.setLngLat(lngLat).setDOMContent(node).addTo(S.map);
    S.popup = popup;
    S.popupKind = kind;
    popup.on("close", () => { if (S.popup === popup) S.popup = null; });
  }

  function stationPopup(s) {
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, s.name),
      h("p", { class: "tsu-pop-sub" }, s.kind + (s.state ? ", " + s.state : "") + ", station " + fmtText(s.id) + " ", statusTag(s.statusKey, s.statusWord)),
      h("dl", { class: "tsu-pop-facts" },
        fact("Latest level", s.levelText),
        fact("Detided residual", s.residualText + " (" + s.detideText + ")"),
        fact("Largest residual since origin", s.maxResidualText),
        fact("Newest sample", s.recordTime),
        fact("Age", s.age)),
      s.caution ? h("p", { class: "tsu-card-caution" }, h("strong", null, "Caution: "), s.caution) : null,
      h("p", { class: "tsu-pop-label" }, "Instrument observation, not a model value."));
  }

  function epicentrePopup() {
    const ev = eventView(S.data.state || null);
    if (!ev) return h("div", { class: "tsu-pop" }, h("p", null, "Earthquake record: not reported."));
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, ev.magnitudeText),
      h("p", { class: "tsu-pop-sub" }, ev.place),
      h("dl", { class: "tsu-pop-facts" },
        fact("Origin time", ev.originText),
        fact("Depth", ev.depthText),
        fact("Epicentre", fmtLatLon(ev.lat, ev.lon)),
        fact("Record", "USGS " + ev.eventId + " (" + ev.reviewText + ")")));
  }

  function rupturePopup(p) {
    const num = (v, d, u) => fmtNumber(typeof v === "string" ? Number(v) : v, d, u);
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, "Candidate rupture patch " + fmtText(p.candidate)),
      h("p", { class: "tsu-pop-sub" }, "One of the nodal planes of the moment tensor. Which plane ruptured is not known."),
      h("dl", { class: "tsu-pop-facts" },
        fact("Slip type", fmtText(p.slip_type)),
        fact("Strike / dip / rake", num(p.strike, 0, "deg") + " / " + num(p.dip, 0, "deg") + " / " + num(p.rake, 0, "deg")),
        fact("Length x width", num(p.length_km, 0, "km") + " x " + num(p.width_km, 0, "km")),
        fact("Scaling relation", fmtText(p.scaling))),
      h("p", { class: "tsu-pop-label" }, unofficial()));
  }

  function hazardPopup(p) {
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, "Official hazard zone"),
      h("dl", { class: "tsu-pop-facts" },
        fact("Zone", fmtText(p.zone)),
        fact("Scenario", fmtText(p.scenario)),
        fact("Publisher", fmtText(p.publisher)),
        fact("Citation", fmtText(p.citation))),
      h("p", { class: "tsu-pop-label" }, "Published planning zone: " + HAZARD_ZONE_CAVEAT + "."));
  }

  // ---- start and stop ----------------------------------------------------------

  setWaveLines(true);
  setLegendOpen(S.legendOpen);
  renderAll();

  const stylesReady = ensureStyles(doc);
  firstLoad().catch((err) => {
    if (S.destroyed || (err && err.name === "AbortError")) return;
    S.conn.error = err && err.message ? err.message : "load failed";
  }).then(() => {
    if (S.destroyed) return;
    S.loading = false;
    renderAll();
  });
  stylesReady.then(() => {
    if (S.destroyed) return;
    measure();
    return startMap();
  });
  loadResources();

  S.timers.push(win.setInterval(tick, 5000));
  if (opts.isStatic && !opts.data) {
    S.timers.push(win.setInterval(() => { refreshStatic().catch(() => {}); }, STATIC_REFRESH_SECONDS * 1000));
  }
  if (!opts.isStatic && !opts.data) {
    S.timers.push(win.setInterval(() => { poll().catch(() => {}); }, opts.pollSeconds * 1000));
  }

  function destroy() {
    if (S.destroyed) return;
    S.destroyed = true;
    abort.abort();
    if (resizeObserver) resizeObserver.disconnect();
    if (mapObserver) mapObserver.disconnect();
    for (const t of S.timers) win.clearInterval(t);
    if (S.playTimer) win.clearInterval(S.playTimer);
    if (S.refreshRetry) win.clearTimeout(S.refreshRetry);
    if (S.waterTimer) win.clearTimeout(S.waterTimer);
    closePopup();
    if (S.epiMarker) S.epiMarker.remove();
    if (S.map) { try { S.map.remove(); } catch (err) { /* already gone */ } }
    S.map = null;
    S.mapReady = false;
    root.remove();
    releaseStyles(doc);
  }

  return { destroy };
}
