// ATNI-SHIELD tsunami module: map UI and embed wrapper (CONTRACT section 8).
//
//   import { mount } from "./embed.js";
//   const handle = mount(element, { apiBase, static, region, data, pollSeconds });
//   handle.destroy();
//
// Layout, section order and class names follow the operator's reference
// dashboard (docs/reference/tribal-tsunami-dashboard.html): header with the
// main alert, location selector and region buttons, "Tsunami Map and Earliest
// Arrival Times", "Active Warnings and Hazards", "Local Tsunami Hazard
// Tracking", "Quick Resources", "Emergency Contacts", footer. The reference
// used Leaflet with online tiles; this port draws the same map with the
// vendored MapLibre GL JS and offline layers.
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
  bannerView, comparisonView, eventView, modelErrorText, officialContextView, sourceSummary, sourcesView,
  stationViews, statusWord, tickerItems, validationView
} from "./lib/status.js";
import { geoMessage, nearestSite, trackingView } from "./lib/tracking.js";
import { EMERGENCY_LINE, SHAKING_LINE, resourcesView } from "./lib/resources.js";
import {
  bounds360, clampMinutes, frontAt, isochroneIndex, landClipBox, lon360, nowMarker, nowMinutes, padBounds
} from "./lib/wavefront.js";
import { ONCE, POLLED, endpointUrl, fetchJson, normalizeOptions, relativeToBase, solutionKey } from "./lib/data.js";

const HERE = new URL(".", import.meta.url);
const STYLE_ATTR = "data-tsu-style";
const EMPTY_FC = { type: "FeatureCollection", features: [] };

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
  source: "#FF6BD6",
  gauge: "#14B8A6",
  hazard: "#FFD166",
  level: {
    warning: "#EF4444",
    advisory: "#F97316",
    watch: "#EAB308",
    information: "#9DB4FF",
    no_threat: "#22C55E",
    under_evaluation: "#C792EA",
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
    data: {},
    loadErrors: {},
    views: [],
    viewById: new Map(),
    stations: [],
    isoIndex: isochroneIndex(null),
    clock: { kind: "none", referenceMs: null, now: () => null },
    t: 0,
    followNow: true,
    playing: false,
    conn: { everLoaded: false, lost: false, error: null },
    solutionKey: null,
    open: new Set(),
    layers: { areas: true, gauges: true, wavefront: true, hazard: false },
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

  // ---- skeleton: reference section order -------------------------------------

  const root = h("div", { class: "tsu-root", lang: "en" });
  const dash = h("div", { class: "flood-dashboard", role: "region", "aria-label": "Tsunami" });

  // Header with the main alert. The local-source message, the replay banner
  // and the connection notice sit above it; the whole block stays on screen.
  const elLocal = h("div", { class: "tsu-local", role: "alert", hidden: true });
  const elReplay = h("div", { class: "tsu-replay", hidden: true });
  const elConn = h("div", { class: "tsu-conn", role: "alert", hidden: true });
  const elAlertDyn = h("div", { class: "alert-content" });
  const elAlert = h("div", { class: "alert-banner status-unknown", role: "status", "aria-live": "polite", "aria-label": "Official tsunami status" },
    elAlertDyn);
  // One line of secondary official context that scrolls inside the header.
  // The moving copy is hidden from assistive technology; the same text is in
  // a visually hidden paragraph, so it is read once and in full.
  const elTickerTrack = h("div", { class: "tsu-ticker-track", "aria-hidden": "true" });
  const elTickerText = h("p", { class: "tsu-sr-only" });
  const elTicker = h("div", {
    class: "tsu-ticker", tabindex: "0", role: "group", hidden: true,
    "aria-label": "More official information. Focus or hover pauses the scrolling line."
  }, elTickerTrack, elTickerText);
  const elHeader = h("header", { class: "dashboard-header" },
    h("div", { class: "header-title" }, h("h1", null, "Tsunami")),
    elAlert, elTicker);
  const elTop = h("div", { class: "tsu-top" }, elLocal, elReplay, elConn, elHeader);

  // Selector section: location search (combobox), "My location", region buttons.
  const comboListId = uid("combo-list");
  const comboInput = h("input", {
    type: "text", id: uid("combo"), class: "tribe-select tsu-combo-input", role: "combobox", autocomplete: "off", spellcheck: "false",
    "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": comboListId, "aria-haspopup": "listbox",
    placeholder: "Search Tribal location, state or province, county or region"
  });
  const comboList = h("ul", { class: "tsu-combo-list tsu-glass", role: "listbox", id: comboListId, "aria-label": "Matching locations and areas", hidden: true });
  const meBtn = h("button", {
    type: "button", class: "state-btn tsu-me-btn", "aria-label": "My location",
    title: "Centre the map on my location. The position stays in this browser."
  }, svgIcon("M12 2v3m0 14v3M2 12h3m14 0h3M12 8a4 4 0 100 8 4 4 0 000-8z"), h("span", { class: "tsu-wide-only" }, "My location"));
  const elRegionButtons = h("div", { class: "state-buttons", role: "group", "aria-label": "Filter by state or province" });
  const elFindMsg = h("div", { class: "tsu-find-msg", role: "status", "aria-live": "polite", hidden: true });
  const elSelector = h("section", { class: "selector-section", "aria-label": "Find a location" },
    h("div", { class: "tsu-find" },
      h("label", { class: "tsu-sr-only", for: comboInput.id }, "Find a location: Tribal location, state or province, county or region"),
      h("div", { class: "tsu-combo" }, comboInput, comboList),
      meBtn, elRegionButtons),
    elFindMsg);

  // Official vs model, shown only when they differ.
  const compareCard = card("Official Status and Model Estimate Differ", { cls: "tsu-compare-card", badge: "Compare" });
  compareCard.el.hidden = true;

  // Map card.
  const mapCard = card("Tsunami Map and Earliest Arrival Times", { full: true, badge: "..." });
  const elEventStrip = h("div", { class: "event-strip", "aria-live": "polite" });
  const elMap = h("div", { class: "tribal-map" });
  const elMapMsg = h("div", { class: "tsu-map-msg", hidden: true });
  const elMapLoading = h("div", { class: "map-loading" }, h("div", { class: "loading-spinner" }), h("span", null, "Loading map..."));

  const elWaveClock = h("div", { class: "wave-clock" }, "--");
  const elWaveSub = h("div", { class: "wave-sub" }, "--");
  const playBtn = h("button", { type: "button", class: "wave-btn", "aria-pressed": "false", "aria-label": "Play the wave timeline" }, "Play");
  const nowBtn = h("button", { type: "button", class: "wave-btn active", "aria-pressed": "true", title: "Follow the current time" }, "Now");
  const slider = h("input", {
    type: "range", id: uid("slider"), class: "tsu-slider", min: "0", max: "0", step: "5", value: "0",
    "aria-label": "Time after the earthquake, in minutes"
  });
  const nowTick = h("div", { class: "tsu-now-tick", hidden: true, "aria-hidden": "true" });
  const elWavePanel = h("div", { class: "wave-time-panel tsu-glass", role: "group", "aria-label": "Wave timeline" },
    elWaveClock, elWaveSub,
    h("div", { class: "wave-controls" }, playBtn, h("div", { class: "tsu-slider-wrap" }, slider, nowTick), nowBtn));
  playBtn.addEventListener("click", () => setPlaying(!S.playing));
  nowBtn.addEventListener("click", () => { setPlaying(false); S.followNow = true; goToNow(); });
  slider.addEventListener("input", () => {
    setPlaying(false);
    S.followNow = false;
    setTime(Number(slider.value));
  });

  const viewBtn = (view, label, title, pathD) => {
    const b = h("button", { type: "button", class: "map-view-btn tsu-glass", "data-view": view, "aria-pressed": "false", title }, svgIcon(pathD), h("span", null, label));
    b.addEventListener("click", () => setView(view));
    return b;
  };
  const viewButtons = [
    viewBtn("wave", "Wave ETA", "Modelled wave travel time from the epicentre",
      "M3 12c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2M3 18c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2M3 6c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2"),
    viewBtn("alerts", "Alerts", "Official alert level at each Tribal location, without the wave lines",
      "M12 9v4m0 4h.01M10.3 3.9L2.5 17.5A2 2 0 004.2 20.5h15.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z")
  ];
  const elViewControls = h("div", { class: "map-view-controls", role: "group", "aria-label": "Switch map view" }, viewButtons);
  const centerBtn = h("button", { type: "button", class: "map-center-btn tsu-glass", title: "Reset View", "aria-label": "Reset map view" },
    svgIcon("M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"));
  centerBtn.addEventListener("click", () => { closePopup(); fitRegion(true); });
  const elLegendItems = h("div", { class: "tsu-legend-items" });
  const elMapCaption = h("div", { class: "tsu-map-caption" });
  const elLayers = h("div", { class: "tsu-layers", role: "group", "aria-label": "Map layers" });
  const elLegend = h("div", { class: "map-legend tsu-glass" }, elLegendItems, elLayers, elMapCaption);
  const elMapContainer = h("div", { class: "tribal-map-container" },
    elMap, elWavePanel, elViewControls, centerBtn, elLegend, elMapLoading, elMapMsg);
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
  const elSide = h("aside", { class: "tsu-side tsu-glass", "aria-label": "Tribal locations by arrival time" },
    h("div", { class: "tsu-side-head" },
      h("h3", { class: "tsu-h" }, "Earliest arrival by location"),
      h("div", { class: "tsu-filter" }, h("label", { class: "tsu-sr-only", for: filterInput.id }, "Filter the list by name"), filterInput),
      elListInfo),
    elList);
  append(mapCard.body, [
    elEventStrip,
    h("div", { class: "tsu-main" }, h("div", { class: "tsu-mapcol" }, elMapContainer, elMapNote), elSide)
  ]);

  // Active Warnings and Hazards.
  const alertsCard = card("Active Warnings and Hazards", { full: true, badge: "...", cls: "tsu-alerts-card" });
  const elAlertFilters = h("div", { class: "alert-filter-buttons", role: "group", "aria-label": "Filter alert areas by level" });
  const elAlertsList = h("div", { class: "active-alerts-list" });
  const elBulletin = h("div", { class: "tsu-bulletin" });
  append(alertsCard.body, [
    elAlertFilters, elAlertsList, elBulletin,
    link("https://www.tsunami.gov", "Official Status at tsunami.gov", "forecast-link-btn btn-yellow")
  ]);

  // Local Tsunami Hazard Tracking.
  const trackCard = card("Local Tsunami Hazard Tracking", { full: true, badge: "Local", cls: "tsu-track-card" });
  const elTrackName = h("span", { class: "forecast-location-name" }, "Select a Tribe above");
  const elTrackContent = h("div", { class: "tsu-track-content", "aria-live": "polite" });
  append(trackCard.body, [h("div", { class: "forecast-location" }, elTrackName), elTrackContent]);

  // Quick Resources and Emergency Contacts, both filled from resources.json.
  const resourcesCard = card("Quick Resources");
  const contactsCard = card("Emergency Contacts");

  // Two panels the reference did not have: instruments and source status.
  const gaugesCard = card("Tide Gauges and DART Buoys", { full: true, badge: "Observed" });
  const sourcesCard = card("Data Sources", { full: true, badge: "Status" });

  const elFooter = h("footer", { class: "dashboard-footer" });
  const elGrid = h("div", { class: "dashboard-grid" },
    mapCard.el, alertsCard.el, compareCard.el, trackCard.el, resourcesCard.el, contactsCard.el, gaugesCard.el, sourcesCard.el);
  append(dash, [elTop, elSelector, elGrid, elFooter]);
  root.appendChild(dash);
  element.appendChild(root);

  // ---- data ------------------------------------------------------------------

  function applyData() {
    const d = S.data;
    S.views = sortByEta(siteViews(d.sites));
    S.viewById = new Map(S.views.map((v) => [v.id, v]));
    S.searchIndex = buildSearchIndex(S.views);
    S.stations = stationViews(d.observations);
    S.isoIndex = isochroneIndex(d.isochrones);
    if (S.selectedId && !S.viewById.has(S.selectedId)) S.selectedId = null;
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

  async function loadEndpoints(names) {
    const results = await Promise.allSettled(names.map((name) =>
      fetchJson(win.fetch.bind(win), endpointUrl(opts.apiBase, name, opts.isStatic), abort.signal)));
    const out = {};
    results.forEach((r, i) => {
      const name = names[i];
      if (r.status === "fulfilled") { out[name] = r.value; delete S.loadErrors[name]; }
      else S.loadErrors[name] = r.reason && r.reason.message ? r.reason.message : "request failed";
    });
    return out;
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
    const got = await loadEndpoints(POLLED.concat(ONCE));
    if (S.destroyed) return;
    if (!got.state) {
      S.conn.error = S.loadErrors.state || "request failed";
      S.conn.lost = true;
      // Keep whatever static layers arrived (land) so the map frame is usable,
      // but show no event data: there is none.
      for (const name of ONCE) if (got[name]) S.data[name] = got[name];
      applyData();
      return;
    }
    S.conn.everLoaded = true;
    S.conn.lost = false;
    S.conn.error = null;
    Object.assign(S.data, got);
    setClock(got.state);
    S.solutionKey = solutionKey(got.state, got.sites);
    applyData();
  }

  async function poll() {
    if (S.destroyed || opts.isStatic || opts.data) return;
    if (!S.conn.everLoaded) { await firstLoad(); return; }
    const missing = ONCE.filter((name) => S.loadErrors[name]);
    const got = await loadEndpoints(POLLED.concat(missing));
    if (S.destroyed) return;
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

  function currentNowClamped() {
    const n = currentNowMinutes();
    if (n === null) return 0;
    return clampMinutes(n, sliderMax(), S.isoIndex.step);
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
    playBtn.textContent = on ? "Pause" : "Play";
    playBtn.setAttribute("aria-pressed", on ? "true" : "false");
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
      setKids(elWaveClock, at, h("span", { class: "tsu-wave-plus" }, " (+" + fmtDuration(S.t) + ")"),
        front.before ? " before the first modelled line" : null);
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
    if (S.selectedId) renderTracking();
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
    renderTracking();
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
      elLocal.hidden = !b.localSource;
      if (b.localSource) setKids(elLocal, h("strong", null, b.localSourceMessage));
      elReplay.hidden = !(b.replay && state);
      if (b.replay && state) {
        elReplay.classList.toggle("tsu-replay-static", !!b.staticNote);
        setKids(elReplay, h("strong", null, b.replayText), h("span", { class: "tsu-replay-detail" }, " " + b.replayDetail),
          b.staticNote ? h("span", { class: "tsu-static-note" }, " " + b.staticNote + " For current alerts go to ",
            link("https://www.tsunami.gov", "tsunami.gov"), ".") : null);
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
      } else {
        elConn.hidden = true;
        setKids(elConn);
      }
    });
  }

  // The main alert, one compact row: official level for the selected region
  // (badge: text plus colour), the bulletin headline, centre and message
  // number, issue time and data-as-of. Secondary context goes to the ticker.
  function renderAlertBanner() {
    const state = S.data.state || null;
    const v = alertBannerView(state, S.region);
    const tags = [];
    if (S.conn.lost && S.conn.everLoaded) tags.push(["stale", "STALE - CONNECTION LOST", "Showing the last data received."]);
    if (!state) tags.push(S.loading ? ["unknown", "LOADING DATA...", ""] : ["unavailable", "NO DATA RECEIVED", ""]);
    if (state && v.bulletinStatusKey !== "ok") tags.push([v.bulletinStatusKey, "BULLETIN SOURCE " + statusWord(state.official ? state.official.status : null), v.bulletinStatusText]);
    for (const f of v.flags || []) tags.push(["flag", f, ""]);
    const ticker = tickerItems(state, S.region);
    const sig = JSON.stringify([v.statusClass, v.levelShort, v.levelLong, v.headline, v.regionLabel, v.center, v.message, v.issued, v.issuedText, v.dataAsOf, tags, ticker]);
    // Rebuild only when something changed, so a poll does not make a screen
    // reader repeat the same status every minute.
    if (sig === S.alertSig) return;
    S.alertSig = sig;
    elAlert.className = "alert-banner " + v.statusClass;
    const headline = v.headline ? v.headline : v.levelLong;
    const sep = () => h("span", { class: "tsu-sep", "aria-hidden": "true" }, " | ");
    setKids(elAlertDyn,
      badge(v.levelKey, v.levelShort, "tsu-badge-big"),
      h("div", { class: "tsu-hmain" },
        h("div", { class: "alert-title" },
          S.region === "all" ? null : h("span", { class: "tsu-alert-region" }, v.regionLabel + ": " + v.levelLong + "."),
          h("span", { class: "tsu-alert-headline" }, (S.region === "all" ? "" : "Bulletin headline: ") + headline),
          tags.map(([key, word, title]) => { const t = statusTag(key, word); if (title) t.title = title; return t; })),
        h("div", { class: "alert-detail" },
          h("span", null, v.center + ", " + v.message), sep(),
          h("span", null, "Issued " + v.issued, v.issuedText ? h("span", { class: "tsu-wide-only" }, " (" + v.issuedText + ")") : null), sep(),
          h("span", null, "Data as of " + v.dataAsOf))),
      h("p", { class: "tsu-status-note" }, "Official status wins. Verify at ", link("https://www.tsunami.gov", "tsunami.gov")));

    elTicker.hidden = ticker.length === 0;
    const run = () => h("span", { class: "tsu-ticker-run" }, ticker.map((t) => [h("span", { class: "tsu-ticker-item" }, t), h("span", { class: "tsu-ticker-dot" }, " // ")]));
    // Two copies, so the line loops without a gap.
    setKids(elTickerTrack, ticker.length ? [run(), run()] : null);
    elTickerText.textContent = ticker.join(" ");
    const chars = ticker.join("  ").length;
    elTickerTrack.style.setProperty("--tsu-ticker-s", Math.max(20, Math.round(chars * 0.11)) + "s");
  }

  // Region buttons: the name only. The official level for the region is in
  // the button's title and accessible name, and in the main alert when the
  // region is chosen.
  function renderSelector() {
    keepFocus(elRegionButtons, () => {
      const v = alertBannerView(S.data.state || null, S.region);
      setKids(elRegionButtons, v.chips.map((c) => h("button", {
        type: "button", class: "state-btn" + (c.selected ? " active" : ""), "aria-pressed": c.selected ? "true" : "false",
        "data-fk": "region-" + c.region, "data-region": c.region,
        title: c.label + ": official level " + c.long,
        "aria-label": c.label + ", official level: " + c.long,
        onclick: () => setRegion(c.selected ? "all" : c.region, true)
      }, h("span", { class: "tsu-wide-only" }, c.label), h("span", { class: "tsu-narrow-only", "aria-hidden": "true" }, c.region))));
    });
    renderFindMsg();
  }

  // What the list and the map are narrowed to, and the "My location" message.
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
      elFindMsg.hidden = parts.length === 0;
      setKids(elFindMsg, parts);
    });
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

  // Event strip, card badge and card footer of the map card.
  function renderMapMeta() {
    const state = S.data.state || null;
    const ev = eventView(state);
    const labels = state && state.labels ? state.labels : {};
    if (ev) {
      setKids(elEventStrip,
        h("span", { class: "event-mag" }, ev.magnitudeText),
        h("span", { class: "event-place" }, ev.place),
        h("span", null, "Origin " + ev.originText),
        h("span", { class: "tsu-wide-only" }, ev.depthText === "not reported" ? "Depth not reported" : ev.depthText + " deep"),
        h("span", { class: "tsu-wide-only" }, "USGS " + ev.eventId + " (" + ev.reviewText + ")"));
    } else {
      setKids(elEventStrip,
        h("span", { class: "event-mag" }, "M --"),
        h("span", { class: "event-place" }, S.loading ? "Loading earthquake..." : "Earthquake record: not reported"));
    }

    setKids(elMapNote, "Arrival times: " + fmtText(labels.eta_definition, "definition not reported"));

    let badgeText = "NO DATA";
    if (S.loading && !state) badgeText = "LOADING";
    else if (state && S.conn.lost) badgeText = "STALE";
    else if (state && (opts.isStatic || state.mode === "replay")) badgeText = "REPLAY";
    else if (state) badgeText = "LIVE";
    mapCard.badge.textContent = badgeText;
    mapCard.badge.hidden = false;
    mapCard.badge.className = "card-badge" + (badgeText === "LIVE" ? "" : " tsu-badge-attn");

    const summary = sourceSummary(state);
    mapCard.footer.hidden = false;
    setKids(mapCard.footer,
      h("span", { class: "tsu-source-line" }, "Sources: ",
        summary.length ? summary.map((s, i) => [i ? " | " : null, h("span", { class: "tsu-src tsu-src-" + s.statusKey }, s.text)])
          : "no source status received"),
      h("span", null, "Data as of " + fmtUtc(state ? state.data_as_of : null)));
  }

  // ---- render: list ----------------------------------------------------------

  function visibleViews() {
    return filterSites(S.views, { region: S.region, text: S.filterText, area: S.area });
  }

  function renderListInfo() {
    const shown = S.rows.size;
    const inRegion = filterSites(S.views, { region: S.region, text: "", area: S.area }).length;
    const where = S.area ? S.area.label : regionLabel(S.region);
    setKids(elListInfo,
      h("p", { class: "tsu-list-count" }, shown + " of " + inRegion + " in " + where + ", earliest first. " + clockNote(S.clock)),
      h("p", { class: "tsu-list-label" }, "Times, ranges and dashed MODEL badges: ", unofficial()));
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
      // Two lines: name with both badges, then UTC and local arrival with the
      // countdown. Everything else opens when the row is selected.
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
        v.inconsistency ? h("div", { class: "tsu-row-warn" }, v.inconsistency) : null,
        selected ? siteDetails(v) : null);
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
    setKids(elList, nodes);
    // One row is in the tab order: the selected one, or the first.
    const tabRow = (S.selectedId && S.rows.get(S.selectedId)) || S.rows.values().next().value;
    if (tabRow) tabRow.el.tabIndex = 0;
    if (focusedId && S.rows.has(focusedId)) {
      for (const r of S.rows.values()) r.el.tabIndex = -1;
      const r = S.rows.get(focusedId);
      r.el.tabIndex = 0;
      r.el.focus({ preventScroll: true });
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
    } else if (ev.key === "Escape" && S.selectedId) {
      ev.preventDefault();
      selectSite(null, "list");
      return;
    }
    if (next === null) return;
    ev.preventDefault();
    for (const r of S.rows.values()) r.el.tabIndex = -1;
    const row = S.rows.get(ids[next]);
    row.el.tabIndex = 0;
    row.el.focus();
  }

  // One selection shared by the location select, the list, the map and the
  // Local Tsunami Hazard Tracking panel.
  function selectSite(id, from) {
    const same = id !== null && id === S.selectedId;
    S.selectedId = same && from === "list" ? null : (id || null);
    if (S.selectedId && !S.viewById.has(S.selectedId)) S.selectedId = null;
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
    renderTracking();
    renderResources();
    updateMapSelection(from === "list" || from === "select");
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
      updateMapSelection(false);
    }
    renderAlertBanner();
    renderSelector();
    renderCompare();
    renderList();
    renderTracking();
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

  function setView(view) {
    S.view = view === "alerts" ? "alerts" : "wave";
    S.layers.wavefront = S.view === "wave";
    for (const b of viewButtons) {
      const on = b.getAttribute("data-view") === S.view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }
    elWavePanel.classList.toggle("hidden", S.view !== "wave");
    updateMapVisibility();
    renderLegend();
  }

  // ---- render: Active Warnings and Hazards -------------------------------------

  function renderAlerts() {
    const state = S.data.state || null;
    const a = alertItemsView(state, S.alertFilter);
    alertsCard.badge.textContent = S.loading && !state ? "Loading..." : a.countText + (a.count === 1 ? " alert area" : a.count === null ? "" : " alert areas");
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

  // ---- render: Local Tsunami Hazard Tracking -----------------------------------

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
          if (s) showStation(s, true);
        } }, "Show gauge on map")) : null,
      t.key === "hazard" && t.hazardLayerLoaded ? h("div", { class: "track-sub" },
        h("button", { type: "button", class: "wave-btn", "data-fk": "track-hazard", "aria-pressed": S.layers.hazard ? "true" : "false", onclick: () => {
          S.layers.hazard = !S.layers.hazard; updateMapVisibility(); renderLegend(); renderTracking();
        } }, S.layers.hazard ? "Hide hazard zones on map" : "Show hazard zones on map")) : null);
  }

  function renderTracking() {
    keepFocus(elTrackContent, () => {
      const site = S.selectedId ? S.viewById.get(S.selectedId) : null;
      const t = trackingView(site || null, {
        state: S.data.state || null, stations: S.stations, hazard: S.data.hazard_zones || null, nowMs: S.clock.now()
      });
      elTrackName.textContent = t.locationName;
      trackCard.footer.hidden = false;
      setKids(trackCard.footer,
        h("span", null, "Sources: official status from the bulletin; arrival time and wave height from this module's model; gauges from NOAA CO-OPS and NDBC."),
        h("span", null, "Data as of " + fmtUtc(S.data.state ? S.data.state.data_as_of : null)));
      if (!t.selected) {
        setKids(elTrackContent, h("p", { class: "track-note" }, t.prompt));
        return;
      }
      setKids(elTrackContent,
        t.inconsistency ? h("p", { class: "tsu-row-warn" }, t.inconsistency) : null,
        h("div", { class: "track-grid" },
          trackItem(t.official),
          t.modelBeside ? trackItem(t.modelBeside) : null,
          t.tiles.map(trackItem)),
        h("p", { class: "track-note" }, h("strong", null, "If an alert is issued for your area: "), t.whatToDo),
        link(t.link.url, t.link.label, "forecast-link-btn btn-yellow"));
    });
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
      const errs = Object.keys(S.loadErrors).map((name) => h("li", null, name + ": " + S.loadErrors[name]));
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
    setKids(elLegendItems, wave, levels,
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
        box.addEventListener("change", () => { S.layers[key] = box.checked; updateMapVisibility(); renderLegend(); renderTracking(); });
        return h("div", { class: "tsu-toggle" }, box, h("label", { for: id }, text));
      };
      setKids(elLayers,
        h("span", { class: "tsu-kicker" }, "Layers"),
        toggle("areas", "Tribal lands"),
        toggle("gauges", "Gauges and buoys"),
        toggle("hazard", "Official hazard zones (" + HAZARD_ZONE_CAVEAT + ")" + (hazardCount === 0 ? " - not loaded" : ""), hazardCount === 0));
    });
    renderMapCaption();
  }

  function renderMapCaption() {
    const parts = [h("span", null, "Wavefront, arrival times, model bands: ", unofficial())];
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
      parts.push(h("span", { class: "tsu-hazard-cap" },
        "Official hazard zones shown (" + names.slice(0, 4).join("; ") + (names.length > 4 ? "; and more" : "") + "): " + HAZARD_ZONE_CAVEAT + "."));
    }
    setKids(elMapCaption, parts);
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
        minZoom: 1,
        maxZoom: 13,
        renderWorldCopies: true,
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        fadeDuration: 0,
        // The page scrolls, so a plain wheel or one-finger drag must not be
        // swallowed by the map: zoom is ctrl + wheel, the + and - buttons,
        // double click or the keyboard; touch pan is two fingers.
        cooperativeGestures: true
      });
    } catch (err) {
      mapMessage("The map could not start in this browser (WebGL is needed). The alert banner, the list and the panels still work.");
      return;
    }
    S.map = map;
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new lib.NavigationControl({ showCompass: false }), "top-right");
    map.addControl(new lib.ScaleControl({ maxWidth: 110, unit: "metric" }), "top-right");
    const canvas = map.getCanvas();
    canvas.setAttribute("aria-label", "Map of the North Pacific: epicentre, modelled wavefront, Tribal locations and gauges. " +
      "Arrow keys pan, plus and minus zoom. The same locations are in the list beside the map.");
    // A missing optional layer must not stop the page, but it is logged.
    map.on("error", (e) => { win.console.warn("tsunami map:", e && e.error ? e.error.message : e); });
    map.on("load", () => {
      if (S.destroyed) return;
      addLayers();
      S.mapReady = true;
      elMapLoading.classList.add("hidden");
      updateMapData();
      if (!S.fitted) fitRegion(false);
    });
    map.on("click", onMapClick);
    map.on("mousemove", (e) => {
      const hit = hitTest(e.point);
      map.getCanvas().style.cursor = hit ? "pointer" : "";
    });
  }

  function mapMessage(text) {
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
    map.addLayer({ id: "iso-passed", type: "line", source: "iso", filter: none, paint: { "line-color": C.front, "line-width": 0.9, "line-opacity": 0.4 } });
    map.addLayer({ id: "iso-now", type: "line", source: "iso", filter: none, paint: { "line-color": C.ink, "line-width": 1.8, "line-dasharray": [2, 2] } });
    map.addLayer({ id: "iso-front-case", type: "line", source: "iso", filter: none, layout: { "line-join": "round" }, paint: { "line-color": C.base, "line-width": 6, "line-opacity": 0.7 } });
    map.addLayer({ id: "iso-front", type: "line", source: "iso", filter: none, layout: { "line-join": "round" }, paint: { "line-color": C.front, "line-width": 3 } });

    const patch = ["==", ["get", "kind"], "rupture_patch"];
    const epi = ["==", ["get", "kind"], "epicenter"];
    map.addLayer({ id: "rupture-fill", type: "fill", source: "quake", filter: patch, paint: { "fill-color": C.source, "fill-opacity": 0.22 } });
    map.addLayer({ id: "rupture-line", type: "line", source: "quake", filter: patch, paint: { "line-color": C.source, "line-width": 1.6 } });
    map.addLayer({ id: "epi-ring", type: "circle", source: "quake", filter: epi, paint: { "circle-radius": 11, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": C.source, "circle-stroke-width": 2 } });
    map.addLayer({ id: "epi-dot", type: "circle", source: "quake", filter: epi, paint: { "circle-radius": 4.5, "circle-color": C.source, "circle-stroke-color": C.white, "circle-stroke-width": 1.5 } });

    map.addLayer({
      id: "gauges", type: "circle", source: "gauges",
      paint: {
        "circle-radius": 5, "circle-color": C.base, "circle-stroke-width": 2.5,
        "circle-stroke-color": ["match", ["get", "status"], "ok", C.gauge, C.inkFaint]
      }
    });

    const radius = levelMatch({ warning: 8, advisory: 7, watch: 6.5, information: 6, under_evaluation: 6 }, 5);
    const zoomed = (extra) => ["interpolate", ["linear"], ["zoom"],
      2, ["+", ["*", 0.62, radius], extra], 6, ["+", radius, extra], 10, ["+", ["*", 1.35, radius], extra]];
    map.addLayer({
      id: "sites-ring", type: "circle", source: "sites", filter: ["!=", ["get", "ring"], ""],
      paint: {
        "circle-radius": zoomed(4.5), "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 2.5,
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
    map.addLayer({
      id: "site-selected", type: "circle", source: "sites", filter: ["==", ["get", "site_id"], ""],
      paint: { "circle-radius": zoomed(7), "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 3, "circle-stroke-color": C.front }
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
    set("land", d.land);
    // The land layer is clipped to the basin. Keep the view inside that box
    // so its straight cut edges are never on screen.
    if (d.land && S.landBoxFor !== d.land) {
      S.landBoxFor = d.land;
      const clip = landClipBox(d.land);
      try { map.setMaxBounds(clip); } catch (err) { win.console.warn("tsunami map: could not set the view limits", err); }
    }
    set("hazard", d.hazard_zones);
    set("areas", d.site_areas);
    set("iso", d.isochrones);
    set("quake", d.source);
    set("sites", sitesGeoJson(S.views));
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
    const showNow = nm !== fm ? nm : -1;
    if (S.lastNowFront !== showNow) {
      S.lastNowFront = showNow;
      map.setFilter("iso-now", ["==", ["get", "minutes"], showNow]);
    }
  }

  function updateMapSelection(fly) {
    if (!S.mapReady) return;
    const map = S.map;
    map.setFilter("site-selected", ["==", ["get", "site_id"], S.selectedId || ""]);
    const v = S.selectedId ? S.viewById.get(S.selectedId) : null;
    if (!v || v.lon === null) {
      if (S.popup && S.popupKind === "site") closePopup();
      return;
    }
    // When the map is about to move to the site, the site lands low in the
    // view and the popup opens above it, where there is room.
    openPopup([v.lon, v.lat], sitePopup(v), "site", fly ? "bottom" : null);
    if (fly) moveTo([v.lon, v.lat], Math.max(map.getZoom(), 6.5));
  }

  function moveTo(center, zoom) {
    const map = S.map;
    const offset = [0, Math.round(elMap.clientHeight * 0.3)];
    if (reducedMotion) map.easeTo({ center, zoom, offset, duration: 0 });
    else map.flyTo({ center, zoom, offset, duration: 900, essential: false });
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

  // Room for the overlays that sit on the map: time panel (top), legend
  // (bottom, wide layout only), view buttons (right).
  function fitPadding() {
    const mapH = elMap.clientHeight;
    const overlay = elLegend.offsetParent === elMapContainer ? elLegend.offsetHeight + 16 : 16;
    return {
      top: Math.min(96, Math.round(mapH * 0.2)),
      bottom: Math.min(overlay + 12, Math.round(mapH * 0.3)),
      left: 28,
      right: 72
    };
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
    const pad = 6;
    const box = [[point.x - pad, point.y - pad], [point.x + pad, point.y + pad]];
    const order = ["sites", "gauges", "epi-dot", "epi-ring", "rupture-fill", "hazard-fill"];
    const layers = order.filter((id) => map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== "none");
    if (!layers.length) return null;
    const feats = map.queryRenderedFeatures(box, { layers });
    if (!feats.length) return null;
    for (const id of order) {
      const f = feats.find((x) => x.layer.id === id);
      if (f) return f;
    }
    return null;
  }

  function onMapClick(e) {
    const f = hitTest(e.point);
    if (!f) return;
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

  function sitePopup(v) {
    const nowMs = S.clock.now();
    const cd = siteCountdown(v, nowMs);
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, v.nameFull + (v.state ? " (" + v.state + ")" : "")),
      h("p", null, h("span", { class: "tsu-k" }, "Official "), badge(v.officialKey, v.officialShort, "tsu-badge-small")),
      v.showBoth || v.displayIsModel ? h("p", { class: "tsu-pop-model" },
        h("span", { class: "tsu-k" }, "Model "), badge(v.modelKey, "MODEL: " + v.modelBandText.toUpperCase(), "tsu-badge-small tsu-badge-model"),
        h("br"), unofficial()) : null,
      v.inconsistency ? h("p", { class: "tsu-row-warn" }, v.inconsistency) : null,
      h("dl", { class: "tsu-pop-facts" },
        fact("Modelled arrival", v.etaText),
        fact("Local time", v.etaLocalText),
        fact("Countdown", cd.text),
        fact("Model band", v.modelBand === null ? "not estimated" : v.modelBandText + (v.modelLower ? " (lower than official: the official level stands)" : "")),
        fact("Model amplitude", v.hasAmplitude ? v.amplitudeText : "not estimated")),
      h("p", { class: "tsu-pop-label" }, "Arrival time and amplitude: ", unofficial(), " More in Local Tsunami Hazard Tracking below."));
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

  setView("wave");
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
  stylesReady.then(() => { if (!S.destroyed) return startMap(); });
  loadResources();

  S.timers.push(win.setInterval(tick, 5000));
  if (!opts.isStatic && !opts.data) {
    S.timers.push(win.setInterval(() => { poll().catch(() => {}); }, opts.pollSeconds * 1000));
  }

  function destroy() {
    if (S.destroyed) return;
    S.destroyed = true;
    abort.abort();
    for (const t of S.timers) win.clearInterval(t);
    if (S.playTimer) win.clearInterval(S.playTimer);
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
