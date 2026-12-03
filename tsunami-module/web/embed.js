// ATNI-SHIELD tsunami module: map UI and embed wrapper (CONTRACT section 8).
//
//   import { mount } from "./embed.js";
//   const handle = mount(element, { apiBase, static, region, data, pollSeconds });
//   handle.destroy();
//
// One entry point. This file places the parts of the page, loads the payloads,
// keeps the clock and owns the map (MapLibre GL JS, vendored, offline layers).
// Everything else is drawn by the components in ui/: the official status and
// its Details (status.js), the arrival list (arrivals.js), the place card
// (place.js), the gauge section (gauges.js) and the sections below the first
// screen (sections.js). Pure view builders are in lib/.
//
// The layout follows the module's own width: a left rail beside the map on a
// wide container; the status on top and the map under it on a narrow one.
//
// Requests go only to `apiBase` and to the files beside this one (style
// sheets, fonts, the vendored MapLibre GL JS, resources.json). Requests also go
// to <apiBase>/buildings/buildings.pmtiles.gz (once the reader turns building
// outlines on) and <apiBase>/hazard/wa_hazard_zones.pmtiles.gz (once the hazard
// zones are on, Washington from zoom 13), read in parts with HTTP range
// requests by the vendored pmtiles reader (vendor/pmtiles/), on the page's own
// host only. With `data` given there is no data request at all. Nothing is
// sent anywhere: no analytics, no outside hosts. Levels are shown as the API
// sends them; see lib/sites.js and lib/status.js for the guards.

import { UNOFFICIAL_LABEL, levelLong, levelRank } from "./lib/levels.js";
import { fmtDuration, fmtUtc, fmtUtcClock, makeClock, parseTime } from "./lib/time.js";
import { fmtLatLon, fmtNumber, fmtText } from "./lib/format.js";
import { filterSites, normalizeRegion, regionLabel, siteViews, sortByEta } from "./lib/sites.js";
import { buildSearchIndex, searchEntries } from "./lib/search.js";
import {
  HAZARD_ZONE_CAVEAT, bannerView, depthKeyText, depthSwatch, dropsModelFiles, eventView, missingLayersText, modelErrorText, noModelView, officialRegionLevel, stationViews, usableState
} from "./lib/status.js";
import { geoMessage, haversineKm, nearestSite } from "./lib/tracking.js";
import { sheetReduce, swipeAction, tapRadiusKm, tapText, tsunamiNamedView } from "./lib/ui.js";
import { coastalKeyRows, coastalSiteIndex, coastalZoneFeatures, ringIndex } from "./lib/coastal.js";
import {
  bounds360, clampMinutes, collectionPoints, frontAt, insideBox, isochroneIndex, landClipBox, nowMarker, nowMinutes, nowStep, payloadBox
} from "./lib/wavefront.js";
import {
  MAP_MODE_WORDS, ONCE, POLLED, endpointUrl, fetchJson, globeOffer, normalizeOptions, relativeToBase, solutionKey, tileTemplateUrl
} from "./lib/data.js";
import {
  FADE, MAP_COLOURS, MARK_ZOOM, MODEL_GAP_OPACITY, MODEL_RING_OPACITY, PICK_LAYERS, PICK_REACH, SELECTED_LAYERS, alsoNearText, depthLayerSpecs, gaugeFeatures, grainRadius,
  keyRows, markCounts, markFeatures, markLayers, markProps, markReach, pickMark, readoutView, selectedFilter, swatchCircles, tapPlan, uncheckedRegions
} from "./lib/marks.js";
import {
  FALLBACK_DOMAIN, basinFrame, cameraWithPadding, clampCentre, clickPlan, domainOutline, edgeCue, epicentreFrame, frameCamera, frameState, freeArea,
  holdInsideWorld, layoutCues, narrowPopupPlace, nudge, placesFrame, project, readoutPlace, refitOnLines, viewLimitBox, visibleAt, wheelPolicy, wrapNear, zoomFloor
} from "./lib/mapview.js";
import { clockCheck, nameQualifiers, zoneOf } from "./lib/arrivals.js";
import { timeBarClock } from "./lib/timebar.js";
import { fadeView } from "./lib/winddown.js";
import { crossSize, plateGap, plateSide, plateWords } from "./lib/plate.js";
import { FRONT_COLOURS, FRONT_WIDTHS, frontColours, frontInputKey, frontStrength, frontWidthSet, frontWidths, frontWords } from "./lib/frontstrength.js";
import { nearestGaugeLine } from "./lib/gauges.js";
import {
  ARCHIVE_BROWSER, ARCHIVE_LOAD, BUILDINGS_LAYERS, BUILDINGS_MAP_MAX_ZOOM, BUILDINGS_SOURCE, BUILDINGS_TILT_PITCH, TILT_TOGGLE_TEXT,
  archiveProtocol, buildingFacts, buildingLayerSpecs, buildingLayerVisibility, buildingsLegend, buildingsMapCreditParts, buildingsMinZoom,
  buildingsReady, buildingsSourceSpec, buildingsTiltLegend, buildingsToggleText, canReadArchives, registerArchiveReader, tileErrorStep
} from "./lib/buildings.js";
import {
  HAZARD_LO_LAYERS, HAZARD_SPLIT, HAZARD_TILE_LAYERS, HAZARD_TILE_SOURCE, hazardFacts, hazardLoLayerSpecs, hazardTileLayerSpecs,
  hazardTileSourceSpec, hazardTiles, hazardTilesReady
} from "./lib/hazardtiles.js";
import { createStatus } from "./ui/status.js";
import { createSections } from "./ui/sections.js";
import { createArrivals } from "./ui/arrivals.js";
import { createPlace } from "./ui/place.js";
import { createGauges, gaugePopup } from "./ui/gauges.js";

const HERE = new URL(".", import.meta.url);
const STYLE_ATTR = "data-tsu-style";
const EMPTY_FC = { type: "FeatureCollection", features: [] };
// How often an auto-published static copy looks in its own folder for a newer build.
const STATIC_REFRESH_SECONDS = 120;
// How soon it looks again when a newer build was only partly readable.
const REFRESH_RETRY_SECONDS = 20;
// How long one request may take before it is given up.
const REQUEST_TIMEOUT_SECONDS = 30;
// The payloads that belong to one modelled solution of one earthquake.
const SOLUTION = ["isochrones", "source", "site_areas", "hazard_zones"];
// "My location" selects the nearest listed place only within this distance.
const LOCATE_SELECT_KM = 150;
// The base map's closest zoom. Building outlines, while shown, allow
// BUILDINGS_MAP_MAX_ZOOM (lib/buildings.js).
const MAP_MAX_ZOOM = 13;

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

// The vendored tile archive reader (pmtiles), loaded the first time a layer
// read from an archive is turned on. Nothing is fetched by loading it.
let archiveReaderPromise = null;
function loadArchiveReader() {
  if (!archiveReaderPromise) {
    archiveReaderPromise = import(new URL("vendor/pmtiles/pmtiles.mjs", HERE).href);
    archiveReaderPromise.catch(() => { archiveReaderPromise = null; });
  }
  return archiveReaderPromise;
}

// The globe's rules (lib/globeview.js), loaded only when the globe is on offer
// (lib/data.js globeOffer), from mount, beside the map library.
//
// What this page calls on that module and on its controller. The module is imported
// on its own, so a browser can hold an older (or newer) copy from its cache beside
// this embed.js; one that lacks any of these names is treated as a module that could
// not be loaded (the flat map and its note), checked once here, instead of a TypeError
// in a map listener later. tests/web/globe-page.test.mjs holds these lists to every
// G. and GC. name in this file.
const GLOBE_NEEDS = ["FLAT_FROM_ZOOM", "constrainView", "frameMaths", "globeBasinFrame", "globeController", "globeEdgeCue", "globeFloor",
  "globeFrame", "globePlacesFrame", "lowestGlobeFloor", "mercatorProjector", "placeCueClearOfCell", "tapRadiusOnGlobe"];
const GLOBE_CONTROLLER_NEEDS = ["applyMode", "curvedNow", "nearSide", "projNow", "syncCurvedKey", "syncSide", "toggle", "trouble"];
function missingNames(obj, names) {
  return names.filter((k) => !obj || (k === "FLAT_FROM_ZOOM" ? typeof obj[k] !== "number" : typeof obj[k] !== "function"));
}
// The lowest zoom at which the scale bar shows while the map is curved (G3b round 2,
// critic: from 6 one bar is true within about 1 percent across the visible face).
const SCALE_CURVED_FROM_ZOOM = 6;

// How long a page that starts on the globe waits for lib/globeview.js before the map
// starts flat (with the note); a module that arrives later brings the switch. A stalled
// request never holds the map back longer than this, and ?map=flat never waits.
const GLOBE_WAIT_MS = 4000;

// { mod } when `promise` resolves within `ms`, { failed } when it rejects, { pending }
// when the time runs out first (the promise itself is left to finish).
function settleWithin(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ pending: true }), ms);
    promise.then((mod) => { clearTimeout(t); resolve({ mod }); }, (err) => { clearTimeout(t); resolve({ failed: err || new Error("failed") }); });
  });
}

// A copy that does not match is most likely a cached one: it is asked for once more past
// the cache (a query the cache has not seen), and only a second mismatch fails.
let globeModulePromise = null;
function loadGlobeModule() {
  if (!globeModulePromise) {
    const url = new URL("lib/globeview.js", HERE).href;
    const check = (mod) => {
      const gone = missingNames(mod, GLOBE_NEEDS);
      if (gone.length) throw new Error("lib/globeview.js does not match this page (no " + gone.join(", ") + ")");
      return mod;
    };
    globeModulePromise = import(url).then((mod) => (missingNames(mod, GLOBE_NEEDS).length ? import(url + "?fresh=" + Date.now()).then(check) : mod));
    globeModulePromise.catch(() => { globeModulePromise = null; });
  }
  return globeModulePromise;
}

// Add the style sheets once per document, in cascade order: the base sheet,
// then each component's. A page that has inlined them marks its own <style>
// elements with the same attribute and nothing is added for that sheet. The
// photograph behind the lower sections is large and never on the first
// screen, so nothing waits for it.
function ensureStyles(doc) {
  styleUsers += 1;
  const waits = [];
  const wanted = [
    ["maplibre", new URL("vendor/maplibre-gl/maplibre-gl.css", HERE).href, true],
    ["tsunami", new URL("tsunami.css", HERE).href, true],
    ["sections", new URL("ui/sections.css", HERE).href, true],
    ["arrivals", new URL("ui/arrivals.css", HERE).href, true],
    ["place", new URL("ui/place.css", HERE).href, true],
    ["gauges", new URL("ui/gauges.css", HERE).href, true],
    ["dashboard-photo", new URL("dashboard-photo.css", HERE).href, false]
  ];
  for (const [key, href, wait] of wanted) {
    if (doc.querySelector("[" + STYLE_ATTR + "=\"" + key + "\"]")) continue;
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute(STYLE_ATTR, key);
    link.setAttribute("data-tsu-added", "1");
    if (wait) {
      waits.push(new Promise((resolve) => {
        link.addEventListener("load", resolve, { once: true });
        link.addEventListener("error", resolve, { once: true });
      }));
    }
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
  // The globe (lib/data.js globeOffer): offered by the `map` option or the default.
  const offer = globeOffer(opts.map);
  // lib/globeview.js once loaded (startMap), only when the globe is offered, and its
  // controller on this page (makeGlobeController). The import starts here, so it runs
  // beside the map library's instead of after it; startMap waits for it. A failure is
  // kept for startMap (the flat map and its note), never thrown here.
  let G = null;
  let GC = null;
  const globeLoad = offer.offered ? loadGlobeModule() : null;
  if (globeLoad) globeLoad.catch(() => {});

  const S = {
    region: normalizeRegion(opts.region),
    selectedId: null,
    area: null,
    searchIndex: [],
    me: null,
    resources: null,
    resourcesState: "loading",
    geoText: null,
    geoOk: true,
    tapText: null,
    sheet: "hint",
    legendOpen: false,
    data: {},
    loadErrors: {},
    views: [],
    viewById: new Map(),
    coastalIndex: new Map(),
    // NWS zone outlines of the coastal alerts in force, and the coastal index
    // the map's rings use (places in a drawn zone carry no ring).
    czones: { fc: EMPTY_FC, drawn: new Set(), counts: { warning: 0, other: 0 } },
    ringIndex: new Map(),
    stations: [],
    isoIndex: isochroneIndex(null),
    clock: { kind: "none", referenceMs: null, now: () => null },
    t: 0,
    followNow: true,
    playing: false,
    conn: { everLoaded: false, lost: false, error: null },
    solutionKey: null,
    layers: { wavefront: true, areas: true, gauges: true, hazard: false, buildings: false },
    // Building outlines (lib/buildings.js): buildingsFailed is false, ARCHIVE_LOAD (the
    // archive could not be loaded; the switch says so and turning it on tries again) or
    // ARCHIVE_BROWSER (this browser cannot draw it; the switch says so and stays off);
    // a source is being added; bldTileErrors: the times of recent tile errors;
    // tilted: the 3D view (the outlines' extruded layer, "Show heights from the source in 3D");
    // tiltCan: whether its switch was last drawn enabled (setTilt, syncTilt).
    buildingsFailed: false, buildingsAdding: false, bldTileErrors: [], tilted: false, tiltCan: false, bldCreditSig: null,
    // Washington's hazard zones from their archive (lib/hazardtiles.js): it could not be
    // read here (false, ARCHIVE_LOAD or ARCHIVE_BROWSER; the GeoJSON then draws Washington
    // at every zoom, and an ARCHIVE_LOAD failure is tried again when the zones are turned
    // off and on); a source is being added; the times of recent tile errors.
    hazardTilesFailed: false, hazardTilesAdding: false, hazardTileErrors: [],
    map: null,
    lib: null,
    mapReady: false,
    popup: null,
    epiMarker: null,
    // The shaded depth's raster layer ids (updateBathymetry) and what they were built from.
    depthIds: [], depthKey: null,
    // The view limit's box (lib/mapview.js viewLimitBox) as last applied.
    limitBox: null, limitKey: null,
    // The flat map's hold at the top and bottom of the world (lib/mapview.js
    // holdInsideWorld) in the view limit. The one switch: false while the projection
    // is curved (the globe has no such edge).
    holdWorldEdge: true,
    // The globe: offered (the switch exists), the mode the reader wants ("globe": the
    // step projection, curved below zoom 9, lib/globeview.js FLAT_FROM_ZOOM), the spec last set on the map, a flat
    // rebuild under way, the note shown after a fallback, the floor by latitude while
    // curved (applyViewLimit), the curved state the Key was last drawn for, a memo of
    // the globe's places frame, and the listeners that belong to one map.
    globeOffered: offer.offered, mapMode: offer.mode, projSpec: null, rebuilding: false, mapNote: null,
    globeFloorAt: null, curvedKey: null, globeFitMemo: null, mapAbort: null, epiFar: false,
    // Which map an async layer add belongs to (a flat rebuild counts up).
    mapGen: 0,
    timers: [],
    loading: true,
    fitted: false,
    destroyed: false,
    // the arrival panel, the list and the place card
    listOpen: false, listScrolledToNow: false, listTouched: false, rawById: new Map(), sheetOrigin: null, legendSig: null, noMap: false,
    moved: false, partialBuild: null, otherEvent: false,
    // the map: pointer, hover, read-out and camera (see the map section)
    pointer: null, wheelArmed: false, hover: null, hoverKey: null, hoverFrom: null, hoverState: null, readoutMuted: null,
    readoutText: "", cross: false, free: null, applied: null, appliedOn: null, domain: FALLBACK_DOMAIN, domainFor: null, constrained: false,
    // domainFrom: "lines" when S.domain is the model lines' own bounds, else "fallback";
    // resetBasin: the Reset cell is in its Basin state (syncResetState writes it)
    domainFrom: "fallback", resetBasin: false,
    propsById: new Map(), qualifiers: new Map(), stationById: new Map(), setFor: {}, clockMode: "local",
    clickTimer: null, revealTimer: null, sayTimer: null, lastSaid: "", tapFrame: null, epiKey: null, epiLabelMarker: null,
    padPending: false, roOn: false, roFull: null, roCompact: null, epiCueKey: "",
    // epiCueOn: an edge cue names the earthquake (updateEpiCue); epiSize: the cross's
    // size class (lib/plate.js crossSize). placeEpiPlate reads both.
    epiCueOn: false, epiSize: "nr",
    // The model marks drawn faint (lib/winddown.js), decided once per payload
    // from the records; fadePainted is what the map was last painted with
    // (addLayers paints full strength).
    fade: fadeView(null), fadePainted: false,
    // The red line's weight by the official level for the coast ahead
    // (lib/frontstrength.js), decided once per payload (state, places or lines),
    // never on the tick. frontFor: what it was built from; frontWords: its words;
    // frontKey: [lines, frontInputKey] the result was computed from;
    // frontPainted: [result, width set, faint] the map was last painted with.
    front: frontStrength(null, [], null), frontFor: [], frontKey: null, frontWords: frontWords(null, null), frontPainted: null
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

  function fact(term, value) {
    return h("div", { class: "tsu-fact" }, h("dt", null, term), h("dd", null, value));
  }

  function unofficial() {
    return h("span", { class: "tsu-unofficial" }, UNOFFICIAL_LABEL);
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
    return h("a", { href: url, rel: "noopener noreferrer", target: "_blank", class: cls || null }, text,
      h("span", { class: "tsu-sr-only" }, " (opens in a new tab)"));
  }

  function uid(name) {
    mount.count = (mount.count || 0) + 1;
    return "tsu-" + name + "-" + mount.count;
  }

  // ---- skeleton -------------------------------------------------------------------
  // One DOM, two layouts, chosen in CSS by the module's own width. Wide: a left
  // rail (official status, find field, arrival list) beside the map. Narrow:
  // the status on top, the map under it, the arrival list as a full panel over
  // the map when asked for. The sections below the first screen follow.
  // Everything outside the map is drawn by the components in ui/; this file
  // places them, feeds them and owns the map.

  const ICON = {
    chevron: "M6 9l6 6 6-6",
    close: "M6 6l12 12M18 6L6 18",
    back: "M15 18l-6-6 6-6",
    search: "M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4.3-4.3",
    list: "M12 7v5l3 2M21 12a9 9 0 11-18 0 9 9 0 0118 0z",
    me: "M12 2v3m0 14v3M2 12h3m14 0h3M12 8a4 4 0 100 8 4 4 0 000-8z",
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    key: "M4 6h2m4 0h10M4 12h2m4 0h10M4 18h2m4 0h10",
    reset: "M3 12a9 9 0 109-9M3 4v5h5",
    basin: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
    globe: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3.5 3.5 3.5 14.5 0 18M12 3c-3.5 3.5-3.5 14.5 0 18"
  };

  const root = h("div", { class: "tsu-root", lang: "en" });

  // Full width, above everything, never compacted: the local-earthquake
  // message, the connection notice, and an official tsunami alert that another
  // issuer lists.
  const elLocal = h("div", { class: "tsu-local", role: "alert", hidden: true });
  const elConn = h("div", { class: "tsu-conn", role: "alert", hidden: true });
  const elNamed = h("div", { class: "tsu-conn tsu-named", role: "alert", hidden: true });

  // The official status: the level band, the headline, the notes, how current
  // the copy is, the coastal sentence, and Details (ui/status.js).
  const status = createStatus({
    doc, win, h, svgIcon, reducedMotion,
    // Phones: the red-line sentence opens the time bar and goes to the slider.
    onOpenTime: () => {
      setLegendOpen(false);
      if (listIsPanel()) setListOpen(false);
      elWavePanel.classList.add("is-open");
      slider.focus({ preventScroll: true });
      measure();
    },
    onMeasure: () => measure(),
    // One door at a time: Details closes the key and the full arrival panel.
    onOpenChange: (open) => {
      if (open) { setLegendOpen(false); if (listIsPanel()) setListOpen(false); }
      coverStage();
    },
    onShowCoastalOnMap: () => showCoastalPlaces()
  });

  // The sections below the first screen (ui/sections.js).
  const sections = createSections({ doc, win, h, svgIcon, reducedMotion, onRetry: () => retry() });

  // The arrival list (ui/arrivals.js).
  const arrivals = createArrivals({
    doc, win, h, svgIcon, reducedMotion,
    onSelect: (id) => selectSite(id, "list"),
    // The place whose card is open needs no read-out beside its mark.
    onHover: (id) => hoverFromRow(id && id !== S.selectedId ? id : null),
    onRegion: (regionId) => setRegion(regionId, true),
    onAreaClear: () => setRegion(S.region, true),
    onChange: () => {
      const view = arrivals.getView();
      if (view.mode !== S.clockMode) { S.clockMode = view.mode; refreshReadout(); renderSheet(); renderTime(); }
    }
  });

  // The selected place: the content of the sheet over the map (ui/place.js).
  const place = createPlace({
    doc, win, h, svgIcon, reducedMotion,
    onClose: () => closeSheet(),
    onToggleMore: () => setSheet("toggle"),
    onSeeGauge: (stationId) => { setSheet("collapse"); gauges.select(stationId, { scroll: true, focus: true }); },
    onToggleHazard: () => { S.layers.hazard = !S.layers.hazard; updateHazardTiles(); updateMapVisibility(); renderLegend(); renderSheet(); },
    onCoastalDetails: () => status.openAt("coastal"),
    onListOpen: () => openArrivals()
  });

  // Tide gauges and DART buoys (ui/gauges.js). The only way the section moves
  // the map is its "Show <gauge> ... on the map" button.
  const gauges = createGauges({
    doc, win, h, svgIcon, reducedMotion,
    onShowOnMap: (stationId, minutes) => {
      const s = S.stations.find((x) => String(x.id) === String(stationId));
      if (!s) return;
      if (minutes !== null && minutes !== undefined) { setPlaying(false); S.followNow = false; setTime(minutes); }
      showStation(s, true);
      const target = S.mapReady && S.map ? S.map.getCanvas() : null;
      if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
    },
    onHover: (stationId) => setGaugeHover(stationId)
  });
  gauges.el.classList.add("tsu-pg-sec");
  arrivals.el.addEventListener("scroll", () => { if (S.listScrolledToNow !== true && S.views.length) S.listTouched = true; }, { capture: true, passive: true });

  // Find a place: an ARIA combobox over Tribal locations, states and
  // provinces, counties and regions.
  const comboListId = uid("combo-list");
  const comboInput = h("input", {
    type: "text", id: uid("combo"), class: "tsu-combo-input", role: "combobox", autocomplete: "off", spellcheck: "false",
    "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": comboListId, "aria-haspopup": "listbox",
    placeholder: "Find a place, county, state or region"
  });
  const comboList = h("ul", { class: "tsu-combo-list", role: "listbox", id: comboListId, "aria-label": "Matching locations and areas", hidden: true });
  const comboIcon = svgIcon(ICON.search);
  comboIcon.setAttribute("class", "tsu-combo-icon");
  const elFind = h("div", { class: "tsu-find" },
    h("label", { class: "tsu-sr-only", for: comboInput.id }, "Find a place: Tribal location, state or province, county or region"),
    h("div", { class: "tsu-combo" }, comboIcon, comboInput, comboList));

  // The arrival panel: the rest of the rail on a wide container, a full panel
  // over the map on a narrow one.
  const listTitleId = uid("list-title");
  const listPanelId = uid("list-panel");
  const listBack = h("button", { type: "button", class: "tsu-back", "data-fk": "list-back", onclick: () => setListOpen(false, true) },
    svgIcon(ICON.back), "Back to map");
  const elListPanel = h("section", { class: "tsu-listpanel", id: listPanelId, "aria-label": "Find a place" },
    h("div", { class: "tsu-listpanel-bar" }, listBack, h("h2", { class: "tsu-listpanel-title", id: listTitleId }, "Arrival times")),
    elFind,
    h("div", { class: "tsu-listslot" }, arrivals.el));
  const elRail = h("div", { class: "tsu-rail" },
    h("div", { class: "tsu-rail-title" }, h("h1", null, "Tsunami"), h("span", { class: "tsu-rail-sub" }, "North Pacific")),
    status.el, elListPanel);

  // Map controls: labelled cells; the zoom pair is icon only.
  const ctlBtn = (cls, word, label, pathD, extra) => h("button", Object.assign({
    type: "button", class: "tsu-ctl-btn " + cls, "aria-label": label || null, "data-fk": "ctl-" + cls
  }, extra || {}), svgIcon(pathD), word ? h("span", { class: "tsu-ctl-word" }, word) : null);
  const legendId = uid("legend");
  const listBtn = ctlBtn("tsu-ctl-list", "Arrival times", null, ICON.list, { "aria-expanded": "false", "aria-controls": listPanelId });
  listBtn.addEventListener("click", () => setListOpen(!S.listOpen));
  const meBtn = ctlBtn("tsu-me-btn", "Locate", null, ICON.me, { title: "Centre the map on my location. The position stays in this browser." });
  const keyBtn = ctlBtn("tsu-ctl-key", "Key", null, ICON.key, { "aria-expanded": "false", "aria-controls": legendId });
  keyBtn.addEventListener("click", () => setLegendOpen(!S.legendOpen, "into"));
  const centerBtn = ctlBtn("tsu-ctl-reset", "Reset", "Reset map view", ICON.reset);
  centerBtn.addEventListener("click", () => {
    closePopup();
    // Read the state first: a jump (reduced motion) ends its move at once, and the
    // moveend rewrites the cell.
    const basin = S.resetBasin;
    if (basin) basinView(true);
    else openingView(true);
    S.lastSaid = "";
    sayMap(basin ? "Showing the whole area of the model lines." : "Showing the places.");
  });
  const zoomInBtn = ctlBtn("tsu-ctl-zoom-in", null, "Zoom in", ICON.plus);
  const zoomOutBtn = ctlBtn("tsu-ctl-zoom-out", null, "Zoom out", ICON.minus);
  zoomInBtn.addEventListener("click", () => { if (S.mapReady) S.map.zoomIn({ duration: reducedMotion ? 0 : 250 }); });
  zoomOutBtn.addEventListener("click", () => { if (S.mapReady) S.map.zoomOut({ duration: reducedMotion ? 0 : 250 }); });
  // The globe switch, only while the globe is on offer: a real button with a pressed
  // state. Its name starts with its word (WCAG 2.5.3); it says when the globe shows.
  const globeBtn = offer.offered ? ctlBtn("tsu-ctl-globe", "Globe", "Globe view when zoomed out", ICON.globe,
    { "aria-pressed": offer.mode === "globe" ? "true" : "false" }) : null;
  if (globeBtn) globeBtn.addEventListener("click", () => toggleGlobe());
  // On a flat start the switch waits, hidden, for the globe's rules (startMap, globeArrived).
  if (globeBtn && offer.mode !== "globe") globeBtn.hidden = true;
  const elCtl = h("div", { class: "tsu-ctl", role: "group", "aria-label": "Map controls" },
    listBtn, meBtn, keyBtn, centerBtn, globeBtn, h("div", { class: "tsu-ctl-zoom" }, zoomInBtn, zoomOutBtn));

  const elMap = h("div", { class: "tribal-map" });
  const elMapMsg = h("div", { class: "tsu-map-msg", hidden: true });
  const elMapLoading = h("div", { class: "map-loading" }, h("div", { class: "loading-spinner" }), h("span", null, "Loading map..."));

  // Wave timeline.
  const elWaveClock = h("div", { class: "wave-clock" }, "--");
  const elWaveSub = h("p", { class: "wave-sub" }, "--");
  const playBtn = h("button", { type: "button", class: "wave-btn tsu-play", "aria-label": "Play the wave timeline", "data-fk": "wave-play" }, "Play");
  const nowBtn = h("button", { type: "button", class: "wave-btn tsu-now active", "aria-pressed": "true", title: "Follow the current time", "data-fk": "wave-now" }, "Now");
  const slider = h("input", {
    type: "range", id: uid("slider"), class: "tsu-slider", min: "0", max: "0", step: "5", value: "0",
    "aria-label": "Time after the earthquake, in minutes", "data-fk": "wave-slider"
  });
  const nowTick = h("div", { class: "tsu-now-tick", hidden: true, "aria-hidden": "true" });
  const elWavePanel = h("div", { class: "wave-time-panel", role: "group", "aria-label": "Wave timeline, modelled and unofficial" },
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

  // The map key and the layer switches.
  const legendTitleId = uid("legend-title");
  const legendClose = h("button", { type: "button", class: "tsu-win-close", "data-fk": "legend-close", onclick: () => setLegendOpen(false, true) },
    svgIcon(ICON.back), h("span", { class: "tsu-win-close-narrow" }, "Back to map"),
    svgIcon(ICON.close), h("span", { class: "tsu-win-close-wide" }, "Close", h("span", { class: "tsu-sr-only" }, " the map key")));
  legendClose.children[0].setAttribute("class", "tsu-win-close-back");
  legendClose.children[2].setAttribute("class", "tsu-win-close-x");
  const elLegendItems = h("div", { class: "tsu-legend-items" });
  const elMapCaption = h("div", { class: "tsu-map-caption" });
  const elLayers = h("div", { class: "tsu-layers", role: "group", "aria-label": "Map layers" });
  const elLegend = h("div", { class: "map-legend", id: legendId, role: "region", "aria-labelledby": legendTitleId, hidden: true },
    h("div", { class: "tsu-win-head" }, legendClose, h("h2", { class: "tsu-win-title", id: legendTitleId }, "Map key")),
    elLegendItems, elLayers, elMapCaption);

  // The selected place: a sheet over the map. Its content is the place card.
  const elFindMsg = h("div", { class: "tsu-find-msg", role: "status", "aria-live": "polite", hidden: true });
  const elSheetBody = h("div", { class: "tsu-sheet-body" }, place.el);
  const elSheetGrip = h("div", { class: "tsu-sheet-grip", "aria-hidden": "true" });
  const elSheet = h("section", { class: "tsu-sheet", "data-mode": "hint", "aria-label": "Selected place" }, elSheetGrip, elFindMsg, elSheetBody);
  const elHazardNote = h("p", { class: "tsu-hazard-cap", hidden: true });
  // The building outlines' credit: on screen whenever the outlines are (ODbL).
  const elBldCredit = h("p", { class: "tsu-bld-credit", hidden: true });
  const elMapFoot = h("div", { class: "tsu-mapfoot" }, elHazardNote, elBldCredit, elWavePanel, elSheet);

  // The stage. The cues, the read-out and the cross are added by the map code.
  const elMapContainer = h("div", { class: "tribal-map-container" },
    elMap, elCtl, elLegend, elMapFoot, status.panel, elMapLoading, elMapMsg);
  const elShell = h("div", { class: "tsu-shell" }, elRail, elMapContainer);

  // Below the first screen. Only this ground carries the owner's photograph.
  const elBelow = h("div", { class: "tsu-below" }, h("div", { class: "tsu-page" },
    h("div", { class: "tsu-pg-frame" }, h("div", { class: "tsu-pg" },
      sections.els.safety, sections.els.alerts, sections.els.compare, gauges.el,
      sections.els.contacts, sections.els.resources, sections.els.sources, sections.els.footer))));

  append(root, [status.pin, elLocal, elConn, elNamed, elShell, elBelow]);
  // The host page may leave a "loading, or go to tsunami.gov" line in the
  // mount point for the case where this script never arrives. It goes now.
  for (const boot of Array.from(element.querySelectorAll("[data-tsu-boot]"))) boot.remove();
  element.appendChild(root);
  // The slim status bar that stays in view once the map has scrolled away.
  status.trackPin(elMapContainer);

  // Heights the layout needs are measured, not guessed: the banners above the
  // shell and the stack at the bottom of the map.
  function measure() {
    root.style.setProperty("--tsu-pre-h", (elLocal.offsetHeight + elConn.offsetHeight + elNamed.offsetHeight) + "px");
    root.style.setProperty("--tsu-foot-h", elMapFoot.offsetHeight + "px");
    const pinBtn = status.pin.hidden ? null : status.pin.querySelector("button");
    root.style.setProperty("--tsu-pin-h", (pinBtn ? pinBtn.offsetHeight : 0) + "px");
  }
  // The pinned bar shows and hides by an attribute, which no resize observer sees.
  const pinObserver = typeof win.MutationObserver === "function" ? new win.MutationObserver(() => { if (!S.destroyed) measure(); }) : null;
  if (pinObserver) pinObserver.observe(status.pin, { attributes: true, attributeFilter: ["hidden", "class"], childList: true, subtree: true, characterData: true });
  const resizeObserver = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(() => {
    if (S.destroyed) return;
    measure();
    coverStage();
    onMapResize();
    keepCoastalFocus();
  }) : null;
  // The coastal fold (phones) and the product rows (wider) swap by the sheet
  // alone. When a resize or a rotation hides the one that has focus, focus
  // moves to its visible counterpart: the fold to the first product row, a
  // product row to the fold.
  function keepCoastalFocus() {
    const a = doc.activeElement;
    if (!a || !status.el.contains(a) || a.getClientRects().length) return;
    const fk = a.getAttribute("data-fk") || "";
    if (fk.indexOf("status-coastal-") !== 0 || fk === "status-coastal-problem") return;
    const to = fk === "status-coastal-fold"
      ? status.el.querySelector(".tsu-status-coastal:not(.tsu-coastal-fold):not(.tsu-coastal-tone-problem)")
      : status.el.querySelector("[data-fk='status-coastal-fold']");
    if (to && to.getClientRects().length) to.focus({ preventScroll: true });
  }
  if (resizeObserver) {
    for (const el of [elLocal, elConn, elNamed, elMapFoot, status.el, elShell, elCtl, elLegend, status.panel, elWavePanel, elSheet, elHazardNote, elBldCredit]) resizeObserver.observe(el);
  }
  measure();

  // ---- panels: Details, the key, the arrival panel, the sheet ---------------------
  // One door at a time. What a full panel covers leaves the tab order while it
  // is covered. The layout is read from the page, not from copied breakpoints.

  function listIsPanel() {
    return win.getComputedStyle(elListPanel).position === "absolute";
  }

  function coversStage(el) {
    if (el.hidden) return false;
    const a = el.getBoundingClientRect();
    const b = elMapContainer.getBoundingClientRect();
    return a.width >= b.width - 1 && a.height >= b.height - 1;
  }

  function coverStage() {
    const listCovers = listIsPanel() && S.listOpen;
    const covered = listCovers || coversStage(status.panel) || coversStage(elLegend);
    for (const el of [elMap, elCtl, elMapFoot, elCues, elReadout]) el.inert = covered;
    elLegend.inert = listCovers;
  }

  function setListOpen(open, focusBack) {
    S.listOpen = !!open;
    elListPanel.classList.toggle("is-open", S.listOpen);
    listBtn.setAttribute("aria-expanded", S.listOpen ? "true" : "false");
    if (S.listOpen) {
      status.setOpen(false);
      setLegendOpen(false);
      listBack.focus({ preventScroll: true });
      // The first time the list is seen it opens at "now", not at the first
      // place whose window began hours ago.
      win.requestAnimationFrame(() => { if (!S.destroyed && !S.listScrolledToNow && !S.listTouched) S.listScrolledToNow = arrivals.scrollToNow(); });
    } else {
      coverStage();
      if (focusBack) listBtn.focus({ preventScroll: true });
    }
    coverStage();
  }

  // The card's "Arrival times - find a place" button, and anything else that
  // wants the list: the full panel on a phone, the rail's list otherwise.
  function openArrivals() {
    if (listIsPanel()) { setListOpen(true); return; }
    const ids = arrivals.visibleIds();
    if (!(ids.length && arrivals.focusRow(S.selectedId && ids.indexOf(S.selectedId) >= 0 ? S.selectedId : ids[0]))) comboInput.focus();
  }

  // "Show these places on the map" in Details: the list keeps only the places
  // inside a coastal alert area and the map frames them.
  function showCoastalPlaces() {
    if (S.region !== "all" || S.area) setRegion("all", false);
    arrivals.setFilter("coastal");
    const pts = S.views.filter((v) => S.coastalIndex.has(v.id) && v.lon !== null).map((v) => [v.lon, v.lat]);
    if (pts.length && S.mapReady) {
      frameLngLats(pts, 8, true);
      elMapContainer.scrollIntoView({ block: "nearest" });
    }
  }

  function setLegendOpen(open, focusBack) {
    S.legendOpen = !!open;
    if (S.legendOpen) {
      status.setOpen(false);
      if (listIsPanel()) setListOpen(false);
    }
    elLegend.hidden = !S.legendOpen;
    keyBtn.setAttribute("aria-expanded", S.legendOpen ? "true" : "false");
    keyBtn.classList.toggle("active", S.legendOpen);
    coverStage();
    if (!S.legendOpen && focusBack) keyBtn.focus({ preventScroll: true });
    if (S.legendOpen && focusBack === "into") legendClose.focus({ preventScroll: true });
  }

  function setSheet(action) {
    const next = sheetReduce(S.sheet, action);
    if (next === S.sheet) return;
    S.sheet = next;
    renderSheet();
  }

  // Escape unwinds one step: a map popup, Details, the key, the full arrival
  // panel, the open time bar on a phone, the expanded sheet, then the selected
  // place when focus is in its sheet or on the map. The find field and the
  // gauge section handle their own Escape first.
  root.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    if (S.map && S.map.boxZoom && S.map.boxZoom.isActive()) return;
    const at = doc.activeElement;
    const onMap = elMap.contains(at);
    if (!elReadout.hidden && S.hover) { ev.preventDefault(); S.readoutMuted = S.hoverKey; setHover(null, null); }
    else if (S.popup && !elMap.inert) { ev.preventDefault(); closePopup(); }
    else if (status.isOpen()) { ev.preventDefault(); status.setOpen(false, true); }
    else if (S.legendOpen && (elLegend.contains(at) || at === keyBtn || onMap)) { ev.preventDefault(); setLegendOpen(false, !onMap); }
    else if (S.listOpen && listIsPanel()) { ev.preventDefault(); setListOpen(false, true); }
    else if (S.sheet === "full" && elSheet.contains(at)) {
      ev.preventDefault();
      setSheet("collapse");
      // What was focused may have been in the part that just closed.
      if (!elSheet.contains(doc.activeElement)) {
        const more = elSheetBody.querySelector("[data-fk=\"sheet-more\"]");
        if (more) more.focus({ preventScroll: true });
      }
    }
    else if (S.selectedId && elSheet.contains(at)) { ev.preventDefault(); closeSheet(); }
    else if (S.selectedId && onMap) { ev.preventDefault(); selectSite(null, "map"); }
    else if (S.selectedId && arrivals.el.contains(at)) {
      ev.preventDefault();
      const id = S.selectedId;
      selectSite(null, "list");
      arrivals.focusRow(id);
    }
    else if (elWavePanel.classList.contains("is-open") && elWavePanel.contains(at)) {
      ev.preventDefault();
      elWavePanel.classList.remove("is-open");
      measure();
    }
  });

  // A press outside Details closes it. The control that opens it decides for
  // itself.
  doc.addEventListener("pointerdown", (ev) => {
    if (S.destroyed || !status.isOpen()) return;
    const t = ev.target;
    if (!t || !t.nodeType || status.panel.contains(t) || status.el.contains(t) || status.pin.contains(t)) return;
    status.setOpen(false);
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

  // Everything that sits on the map, for the map code to measure the part a
  // reader can see. Hidden and off-map elements are skipped there.
  function mapOverlays() {
    return [status.el, elCtl, elWavePanel, elSheet, elHazardNote, elBldCredit, elLegend, status.panel];
  }

  // A hovered mark lights its row in the arrival list.
  function markRowHover(id) {
    arrivals.setHover(id);
  }

  // Lights the hovered gauge row's mark on the map.
  function setGaugeHover(stationId) {
    if (!S.mapReady) return;
    const s = stationId === null || stationId === undefined ? null : S.stationById.get(String(stationId));
    if (!s || s.lon === null) { if (S.hoverFrom === "row") setHover(null, null); return; }
    setHover({ kind: "gauge", id: String(stationId), lngLat: [s.lon, s.lat], alsoHere: [] }, "row");
  }

  // ---- data ------------------------------------------------------------------

  // Derived views are rebuilt only when the payload they come from changed,
  // so a component that is handed the same object knows nothing moved.
  const made = { sites: undefined, official: undefined, state: undefined, observations: undefined, isochrones: undefined };

  function applyData() {
    const d = S.data;
    // A place never shows an official level below the one the official
    // message gives for its state or province.
    const official = d.state && d.state.official ? d.state.official : null;
    // A place list, wave lines or a source that belong to another earthquake
    // than the status on screen are not drawn under it. They count as not
    // loaded, the page says why, and the next refresh asks for them again.
    const eventId = d.state && d.state.event && d.state.event.event_id ? String(d.state.event.event_id) : null;
    for (const name of ["sites", "isochrones", "source"]) {
      const p = d[name];
      if (!p) continue;
      const other = p.metadata && p.metadata.event_id ? String(p.metadata.event_id) : null;
      if (eventId && other && other !== eventId) {
        d[name] = null;
        S.loadErrors[name] = "the file is for another earthquake (" + other + ") than the official status shown";
        S.otherEvent = true;
      } else if (S.loadErrors[name] && S.loadErrors[name].indexOf("another earthquake") >= 0) {
        delete S.loadErrors[name];
      }
    }
    let viewsChanged = false;
    if (made.sites !== d.sites || made.official !== official) {
      made.sites = d.sites;
      made.official = official;
      viewsChanged = true;
      S.views = sortByEta(siteViews(d.sites, (code) => officialRegionLevel(official, code)));
      S.viewById = new Map(S.views.map((v) => [v.id, v]));
      S.searchIndex = buildSearchIndex(S.views);
      // The raw properties of each place: the window ends and the local time text live here.
      S.rawById = new Map(((d.sites && Array.isArray(d.sites.features) ? d.sites.features : [])
        .filter((f) => f && f.properties).map((f) => [f.properties.site_id, f.properties])));
    }
    if (viewsChanged || made.state !== d.state || made.czones !== d.coastal_zones) {
      const stateChanged = viewsChanged || made.state !== d.state;
      made.state = d.state;
      made.czones = d.coastal_zones;
      if (stateChanged) S.coastalIndex = coastalSiteIndex(d.state || null, S.views);
      // Model marks go faint on the official record of a cancellation or final
      // message, or when every window is before the copy's data time while no
      // official alert is in force. Records only: never the device clock.
      if (stateChanged) S.fade = fadeView(d.state || null, [...S.rawById.values()]);
      S.czones = coastalZoneFeatures(d.state || null, d.coastal_zones || null);
      S.ringIndex = ringIndex(S.coastalIndex, S.views, S.czones.drawn);
    }
    if (made.observations !== d.observations) {
      made.observations = d.observations;
      S.stations = stationViews(d.observations);
    }
    if (made.isochrones !== d.isochrones) {
      made.isochrones = d.isochrones;
      S.isoIndex = isochroneIndex(d.isochrones);
    }
    // The red line's weight: once per payload, when the state, the places or the
    // lines are new objects. The official levels only: no window, fade or clock.
    // A poll makes new objects even when nothing moved, so the result is kept
    // (same object, so the map is sent nothing) while the lines are the same
    // object and everything frontStrength reads is the same (frontInputKey).
    const frontFor = [d.isochrones || null, S.views, d.state || null];
    if (!frontFor.every((k, i) => k === S.frontFor[i])) {
      S.frontFor = frontFor;
      const key = frontInputKey(S.views, d.state || null);
      if (S.frontKey === null || S.frontKey[0] !== frontFor[0] || S.frontKey[1] !== key) {
        S.frontKey = [frontFor[0], key];
        S.front = frontStrength(d.isochrones || null, S.views, d.state || null);
        S.frontWords = frontWords(S.front, eventView(d.state || null));
      }
    }
    if (S.selectedId && !S.viewById.has(S.selectedId)) { S.selectedId = null; S.sheet = sheetReduce(S.sheet, "clear"); }
    const max = S.isoIndex.last === null ? 0 : S.isoIndex.last;
    slider.max = String(max);
    slider.step = String(S.isoIndex.step);
    slider.disabled = max === 0;
    playBtn.disabled = max === 0;
    if (S.followNow) S.t = currentNowClamped();
    else S.t = clampMinutes(S.t, max, S.isoIndex.step);
    slider.value = String(S.t);
    slider.style.setProperty("--tsu-fill", String(max ? S.t / max : 0));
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
  // promise never rejects: a failure is a result with its reason. A request
  // that stalls is given up after REQUEST_TIMEOUT_SECONDS, so that one hung
  // file cannot keep the page from ever looking again.
  function fetchOne(name) {
    const own = new AbortController();
    const stop = () => own.abort();
    abort.signal.addEventListener("abort", stop, { once: true });
    const timer = win.setTimeout(stop, REQUEST_TIMEOUT_SECONDS * 1000);
    const done = () => { win.clearTimeout(timer); abort.signal.removeEventListener("abort", stop); };
    return fetchJson(win.fetch.bind(win), endpointUrl(opts.apiBase, name, opts.isStatic), own.signal).then(
      (value) => {
        done();
        const problem = payloadProblem(name, value);
        return problem ? { name, ok: false, error: problem } : { name, ok: true, value };
      },
      (err) => {
        done();
        const text = err && err.name === "AbortError" ? "no answer within " + REQUEST_TIMEOUT_SECONDS + " seconds"
          : (err && err.message ? err.message : "request failed");
        return { name, ok: false, error: text };
      });
  }

  // A file that was read but cannot be what it should be (a map layer with no
  // list of features, an empty basemap) counts as not loaded, so the page
  // names it instead of silently drawing nothing.
  function payloadProblem(name, value) {
    const isObject = !!value && typeof value === "object" && !Array.isArray(value);
    if (["hazard_zones", "site_areas", "land", "source", "isochrones", "sites", "coastal_zones"].indexOf(name) >= 0) {
      return isObject && Array.isArray(value.features) ? null : "the file holds no list of features";
    }
    if (name === "basemap") return isObject && (value.land || value.bathymetry || Array.isArray(value.depth)) ? null : "the file holds no basemap";
    if (name === "observations") return isObject ? null : "the file could not be used";
    return null;
  }

  // A newly read status becomes the page's status at once. When it is about
  // another earthquake, nothing modelled for the earlier one stays under it:
  // the wave lines, the source and the arrival windows are dropped until the
  // new ones are read.
  function takeState(state) {
    const prev = S.data.state || null;
    if (dropsModelFiles(prev, state)) {
      S.data.isochrones = null;
      S.data.source = null;
      S.data.sites = null;
      S.solutionKey = null;
    }
    S.data.state = state;
    setClock(state);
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
      // An older copy (a stale cache somewhere on the way) never replaces the
      // newer one on screen.
      const peekMs = parseTime(peek.value.server_time);
      const curMs = parseTime(cur.server_time);
      if (peekMs !== null && curMs !== null && peekMs < curMs) return;
      const newer = peek.value.server_time !== cur.server_time;
      // The same build as on screen: nothing to do, unless part of it is still
      // missing or was set aside because it belonged to another earthquake.
      if (!newer && !S.partialBuild && !S.otherEvent) return;
      S.otherEvent = false;
      if (newer) {
        // The official status of a newer build is shown now. It never waits
        // for another file of that build; places keep at least the level the
        // new status gives their state or province.
        takeState(peek.value);
        applyData();
        loadCoastalZones();
        loadBuildings();
      }
      // The place list and the gauge readings of that build.
      const missing = [];
      for (const r of await fetchEndpoints(["sites", "observations"])) {
        if (r.ok && r.value) S.data[r.name] = r.value;
        else missing.push(r.name);
      }
      if (S.destroyed) return;
      // A new solution: its wave lines, source, land outlines and hazard zones.
      const key = solutionKey(S.data.state, S.data.sites);
      if (missing.indexOf("sites") < 0 && key !== S.solutionKey) {
        applyData();
        let all = true;
        for (const r of await fetchEndpoints(SOLUTION)) {
          if (r.ok && r.value) S.data[r.name] = r.value;
          else { all = false; missing.push(r.name); }
        }
        if (S.destroyed) return;
        if (all) S.solutionKey = key;
      }
      // What did not arrive is named on the page and asked for again soon,
      // instead of waiting for the next round.
      S.partialBuild = missing.length ? missing : null;
      applyData();
      if (missing.length && !S.refreshRetry) {
        S.refreshRetry = win.setTimeout(() => { S.refreshRetry = null; refreshStatic().catch(() => {}); }, REFRESH_RETRY_SECONDS * 1000);
      }
    } catch (err) {
      /* keep the last data */
    } finally {
      S.refreshing = false;
    }
  }

  // The NWS zone outlines of the coastal alerts (optional). A copy without
  // them, or a failed request, leaves the rings on the places; nothing is
  // reported missing.
  function loadCoastalZones() {
    if (opts.data) return Promise.resolve();
    return fetchOne("coastal_zones").then((r) => {
      if (S.destroyed) return;
      const next = r.ok ? r.value : null;
      if (!next && !S.data.coastal_zones) return;
      S.data.coastal_zones = next;
      applyData();
    });
  }

  // The building outlines' index (optional, a context layer). Asked for until one
  // has been read, whatever it says (an "unavailable" index is an answer). A
  // failed request reports nothing: it is never one of the page's missing files.
  function loadBuildings() {
    if (opts.data || S.data.buildings) return Promise.resolve();
    return fetchOne("buildings").then((r) => {
      if (S.destroyed || S.data.buildings) return;
      const next = r.ok && r.value && typeof r.value === "object" && !Array.isArray(r.value) ? r.value : null;
      if (!next) return;
      S.data.buildings = next;
      renderLegend();
      renderSections();
    });
  }

  // The index the map may draw from: none with preloaded data (no request of any kind).
  function buildingsIndex() {
    return opts.data ? null : S.data.buildings || null;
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
      // Said now, not after the map frame has loaded.
      S.loading = false;
      renderAll();
      // With no status there is no event to show. Only the coastline and the
      // sea floor are kept, so the map frame is usable; wave lines, places
      // and gauges that did arrive are not drawn without the status they
      // belong to.
      const frame = await take(["land", "basemap"]);
      // A later try may have read the status meanwhile: it stands.
      if (S.destroyed || S.conn.everLoaded) return;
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
    loadCoastalZones();
    loadBuildings();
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
    if (S.destroyed || S.polling || opts.isStatic || opts.data) return;
    if (!S.conn.everLoaded) { await firstLoad(); return; }
    S.polling = true;
    try {
      // Everything is asked for together, and the official status is used
      // the moment it has been read.
      const again = ONCE.filter((name) => S.loadErrors[name]);
      const rest = loadEndpoints(["sites", "observations"].concat(again));
      const got = await loadEndpoints(["state"]);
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
        renderSections();
        return;
      }
      S.conn.lost = false;
      S.conn.error = null;
      takeState(got.state);
      applyData();
      loadCoastalZones();
      Object.assign(S.data, await rest);
      if (S.destroyed) return;
      loadBuildings();
      const key = solutionKey(S.data.state, S.data.sites);
      if (key !== S.solutionKey) {
        S.solutionKey = key;
        applyData();
        Object.assign(S.data, await loadEndpoints(SOLUTION));
        if (S.destroyed) return;
      }
      applyData();
    } finally {
      S.polling = false;
    }
  }

  function retry() {
    const run = S.conn.everLoaded ? poll() : firstLoad();
    run.catch(() => {}).then(() => { if (!S.destroyed) renderBanners(); });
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
    slider.style.setProperty("--tsu-fill", String(sliderMax() ? S.t / sliderMax() : 0));
    renderTime();
    updateMapTime();
    gauges.update(gaugeModel());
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
      setKids(elWaveSub, S.loading ? "Loading the modelled wave lines." : "No modelled wave lines were received, so there is no wave line to show.");
      return;
    } else {
      const front = frontAt(S.isoIndex, S.t);
      // Clock time first, in the chosen place's own zone as sent (Local) or
      // UTC, then the elapsed time; "modelled" because the wave line is this
      // module's estimate, not an observation (lib/timebar.js).
      const { clock, rest, valuetext } = timeBarClock({
        originMs: origin, minutes: S.t,
        place: S.selectedId != null ? zoneOf(S.rawById.get(S.selectedId)) : null,
        mode: S.clockMode, dayRefMs: S.clock.referenceMs, before: front.before,
        // "line weight not shown" on the first screen whenever the weight is not drawn.
        weightNote: S.frontWords.timeNote
      });
      setKids(elWaveClock, clock ? h("span", { class: "tsu-wave-at" }, clock) : null, " ", h("span", { class: "tsu-wave-what" }, rest));
      slider.setAttribute("aria-valuetext", valuetext);
    }
    let nowText;
    if (nowMin === null) nowText = "Now: no reference time reported.";
    else if (marker.where === "before_origin") nowText = "Now (" + fmtUtcClock(S.clock.now()) + ") is before the origin time.";
    else if (marker.where === "after_end") nowText = "Now (" + fmtUtc(S.clock.now()) + ") is after the modelled period.";
    else if (following) nowText = "Following now (" + fmtUtcClock(S.clock.now()) + ", +" + fmtDuration(nowMin) + "). The line moves in " + S.isoIndex.step + " min steps.";
    else nowText = "Now is " + fmtUtcClock(S.clock.now()) + ", +" + fmtDuration(nowMin) + ".";
    // R7, one earthquake: the hour lines and the wave-front line belong to the only
    // earthquake with model lines, named by its plate's short magnitude (no "(mww)", so the
    // brackets never nest) and the record's place.
    const state = S.data.state || null;
    const ev = eventView(state);
    const words = ev && !noModelView(state) ? plateWords(ev) : null;
    const only = words ? "Hour lines and wave-front line: the only earthquake with model lines (" + words.short + ", " + ev.place + "). " : null;
    // One order (BUILD_CONTRACT 2.6): R7's line, the fade's short words when faint, today's
    // text, then the line weight in words, heard only (its visible form is the Key). R7's
    // line carries a class: a phone on its side leaves it out of the bar (tsunami.css
    // section 14), where the plate by the cross names the earthquake. The fade's words
    // stay: from 48rem the bar is the only place on screen that says them.
    setKids(elWaveSub, only ? h("span", { class: "tsu-wave-only" }, only) : null,
      S.fade.faint ? S.fade.short + ". " : null,
      "Modelled wavefront, unofficial. " + nowText,
      S.frontWords.sr ? h("span", { class: "tsu-sr-only" }, " " + S.frontWords.sr) : null);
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
    renderStatus();
    measure();
  }

  // ---- render ------------------------------------------------------------------
  // Every component patches itself: update() writes nothing when its model is
  // unchanged, so these are safe to call on every data change.

  function renderAll() {
    renderBanners();
    renderFindMsg();
    renderLegend();
    renderList();
    renderTime();
    renderSheet();
    renderSections();
    gauges.update(gaugeModel());
  }

  // The wave-front sentence the status stack shows on phones. Words only: the
  // clock moves the line, it is never a record time.
  function waveText() {
    const n = currentNowMinutes();
    if (S.noMap || !S.layers.wavefront || !S.isoIndex.minutes.length || n === null) return null;
    // Faint marks: the wave-front row says why, in the record's words.
    if (S.fade.faint) return S.fade.short;
    const f = frontAt(S.isoIndex, n);
    if (f.before) return "Wave-front line: modelled wave, first line at +" + fmtDuration(S.isoIndex.first) + ", unofficial";
    if (f.beyond) return "Wave-front line: the modelled wave has left the modelled area, unofficial";
    return "Wave-front line: modelled wave now, +" + fmtDuration(f.minutes) + ", unofficial";
  }

  function renderStatus() {
    // The banner's and the Key's line swatches follow the map's line: the faint colours
    // while it is faint, dashed while its strength was not read (tsunami.css).
    root.classList.toggle("tsu-front-faint", S.fade.faint);
    root.classList.toggle("tsu-front-unread", !S.front.shown);
    status.update({
      state: S.data.state || null,
      region: S.region,
      loading: S.loading,
      connLost: S.conn.lost && S.conn.everLoaded,
      everLoaded: S.conn.everLoaded,
      connError: S.conn.error,
      isStatic: opts.isStatic,
      nowMs: S.clock.now(),
      // The device clock is used here only to measure how old the copy is.
      deviceNowMs: Date.now(),
      coastalIndex: S.coastalIndex,
      loadErrors: S.loadErrors,
      waveText: waveText(),
      views: S.views,
      // Parts of a newer build that could not be loaded yet: said as a note.
      partialBuild: S.partialBuild,
      noMap: !!S.noMap
    });
  }

  function renderSections() {
    const d = S.data;
    sections.update({
      state: d.state || null,
      region: S.region,
      loading: S.loading,
      loadErrors: S.loadErrors,
      conn: S.conn,
      coastalIndex: S.coastalIndex,
      resources: S.resources,
      resourcesState: S.resourcesState,
      resourceRegion: resourceRegion(),
      views: S.views,
      sites: d.sites || null,
      sitesMeta: d.sites && d.sites.metadata ? d.sites.metadata : null,
      basemap: d.basemap || null,
      buildings: S.data.buildings || null,
      apiBase: opts.apiBase
    });
  }

  function renderList() {
    arrivals.update({
      views: S.views, rawById: S.rawById, coastalIndex: S.coastalIndex, state: S.data.state || null,
      region: S.region, area: S.area, selectedId: S.selectedId, clock: S.clock,
      loading: S.loading, sitesLoaded: !!S.data.sites, sitesError: S.loadErrors.sites || null,
      modelError: modelErrorText(S.data.state || null), originMs: parseTime(originTime()), modelFaint: S.fade.faint
    });
    // The first time the list has rows it opens at "now".
    if (!S.listScrolledToNow && !S.listTouched && S.views.length && !(listIsPanel() && !S.listOpen)) {
      win.requestAnimationFrame(() => { if (!S.destroyed && !S.listScrolledToNow && !S.listTouched) S.listScrolledToNow = arrivals.scrollToNow(); });
    }
  }

  // The nearest tide gauge to a place, in words (lib/gauges.js), only when
  // one is within 25 km. Kept by identity while nothing it reads has changed,
  // so the card is not redrawn for it; its age words follow the minute.
  let gaugeMemo = { key: null, line: null };
  function placeGaugeLine(site) {
    if (!site) return null;
    const obs = S.data.observations || null;
    const nowMs = S.clock.now();
    const key = [site.id, nowMs === null ? "" : Math.floor(nowMs / 60000)];
    if (gaugeMemo.key && gaugeMemo.key[0] === key[0] && gaugeMemo.key[1] === key[1] && gaugeMemo.obs === obs && gaugeMemo.state === S.data.state) {
      return gaugeMemo.line;
    }
    const props = S.rawById.get(site.id) || {};
    const stations = obs && Array.isArray(obs.stations) ? obs.stations : [];
    let line = null;
    try {
      line = nearestGaugeLine(Object.assign({}, props, site), stations, { state: S.data.state || null, clock: S.clock, nowMs });
    } catch (err) {
      line = null;
    }
    // The same words as before: keep the earlier object.
    if (line && gaugeMemo.line && gaugeMemo.key && gaugeMemo.key[0] === key[0] && gaugeMemo.line.text === line.text) line = gaugeMemo.line;
    gaugeMemo = { key, obs, state: S.data.state, line };
    return line;
  }

  function renderSheet() {
    const site = S.selectedId ? S.viewById.get(S.selectedId) || null : null;
    elSheet.setAttribute("data-mode", S.sheet);
    place.update({
      site, mode: S.sheet, state: S.data.state || null, stations: S.stations, hazard: S.data.hazard_zones || null,
      hazardShown: !!S.layers.hazard, coastal: S.coastalIndex, clock: S.clock, noMap: !!S.noMap,
      loading: S.loading, haveSites: S.views.length > 0, rawById: S.rawById, gaugeLine: placeGaugeLine(site),
      clockMode: S.clockMode, originMs: parseTime(originTime()), modelFaint: S.fade.faint
    });
    // The peek shows the whole answer (the window, its label, the official
    // line and the model line with its range) where the map can spare the
    // room. On a small phone the map keeps a band of its own, so the place
    // just chosen stays in sight; the rest of the answer is one scroll down
    // inside the sheet, under its sticky label.
    if (site && S.sheet === "peek") {
      const off = place.el.getBoundingClientRect().top - elSheet.getBoundingClientRect().top + elSheetBody.scrollTop;
      const wanted = Math.ceil(off + place.peekHeight() + 2);
      const room = elMapContainer.clientHeight - (elWavePanel.hidden ? 0 : elWavePanel.offsetHeight) - 140;
      elSheet.style.setProperty("--tsu-sheet-peek", Math.max(Math.min(200, room), Math.min(wanted, room)) + "px");
    } else {
      elSheet.style.removeProperty("--tsu-sheet-peek");
    }
    measure();
  }

  function gaugeModel() {
    return {
      observations: S.data.observations || null,
      stations: S.stations,
      state: S.data.state || null,
      clock: S.clock,
      originMs: parseTime(originTime()),
      mapMinutes: S.t,
      followNow: S.followNow && !S.playing,
      mapStep: S.isoIndex.step,
      mapMax: sliderMax(),
      loading: S.loading,
      error: S.loadErrors.observations || null
    };
  }

  // The 5 second clock: words that depend on the time, nothing else.
  function tick() {
    if (S.destroyed) return;
    const nowMs = S.clock.now();
    if (S.followNow && !S.playing) {
      const t = currentNowClamped();
      if (t !== S.t) setTime(t);
    }
    renderTime();
    updateMapTime();
    arrivals.tick(nowMs);
    place.tick(nowMs);
    // The card's nearest-gauge line says how old the readings are.
    if (S.selectedId) renderSheet();
    gauges.tick(nowMs);
    renderStatus();
    refreshReadout();
  }

  // The "My location" message and the touch-the-map message, at the top of
  // the sheet. What the list is narrowed to is said in the list's own head.
  function renderFindMsg() {
    keepFocus(elFindMsg, () => {
      const parts = [];
      if (S.geoText) parts.push(h("span", { class: "tsu-geo-msg" + (S.geoOk ? "" : " tsu-geo-bad") }, S.geoText));
      if (S.tapText) parts.push(h("span", { class: "tsu-geo-msg" }, S.tapText));
      // The globe fell back to the flat map, or could not start (showMapNote): shown here
      // until the reader moves the map, and said once by the map's own live region, so
      // this copy is hidden from the accessibility tree (not said twice).
      if (S.mapNote) parts.push(h("span", { class: "tsu-geo-msg", "aria-hidden": "true" }, S.mapNote));
      elFindMsg.hidden = parts.length === 0;
      setKids(elFindMsg, parts);
    });
    measure();
  }

  // ---- selection -------------------------------------------------------------

  // Closing the sheet puts keyboard focus back where the place was opened
  // from: the list row where the list is on screen, else whatever else opened
  // it, else the card's own "Arrival times" button, else a map control.
  function closeSheet() {
    const o = S.sheetOrigin || null;
    selectSite(null, "sheet");
    S.sheetOrigin = null;
    if (o && o.row && arrivals.focusRow(o.row)) return;
    if (o && o.node && o.node.isConnected && o.node.getClientRects().length) {
      // A control inside a closed panel keeps its box but cannot take focus.
      o.node.focus({ preventScroll: true });
      if (doc.activeElement === o.node) return;
    }
    if (place.focusListButton()) return;
    const opener = [listBtn, comboInput].find((b) => b && b.getClientRects().length);
    const target = opener || (S.mapReady ? S.map.getCanvas() : null);
    if (target) target.focus({ preventScroll: true });
  }

  // True when most of the map is inside the window.
  function mapOnScreen() {
    const r = elMapContainer.getBoundingClientRect();
    const seen = Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0);
    return seen >= Math.min(r.height, win.innerHeight) * 0.6;
  }

  // One selection shared by the find field, the list, the map and the sheet.
  // Choosing the selected place again keeps it selected and shows it again; a
  // place is let go with the sheet's close button, Escape, or (with a mouse) a
  // click on open water.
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
    arrivals.setSelected(S.selectedId, { reveal: from === "map" || from === "tap" || from === "select" || from === "geo" });
    renderList();
    syncComboText();
    renderFindMsg();
    renderSheet();
    renderSections();
    // The time bar's clock is the chosen place's own zone (Local).
    renderTime();
    updateMapSelection(from === "list" || from === "select" ? "fly" : from === "map" || from === "tap" ? "reveal" : null);
    if (S.selectedId && S.hoverFrom === "row" && S.hover && S.hover.id === S.selectedId) hoverFromRow(null);
    if (from === "list" && S.selectedId) {
      // The list was a full panel over the map (phone): back to the map, with
      // the place open and named.
      if (listIsPanel() && S.listOpen) { setListOpen(false); place.focusTitle(); }
      else if (mapOnScreen()) {
        const v = S.viewById.get(S.selectedId);
        if (v) sayMap(placeName(v) + ": place card opened beside the map. Escape lets go of it.", 200);
      }
      else if (!mapOnScreen()) {
        elMapContainer.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
        place.focusTitle();
      }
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
      renderTime();
    }
    renderStatus();
    renderList();
    renderSheet();
    renderSections();
    syncComboText();
    if (fit) openingView(true);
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
    if (e.kind === "site") {
      // The find field was in the full arrival panel (phone): back to the map.
      if (S.listOpen && listIsPanel()) setListOpen(false);
      place.focusTitle();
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
      // Outside the mapped area: the basemap's "home" box (the North Pacific the page
      // is about), which stays the same when the land is global. A basemap from before
      // "home" carries land clipped to that box, so its extent stands in.
      const home = payloadBox(S.data.basemap && S.data.basemap.home) || landClipBox(S.data.land);
      const outside = !!home && !insideBox(home, lon, lat);
      S.me = { lon, lat };
      updateMe();
      renderLegend();
      const far = !!nearest && nearest.km > LOCATE_SELECT_KM;
      if (nearest && !far) {
        if (S.region !== "all" || S.area) setRegion("all", false);
        selectSite(nearest.site.id, "geo");
      }
      if (S.mapReady && !outside) {
        const pts = [[lon, lat]];
        if (nearest && !far) pts.push([nearest.site.lon, nearest.site.lat]);
        frameLngLats(pts, 9, true);
        elMapContainer.scrollIntoView({ block: "nearest" });
      }
      setGeo({ kind: far ? "far" : "ok", nearest, outside });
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
    if (!S.layers.wavefront) setPlaying(false);
    elWavePanel.hidden = !S.layers.wavefront;
    updateMapVisibility();
    renderLegend();
    renderStatus();
    measure();
  }

  // The state or province the reader is looking at: the selected site's, else
  // the selected region. Entries for it are listed first; nothing is hidden.
  function resourceRegion() {
    const sel = S.selectedId ? S.viewById.get(S.selectedId) : null;
    if (sel && sel.state) return sel.state;
    return S.region !== "all" ? S.region : null;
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
    if (!S.destroyed) renderSections();
  }

  // ---- the map key and the layer switches ---------------------------------------

  // A key swatch drawn the way the map draws the mark (lib/marks.js).
  function keySwatch(key) {
    const css = { front: "tsu-sw-wave", fade: "tsu-sw-wave tsu-sw-faint", "weight-fallback": "tsu-sw-wave tsu-sw-dashed", hour: "tsu-sw-iso", edge: "tsu-sw-edge",
      epicentre: "tsu-sw-epi", "coastal-unchecked": "tsu-sw-coastal" };
    if (css[key]) return h("span", { class: "legend-swatch " + css[key], "aria-hidden": "true" });
    // A line of words under a swatch row: an empty swatch keeps the text in line.
    if (key === "weight-note") return h("span", { class: "legend-swatch", "aria-hidden": "true" });
    if (key.slice(0, 3) === "cz:") return h("span", { class: "legend-swatch tsu-sw-cz", "data-cz": key.slice(3), "aria-hidden": "true" });
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 28 18");
    svg.setAttribute("class", "tsu-sw-svg");
    svg.setAttribute("aria-hidden", "true");
    for (const c of swatchCircles(key)) {
      const el = doc.createElementNS(ns, "circle");
      el.setAttribute("cx", "14");
      el.setAttribute("cy", "9");
      el.setAttribute("r", String(c.r));
      el.setAttribute("fill", c.fill && c.fill !== "none" ? c.fill : "none");
      if (c.stroke && c.stroke !== "none" && c.strokeWidth) {
        el.setAttribute("stroke", c.stroke);
        el.setAttribute("stroke-width", String(c.strokeWidth));
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function renderLegend() {
    keyBtn.setAttribute("aria-expanded", S.legendOpen ? "true" : "false");
    keyBtn.classList.toggle("active", S.legendOpen);
    elLegend.hidden = !S.legendOpen;

    // What each mark means, with how many are on the map now. Redrawn only
    // when a word or a count changes.
    const rows = keyRows(markCounts(markFeatures(S.views, S.ringIndex).features), {
      gauges: S.stations.filter((s) => s.lon !== null && s.lat !== null).length,
      unchecked: uncheckedRegions(S.data.state || null),
      coastal: coastalKeyRows(S.czones, S.ringIndex)
    });
    // Faint model marks: why, in the record's words, under the red line's row.
    if (S.fade.faint) {
      const at = rows.findIndex((r) => r.key === "front");
      if (at >= 0) rows.splice(at + 1, 0, { key: "fade", group: rows[at].group, swatch: "fade", text: S.fade.keyText, count: null, countText: null });
    }
    // The red line's weight (lib/frontstrength.js), under the red line's rows, while
    // there is a map with lines: the swatch row and the short line, then the full
    // sentence and the line by region; or the one "not shown" sentence.
    const weightSet = frontWidthSet(elMap.clientWidth);
    if (!S.noMap && sliderMax() > 0) {
      let at = rows.findIndex((r) => r.key === "front");
      if (at >= 0) {
        if (rows[at + 1] && rows[at + 1].key === "fade") at += 1;
        const fw = S.frontWords;
        const group = rows[at].group;
        const extra = (fw.keyLine1.length ? [{ key: "weight", group, text: fw.keyLine1.map((s) => s.text).join(", ") }] : [])
          .concat(fw.keyFallback ? [{ key: "weight-fallback", group, text: fw.keyFallback }] : [])
          .concat([fw.keyLine2, fw.keyFull, fw.sr].filter((t, i, all) => t && all.indexOf(t) === i)
            .map((text) => ({ key: "weight-note", group, text })));
        rows.splice(at + 1, 0, ...extra.map((r) => Object.assign({ swatch: r.key, count: null, countText: null }, r)));
      }
    }
    // The outer edge of the model lines, only while it is drawn.
    if (!S.noMap && S.layers.wavefront && S.domainFrom === "lines") {
      const at = rows.findIndex((r) => r.key === "hour");
      if (at >= 0) {
        rows.splice(at + 1, 0, { key: "edge", group: rows[at].group, swatch: "edge", count: null, countText: null,
          text: "Thin grey line at sea: the outer edge of this page's model lines for this earthquake. Outside it there are no model lines or times." });
      }
    }
    const bldIndex = buildingsIndex();
    const bldReady = buildingsReady(bldIndex) && !S.buildingsFailed;
    if (!bldReady) S.layers.buildings = false;
    // After a failed load the switch stays usable (turning it on tries again); it is
    // locked only when nothing is loaded or this browser cannot draw the outlines.
    const bldLocked = !buildingsReady(bldIndex) || S.buildingsFailed === ARCHIVE_BROWSER;
    S.tiltCan = tiltAvailable();
    const extras = [
      S.layers.areas ? ["tsu-sw-area", "Outline: Tribal lands"] : null,
      S.layers.hazard ? ["tsu-sw-hazard", "Dashed outline: official hazard zone (" + HAZARD_ZONE_CAVEAT + ")"] : null,
      ...(S.layers.buildings ? buildingsLegend(bldIndex).map((r) => [r.cls, r.text]) : []),
      ...(S.tilted && buildingsTiltLegend(bldIndex) ? [buildingsTiltLegend(bldIndex)].map((r) => [r.cls, r.text]) : []),
      S.me ? ["tsu-sw-me", "Blue dot: your location (kept in this browser)"] : null,
      // The depth's credit and its note (display only; north of 85 N), while it is drawn,
      // with the baked ramp's two end colours as its swatch; no swatch box without them.
      // The second argument says whether the map is curved now (the far-north sentence).
      S.depthIds.length ? [depthSwatch(S.data.basemap) ? "tsu-sw-depth" : null, depthKeyText(S.data.basemap, curvedNow()), depthSwatch(S.data.basemap)] : null
    ].filter(Boolean);
    const sig = JSON.stringify([rows.map((r) => [r.key, r.text, r.countText]), extras, weightSet]);
    if (sig !== S.legendSig) {
      S.legendSig = sig;
      const nodes = [];
      let group = null;
      for (const r of rows) {
        if (r.group !== group) { group = r.group; nodes.push(h("p", { class: "tsu-legend-group" }, group)); }
        if (r.key === "weight") {
          // Three swatches drawn at the map's own widths (FRONT_WIDTHS), heaviest first,
          // and at the map's strength: faint while the red line is drawn faint (the fade
          // row above them says why; the sig changes with that row).
          const faint = S.fade.faint ? " tsu-sw-faint" : "";
          nodes.push(h("div", { class: "legend-item tsu-legend-weights" }, S.frontWords.keyLine1.map((s) =>
            h("span", { class: "tsu-legend-weight" },
              h("span", { class: "legend-swatch tsu-sw-wave tsu-sw-weight" + faint, "data-set": weightSet, "data-cls": String(s.cls), "aria-hidden": "true" }),
              h("span", null, s.text)))));
          continue;
        }
        nodes.push(h("div", { class: "legend-item" }, keySwatch(r.key), h("span", { class: "tsu-legend-text" }, r.text),
          r.countText ? h("span", { class: "tsu-legend-count" }, r.countText) : null));
      }
      if (extras.length) {
        nodes.push(h("p", { class: "tsu-legend-group" }, "Also on the map"));
        // A row may carry two colours for its swatch (the depth ramp's ends), set as custom
        // properties through the CSSOM; a row with no class has no swatch box.
        for (const [cls, text, ramp] of extras) {
          const sw = cls ? h("span", { class: "legend-swatch " + cls, "aria-hidden": "true" }) : null;
          if (sw && ramp) {
            sw.style.setProperty("--tsu-depth-shelf", ramp[0]);
            sw.style.setProperty("--tsu-depth-deep", ramp[1]);
          }
          nodes.push(h("div", { class: "legend-item" }, sw, h("span", { class: "tsu-legend-text" }, text)));
        }
      }
      setKids(elLegendItems, nodes);
    }

    keepFocus(elLayers, () => {
      const hazard = S.data.hazard_zones;
      const hazardCount = hazard && Array.isArray(hazard.features) ? hazard.features.length : 0;
      if (hazardCount === 0) S.layers.hazard = false;
      const toggle = (key, text, disabled) => {
        const id = uid("layer");
        const box = h("input", { type: "checkbox", id, "data-fk": "layer-" + key, disabled: disabled ? true : null });
        box.checked = key === "tilt" ? S.tilted : !!S.layers[key];
        box.addEventListener("change", () => {
          if (key === "wavefront") { setWaveLines(box.checked); return; }
          if (key === "tilt") { setTilt(box.checked); return; }
          S.layers[key] = box.checked;
          if (key === "buildings") updateBuildings();
          if (key === "hazard") updateHazardTiles();
          updateMapVisibility();
          renderLegend();
          renderSheet();
        });
        return h("div", { class: "tsu-toggle" }, box, h("label", { for: id }, text));
      };
      setKids(elLayers,
        h("span", { class: "tsu-kicker" }, "Layers"),
        toggle("wavefront", "Wave lines and timeline (modelled)"),
        toggle("areas", "Tribal lands"),
        toggle("gauges", "Gauges and buoys"),
        toggle("hazard", "Official hazard zones (" + HAZARD_ZONE_CAVEAT + ")" + (hazardCount === 0 ? " - not loaded" : ""), hazardCount === 0),
        toggle("buildings", buildingsToggleText(bldIndex, S.buildingsFailed), bldLocked),
        // The 3D view: hidden while the outlines are not loaded; usable only while they
        // are on and drawn (street-level zoom).
        bldReady ? toggle("tilt", TILT_TOGGLE_TEXT, !S.tiltCan) : null);
    });
    renderMapCaption();
  }

  // The scenario label of the hazard zones stays on the map while they are
  // shown, whether or not the key is open.
  function renderMapCaption() {
    const missing = S.loading ? null : missingLayersText(S.loadErrors);
    setKids(elMapCaption, h("span", null, "Wavefront, arrival times, model bands: ", unofficial()),
      missing ? h("p", { class: "tsu-missing" }, missing) : null);
    const parts = [];
    if (S.layers.hazard) {
      const hazard = S.data.hazard_zones;
      const seen = new Set();
      const names = [];
      for (const f of (hazard && hazard.features) || []) {
        const p = f.properties || {};
        const scenario = fmtText(p.scenario, "not reported");
        const published = fmtText(p.published, "");
        const text = "scenario " + (scenario.length > 70 ? scenario.slice(0, scenario.indexOf(":") > 0 ? scenario.indexOf(":") : 70) : scenario) +
          ", publisher " + fmtText(p.publisher, "not reported") + (published ? ", published " + published : "");
        if (!seen.has(text)) { seen.add(text); names.push(text); }
      }
      parts.push("Official hazard zones shown (" + names.slice(0, 4).join("; ") + (names.length > 4 ? "; and more" : "") + "): " + HAZARD_ZONE_CAVEAT + ".");
    }
    elHazardNote.hidden = parts.length === 0;
    setKids(elHazardNote, parts);
    // The building outlines' credit, whenever they are on: whether or not the key
    // is open, at every zoom, and on paper too (ODbL 4.3).
    const bld = buildingsIndex();
    const showCredit = !!S.layers.buildings && buildingsReady(bld);
    const readme = showCredit && bld.package && bld.package.readme && typeof bld.package.readme.url === "string" ? relativeToBase(opts.apiBase, bld.package.readme.url) : null;
    elBldCredit.hidden = !showCredit;
    // One short line naming OpenStreetMap, with a link to the README that carries every
    // source's credit and licence (the full credit is also in Data sources). Rebuilt only
    // when its words change, so a focused link keeps its focus.
    const credit = showCredit ? buildingsMapCreditParts(bld, readme) : [];
    const creditSig = JSON.stringify(credit);
    if (creditSig !== S.bldCreditSig) {
      S.bldCreditSig = creditSig;
      setKids(elBldCredit, credit.map((p) => (typeof p === "string" ? p : link(p.href, p.text))));
    }
    measure();
  }

  // ---- map (decisions C, F and G) -----------------------------------------------------

  const C = MAP_COLOURS;
  // MapLibre's cooperative-gesture hints, in plain ASCII (the vendored Mac text has a
  // non-ASCII key glyph). Touch keeps cooperative gestures for the life of the map.
  // The hint shows when a wheel scrolls the page instead of zooming. Moving the pointer
  // on the map arms the wheel, except on a full-width touch layout (a narrow window),
  // where only Ctrl or Cmd zooms; bindPointer swaps the words to say which.
  const COOP_KEY = /Mac/.test(win.navigator.userAgent) ? "Cmd" : "Ctrl";
  const COOP_ARM = "Use " + COOP_KEY + " + scroll to zoom the map, or move the pointer on the map first";
  const COOP_KEY_ONLY = "Use " + COOP_KEY + " + scroll to zoom the map";
  const COOP_WORDS = {
    "CooperativeGesturesHandler.WindowsHelpText": COOP_ARM,
    "CooperativeGesturesHandler.MacHelpText": COOP_ARM,
    "CooperativeGesturesHandler.MobileHelpText": "Use two fingers to move the map"
  };
  const MAP_LABEL = "Map of the North Pacific: the modelled wavefront, Tribal places, tide gauges and the epicentre. " +
    "Arrow keys move the map under a cross in its middle; the place or gauge at the cross is read out and Enter opens it. " +
    "Plus and minus zoom. The same places are in the arrival list.";

  // One element each, inside the map container (A1's recipes in web/tsunami.css): the
  // hover read-out, the epicentre cue (a button in the .tsu-cues layer), the keyboard
  // cross, the off-view pointer for a hovered list row (an inverted cue that takes no
  // pointer), and the map's polite live region. Only the cue takes the pointer.
  const elReadout = h("div", { class: "tsu-readout", "aria-hidden": "true", hidden: true });
  const elEpiCue = h("button", { type: "button", class: "tsu-cue", hidden: true, "data-fk": "map-epicentre-cue" });
  const elEdgePointer = h("div", { class: "tsu-cue tsu-cue-hot", "aria-hidden": "true", hidden: true, style: "pointer-events: none" });
  const elCues = h("div", { class: "tsu-cues" }, elEpiCue, elEdgePointer);
  const elCross = h("div", { class: "tsu-cross", "aria-hidden": "true", hidden: true });
  const elMapSay = h("div", { class: "tsu-sr-only", role: "status", "aria-live": "polite" });
  elMap.after(elCues, elReadout, elCross);
  elMapContainer.append(elMapSay);
  elEpiCue.addEventListener("click", showEpicentre);

  const coarsePointer = () => !!(win.matchMedia && win.matchMedia("(pointer: coarse)").matches);
  // The rail layout (64rem and up, or 40rem and up on a short screen; A1's container
  // queries, in the page's rem) is a desktop map; under it the map is a full-bleed
  // touch map.
  const touchLayout = () => {
    const rem = parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16;
    const w = root.clientWidth;
    return !(w >= 64 * rem || (w >= 40 * rem && win.innerHeight < 560));
  };
  const placeAt = (el, x, y) => { el.style.left = Math.round(x) + "px"; el.style.top = Math.round(y) + "px"; };

  // `resume`: { center, zoom, padding } of a map rebuilt flat (lib/globeview.js
  // globeController rebuild), shown again.
  // `resume` (a flat rebuild of the globe, lib/globeview.js): the camera to start at;
  // `reframe`: the opening view was on screen then, so it is framed again on this map.
  async function startMap(resume, reframe) {
    let lib;
    try {
      lib = await loadMapLibrary();
    } catch (err) {
      mapMessage("The map library could not be loaded, so there is no map. The alert banner, the list and the panels still work.");
      return;
    }
    if (S.destroyed) return;
    S.lib = lib;
    // The globe's rules, only when it is offered. A page that starts on the globe waits for
    // them at most GLOBE_WAIT_MS; ?map=flat never waits (the map starts at once and the
    // switch appears when they arrive). If they cannot be loaded, do not match this page
    // (GLOBE_NEEDS, GLOBE_CONTROLLER_NEEDS) or have not arrived in time, the map starts
    // flat; the note says so only to a reader who was to be shown the globe. Rules that
    // arrive later leave the map flat and bring the switch (globeArrived).
    if (S.globeOffered && !G) {
      const wanted = S.mapMode === "globe";
      const load = globeLoad || loadGlobeModule();
      const got = await settleWithin(load, wanted ? GLOBE_WAIT_MS : 0);
      if (S.destroyed) return;
      if (got.failed) win.console.warn("tsunami map:", got.failed.message || got.failed);
      if (got.mod && !adoptGlobe(got.mod)) got.failed = true;
      if (!G) {
        S.mapMode = "flat";
        if (globeBtn) { globeBtn.hidden = true; globeBtn.setAttribute("aria-pressed", "false"); }
        if (got.failed) S.globeOffered = false;
        else load.then((mod) => globeArrived(mod), () => { S.globeOffered = false; });
        if (wanted) showMapNote(MAP_MODE_WORDS.failed);
      } else if (globeBtn) globeBtn.hidden = false;
    }
    // The listeners that belong to this map (a flat rebuild drops them with it).
    S.mapAbort = new AbortController();
    let map;
    try {
      map = new lib.Map({
        container: elMap,
        style: { version: 8, sources: {}, layers: [{ id: "ocean", type: "background", paint: { "background-color": C.ocean } }] },
        center: [-150, 52],
        zoom: 2,
        minZoom: 0,
        maxZoom: MAP_MAX_ZOOM,
        renderWorldCopies: true,
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        fadeDuration: 0,
        // One finger scrolls the page and two move the map; a mouse that has moved over
        // the map gets the wheel (bindPointer, variant W).
        cooperativeGestures: true,
        locale: COOP_WORDS
      });
    } catch (err) {
      mapMessage("The map could not start in this browser (WebGL is needed). The status, the list and the panels still work.");
      return;
    }
    S.map = map;
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new lib.ScaleControl({ maxWidth: 100, unit: "metric" }), "bottom-right");
    // Hidden from the start on a globe page until the load decides (syncScaleBar).
    const scaleEl = map.getContainer().querySelector(".maplibregl-ctrl-scale");
    if (scaleEl && S.mapMode === "globe") scaleEl.hidden = true;
    map.getCanvas().setAttribute("aria-label", MAP_LABEL);
    map.on("error", (e) => {
      win.console.warn("tsunami map:", e && e.error ? e.error.message : e);
      // A tile of an archive failed. The archive itself was read before its source was
      // added (openArchive), so one tile's error is ignored: the next move asks for it
      // again. Only repeated errors (lib/buildings.js tileErrorStep) switch the layer off,
      // as "could not be loaded"; the rest of the map is unaffected.
      if (e && e.sourceId === BUILDINGS_SOURCE && S.layers.buildings) {
        const step = tileErrorStep(S.bldTileErrors, Date.now());
        S.bldTileErrors = step.times;
        if (step.fail) failBuildings(step.fail);
      }
      // The same for Washington's zone archive: Washington is drawn from the GeoJSON again.
      if (e && e.sourceId === HAZARD_TILE_SOURCE) {
        const step = tileErrorStep(S.hazardTileErrors, Date.now());
        S.hazardTileErrors = step.times;
        if (step.fail) failHazardTiles(step.fail);
      }
    });
    if (S.globeOffered) {
      // A lost GL context or a failed projection change while the globe is on: the map
      // is rebuilt flat and the page says so (lib/globeview.js mapModeStep).
      map.on("webglcontextlost", () => onGlobeTrouble("contextlost"));
      // DOM marks and popups on the far side of the globe are hidden as it turns.
      map.on("move", syncGlobeSide);
    }
    map.on("load", () => {
      if (S.destroyed) return;
      addLayers();
      S.mapReady = true;
      elMapLoading.classList.add("hidden");
      if (S.globeOffered) applyMapMode();
      if (resume) map.jumpTo(resume);
      syncScaleBar();
      measureFree();
      applyViewLimit();
      syncPadding();
      updateMapData();
      if (!S.fitted || reframe) openingView(false);
    });
    bindPointer();
    bindCross();
    map.on("click", onMapClick);
    map.on("dblclick", () => { if (S.clickTimer) { win.clearTimeout(S.clickTimer); S.clickTimer = null; } });
    // Once the reader has moved the map, the page never moves it again unless asked, and
    // the tap message ("Nearest Tribal location to where you touched ...") goes: it no
    // longer points at anything. The page's own moves (the tap frame, a nudge) carry no
    // originalEvent, so they keep it.
    map.on("movestart", (e) => {
      if (!e || !e.originalEvent) return;
      S.moved = true;
      if (S.tapText || S.mapNote) { S.tapText = null; S.mapNote = null; renderFindMsg(); }
    });
    map.on("moveend", () => { syncTilt(); updateEpiCue(); syncResetState(); if (S.globeOffered) { syncCurvedKey(); syncScaleBar(); } });
    map.on("mousemove", onMapHover);
    map.on("resize", onMapResize);
    elMap.addEventListener("mouseleave", () => { if (!S.cross && S.hoverFrom === "pointer") setHover(null, null); }, { signal: S.mapAbort.signal });
  }

  // ---- the globe (lib/globeview.js; only while it is offered) ---------------------------

  // The globe's rules taken in: G, and its controller GC, checked against this page.
  // False (and neither kept) when the controller lacks a name this page calls.
  function adoptGlobe(mod) {
    G = mod;
    GC = makeGlobeController();
    const gone = missingNames(GC, GLOBE_CONTROLLER_NEEDS);
    if (!gone.length) return true;
    win.console.warn("tsunami map: the globe controller does not match this page (no " + gone.join(", ") + ")");
    G = null;
    GC = null;
    return false;
  }

  // The globe's rules arriving after the map started flat (?map=flat, or the wait ran
  // out): the map stays flat and the switch appears (not pressed), for the reader to use.
  // The control column grows on the desktop, so the free area is measured again.
  function globeArrived(mod) {
    if (S.destroyed || G || !S.globeOffered || S.mapMode !== "flat") return;
    if (!adoptGlobe(mod)) { S.globeOffered = false; return; }
    if (globeBtn) { globeBtn.setAttribute("aria-pressed", "false"); globeBtn.hidden = false; }
    onMapResize();
  }

  // The switch, the fallback rebuild and the far side run in lib/globeview.js
  // globeController (tested there with a fake map), on this page's parts.
  function makeGlobeController() {
    return G.globeController({
      S, win, doc, elMap, globeBtn,
      mapSize: () => ({ w: elMap.clientWidth, h: elMap.clientHeight }),
      camNow, startMap, closePopup,
      hideMapChrome: () => { for (const el of [elReadout, elEpiCue, elEdgePointer, elCross]) el.hidden = true; },
      showNote: showMapNote,
      clearNote: () => { if (S.mapNote) { S.mapNote = null; renderFindMsg(); } },
      say: (text) => { S.lastSaid = ""; sayMap(text); },
      applyViewLimit: () => applyViewLimit(),
      openingView, updateEpiCue, syncResetState,
      renderLegend: () => renderLegend(),
      placeEpiPlate
    });
  }

  // A note about the globe (it stopped, or could not start), shown in the find line on
  // the map and said once in the map's live region (the shown copy is aria-hidden, so it
  // is not said twice). It stays until the reader moves the map or presses the switch.
  function showMapNote(text) {
    S.mapNote = text;
    renderFindMsg();
    S.lastSaid = "";
    sayMap(text);
  }

  // Curved now: the globe is on and the map is below G.FLAT_FROM_ZOOM, 9 (the step projection).
  function curvedNow() {
    return !!GC && GC.curvedNow();
  }

  // The globe's projector for the camera on screen; null unless curved (every caller
  // asks only while curvedNow(), which holds only with a controller).
  function projNow() {
    return curvedNow() ? GC.projNow() : null;
  }

  // Where a point is on screen now: { x, y, visible }. Flat: lib/mapview.js project on
  // the world copy nearest the camera (always visible). Curved: the globe's projector
  // (visible false on the far side).
  function screenAt() {
    if (!curvedNow()) {
      const cam = camNow();
      const size = { w: elMap.clientWidth, h: elMap.clientHeight };
      return (ll) => Object.assign(project(cam, size, ll), { visible: true });
    }
    const P = projNow();
    return (ll) => P.project(ll);
  }

  // Which maths frames a view (lib/globeview.js frameMaths): the flat frame on the flat
  // map, and in globe mode when it lands at G.FLAT_FROM_ZOOM or closer; else the globe's search.
  function globeMaths(flatZoom) {
    return !!G && G.frameMaths(S.mapMode === "globe", typeof flatZoom === "number" ? flatZoom : null) === "globe";
  }

  // A globe frame as the page moves to it: below G.FLAT_FROM_ZOOM { center, zoom, padding }
  // (the centre at the padding's middle); from it the map is mercator, so the frame
  // takes the flat form (the map-box centre, moved with cameraWithPadding).
  function pageCamera(cam, size) {
    if (!cam || !cam.padding || cam.zoom < G.FLAT_FROM_ZOOM) return cam;
    return { center: G.mercatorProjector(cam, size).unproject({ x: size.w / 2, y: size.h / 2 }).lngLat, zoom: cam.zoom };
  }

  // lib/mapview.js frameCamera, or its globe twin while curved.
  function framePoints(points, M, o) {
    const flat = frameCamera(points, M.size, M.free, o);
    if (!globeMaths(flat ? flat.zoom : null)) return flat;
    return pageCamera(G.globeFrame(points, M.size, M.free, Object.assign({ padding: M.free.safe }, o)), M.size) || flat;
  }

  // lib/mapview.js placesFrame, or its globe twin (memoised: syncResetState asks on every
  // moveend, and the globe's search costs more than the flat sum). Framed from the places
  // (and the epicentre's rule) only: the alert zones are read on their own and later, so a
  // frame that held them would depend on which arrived first (G3b round 4).
  function placesFrameNow(places, epi, size, free) {
    const flat = placesFrame(places, epi, size, free, { domain: S.domain });
    if (!globeMaths(flat.camera ? flat.camera.zoom : null)) return flat;
    const key = JSON.stringify([size, free.insets, free.safe, free.partial, epi, S.domain, places.map((v) => v.id)]);
    const memo = S.globeFitMemo;
    if (memo && memo.key === key && memo.views === S.views) return memo.value;
    const g = G.globePlacesFrame(places, epi, size, free, { domain: S.domain, padding: free.safe });
    const value = g.camera ? Object.assign(g, { camera: pageCamera(g.camera, size) }) : flat;
    S.globeFitMemo = { key, views: S.views, value };
    return value;
  }

  // The scale bar only where one scale holds: hidden while the map is curved below
  // SCALE_CURVED_FROM_ZOOM (a single bar is wrong across the sphere at the basin
  // zooms, and at the opening view it sat over an official zone); shown from that
  // zoom on the sphere (the visible face is small enough that one bar is true within
  // about 1 percent, and it is where the official zone polygons appear), at
  // G.FLAT_FROM_ZOOM and on the flat map. Phones never show it (tsunami.css). The
  // hidden attribute takes it out of the accessibility tree too. MapLibre's control
  // keeps measuring on every move while hidden.
  function syncScaleBar() {
    if (!S.map) return;
    const el = S.map.getContainer().querySelector(".maplibregl-ctrl-scale");
    const hide = curvedNow() && S.map.getZoom() < SCALE_CURVED_FROM_ZOOM;
    if (el && el.hidden !== hide) el.hidden = hide;
  }

  // The globe controller's parts as this page calls them (no-ops without the globe).
  // applyMapMode's true without a controller means "nothing to change": with no
  // controller the map is flat, mercator from its start, and no caller needs more (the
  // one caller, the map's load, asks only while the globe is offered and ignores it).
  function applyMapMode() { return GC ? GC.applyMode() : true; }
  function toggleGlobe() { if (GC) GC.toggle(); }
  function onGlobeTrouble(type) { if (GC) GC.trouble(type); }
  function syncGlobeSide() { if (GC) GC.syncSide(); }
  function syncCurvedKey() { if (GC) GC.syncCurvedKey(); }

  // ---- layers ---------------------------------------------------------------------------

  // Hour lines at basin zoom; every 15 minutes from the coast band. `k` scales
  // every output (FADE when the model marks are faint; the wave-front line itself
  // takes the faint colours instead, paintFrontWidths).
  const isHour = ["==", ["%", ["get", "minutes"], 60], 0];
  const isoOpacity = (k) => ["interpolate", ["linear"], ["zoom"], 4.4, ["case", isHour, 0.5 * k, 0], 5.4, ["case", isHour, 0.5 * k, 0.28 * k]];

  function addLayers() {
    const map = S.map;
    const src = (id, extra) => map.addSource(id, Object.assign({ type: "geojson", data: EMPTY_FC }, extra || {}));
    // "iso-str": the red line in pieces weighted by the official level ahead
    // (lib/frontstrength.js), or the plain lines when the weight is not shown.
    ["land", "hazard", "czones", "areas", "iso", "iso-str", "quake", "me"].forEach((id) => src(id));
    // Promoted ids: the hover feature-state and the selected filter survive every setData.
    src("sites", { promoteId: "site_id" });
    src("gauges", { promoteId: "station_id" });

    // Land in its own grey with no outline: the coast is the fill edge, and the 180
    // degree cut in the land layer no longer draws a line across Chukotka.
    // The outer edge of the model lines (lib/mapview.js domainOutline), under the land so
    // it shows at sea only; solid, on a dark casing. The depth tile layers go under it
    // (updateBathymetry). Bottom to top: depth-*, domain-edge-case, domain-edge, land-fill.
    src("domain-edge");
    map.addLayer({ id: "domain-edge-case", type: "line", source: "domain-edge", paint: { "line-color": C.base, "line-width": 3, "line-opacity": 0.7 } });
    map.addLayer({ id: "domain-edge", type: "line", source: "domain-edge", paint: { "line-color": C.inkFaint, "line-width": 1, "line-opacity": 1 } });
    map.addLayer({ id: "land-fill", type: "fill", source: "land", paint: { "fill-color": C.land, "fill-antialias": true } });
    // Official hazard zones (off until the reader turns them on): ink, dashed. Never a
    // level colour; the scenario label stays on the map while they are shown.
    map.addLayer({ id: "hazard-fill", type: "fill", source: "hazard", layout: { visibility: "none" }, paint: { "fill-color": C.hazard, "fill-opacity": 0.12 } });
    map.addLayer({ id: "hazard-line", type: "line", source: "hazard", layout: { visibility: "none" }, paint: { "line-color": C.hazard, "line-width": 1.2, "line-dasharray": [3, 2] } });
    // NWS coastal alert zones, as the official zone outlines, each in its NWS
    // hazard map colour (lib/ui.js NWS_COASTAL). A warning zone is outlined thicker.
    const czWarn = ["==", ["get", "kind"], "warning"];
    const czColour = ["coalesce", ["get", "color"], C.coastal];
    map.addLayer({ id: "czone-fill", type: "fill", source: "czones", paint: { "fill-color": czColour, "fill-opacity": ["case", czWarn, 0.28, 0.2] } });
    map.addLayer({ id: "czone-line", type: "line", source: "czones", layout: { "line-join": "round" },
      paint: { "line-color": czColour, "line-width": ["case", czWarn, 2, 1.5] } });
    // Tribal lands from the coast band; below it they are specks beside the marks.
    const isArea = ["match", ["geometry-type"], ["Polygon", "MultiPolygon"], true, false];
    map.addLayer({ id: "areas-fill", type: "fill", source: "areas", minzoom: 6, filter: isArea, paint: { "fill-color": C.ink, "fill-opacity": 0.05 } });
    map.addLayer({ id: "areas-line", type: "line", source: "areas", minzoom: 6, filter: isArea, paint: { "line-color": C.ink, "line-width": 0.75, "line-opacity": 0.45 } });

    const none = ["==", ["get", "minutes"], -1];
    map.addLayer({ id: "iso-context", type: "line", source: "iso", filter: ["==", ["get", "major"], true],
      paint: { "line-color": C.inkFaint, "line-width": ["case", isHour, 1, 0.6], "line-opacity": isoOpacity(1) } });
    map.addLayer({ id: "iso-passed", type: "line", source: "iso", filter: none, paint: { "line-color": C.inkFaint, "line-width": 0.9, "line-opacity": isoOpacity(1) } });
    map.addLayer({ id: "iso-now", type: "line", source: "iso", filter: none, paint: { "line-color": C.ink, "line-width": 1.8, "line-dasharray": [2, 2] } });
    // Coastal alert rings sit under the front, so the wave stays the loudest line.
    const coarse = coarsePointer();
    for (const spec of markLayers({ C, coarse, part: "under" })) map.addLayer(spec);
    // The wave-front line and its casing: colour, width and dash by piece class
    // (paintFrontWidths, lib/frontstrength.js FRONT_COLOURS and FRONT_WIDTHS); until the
    // first paint, the fallback's colour at the phone's class-1 width. The sort key keeps a
    // weaker piece from being drawn over a stronger one where they meet (no class: 0).
    map.addLayer({ id: "iso-front-case", type: "line", source: "iso-str", filter: none,
      layout: { "line-join": "round", "line-sort-key": ["coalesce", ["get", "cls"], 0] },
      paint: { "line-color": FRONT_COLOURS.casing, "line-width": FRONT_WIDTHS.phone[1] + FRONT_WIDTHS.caseAdd, "line-opacity": FRONT_COLOURS.casingOpacity } });
    map.addLayer({ id: "iso-front", type: "line", source: "iso-str", filter: none,
      layout: { "line-join": "round", "line-sort-key": ["coalesce", ["get", "cls"], 0] },
      paint: { "line-color": FRONT_COLOURS.fallback, "line-width": FRONT_WIDTHS.phone[1] } });

    // Candidate rupture patches: ink and dashed, not magenta. The epicentre is its marker
    // (updateEpicentreLabel), an ink cross.
    const patch = ["==", ["get", "kind"], "rupture_patch"];
    map.addLayer({ id: "rupture-fill", type: "fill", source: "quake", filter: patch, paint: { "fill-color": C.ink, "fill-opacity": 0.08 } });
    map.addLayer({ id: "rupture-line", type: "line", source: "quake", filter: patch, paint: { "line-color": C.grain, "line-width": 1, "line-dasharray": [2, 2] } });

    // Gauges, places, hover and selection: circle layers only (lib/marks.js).
    for (const spec of markLayers({ C, coarse, part: "over", selectedId: S.selectedId })) map.addLayer(spec);

    // The reader's own position, drawn only after they ask for it.
    map.addLayer({ id: "me-halo", type: "circle", source: "me", paint: { "circle-radius": 13, "circle-color": "rgba(255,255,255,0.18)", "circle-stroke-color": C.white, "circle-stroke-width": 1.5 } });
    map.addLayer({ id: "me-dot", type: "circle", source: "me", paint: { "circle-radius": 5.5, "circle-color": "#3B82F6", "circle-stroke-color": C.white, "circle-stroke-width": 2 } });
  }

  // The wave-front line's colour, width and dash: by piece class when the strength is
  // shown, else the class-1 colour dashed at the class-1 width; the faint colours, opaque,
  // while the model marks are faint (the line's opacity is never set). The set (phone or
  // desk) follows the map's own width, never the rail or the text size. Painted only when
  // the result, the set or the fade changed; returns whether it painted.
  function paintFrontWidths() {
    if (!S.mapReady) return false;
    const set = frontWidthSet(elMap.clientWidth);
    const prev = S.frontPainted;
    if (prev && prev[0] === S.front && prev[1] === set && prev[2] === S.fade.faint) return false;
    S.frontPainted = [S.front, set, S.fade.faint];
    const w = frontWidths(S.front, set);
    const c = frontColours(S.front, S.fade.faint);
    S.map.setPaintProperty("iso-front", "line-width", w.line);
    S.map.setPaintProperty("iso-front", "line-color", c.line);
    S.map.setPaintProperty("iso-front", "line-dasharray", c.dash);
    S.map.setPaintProperty("iso-front-case", "line-width", w.casing);
    return true;
  }

  function updateMapData() {
    if (!S.mapReady) return;
    const map = S.map;
    const d = S.data;
    // A source is sent to MapLibre again only when what it is built from changed (by
    // identity): land, hazard zones and Tribal lands are large and arrive once; the place
    // and gauge marks are rebuilt only when the views, the coastal index or the stations
    // are new objects (a refresh makes new ones; a call for anything else does not).
    const set = (id, keys, build) => {
      const prev = S.setFor[id];
      if (prev && prev.length === keys.length && prev.every((k, i) => k === keys[i])) return;
      S.setFor[id] = keys;
      const fc = build();
      const s = map.getSource(id);
      if (s) s.setData(fc && Array.isArray(fc.features) ? fc : EMPTY_FC);
    };
    set("land", [d.land], () => d.land);
    set("hazard", [d.hazard_zones], () => d.hazard_zones);
    set("czones", [S.czones.fc], () => S.czones.fc);
    set("areas", [d.site_areas], () => d.site_areas);
    set("iso", [d.isochrones], () => d.isochrones);
    set("iso-str", [S.front], () => S.front.pieces);
    paintFrontWidths();
    set("quake", [d.source], () => d.source);
    set("sites", [S.views, S.ringIndex], () => markFeatures(S.views, S.ringIndex));
    set("gauges", [S.stations], () => gaugeFeatures(S.stations));
    // The fade, outside the identity cache: a payload that came before the map
    // was ready is painted here when it is. The front line itself takes the faint
    // colours instead (paintFrontWidths above), so its steps stay apart; its casing fades.
    if (S.fadePainted !== S.fade.faint) {
      const faint = S.fade.faint;
      const k = faint ? FADE : 1;
      map.setPaintProperty("iso-front-case", "line-opacity", FRONT_COLOURS.casingOpacity * k);
      map.setPaintProperty("iso-context", "line-opacity", isoOpacity(k));
      map.setPaintProperty("iso-passed", "line-opacity", isoOpacity(k));
      map.setPaintProperty("iso-now", "line-opacity", k);
      map.setPaintProperty("mk-model", "circle-stroke-opacity", faint ? MODEL_RING_OPACITY.faint : MODEL_RING_OPACITY.full);
      map.setPaintProperty("mk-model-gap", "circle-opacity", faint ? MODEL_GAP_OPACITY.faint : MODEL_GAP_OPACITY.full);
      map.setPaintProperty("domain-edge-case", "line-opacity", 0.7 * k);
      map.setPaintProperty("domain-edge", "line-opacity", k);
      S.fadePainted = faint;
    }
    S.propsById = new Map(((d.sites && d.sites.features) || []).map((f) => [f && f.properties ? f.properties.site_id : null, (f && f.properties) || {}]));
    S.stationById = new Map(S.stations.map((s) => [String(s.id), s]));
    S.qualifiers = nameQualifiers(S.views);
    // The modelled area (every isochrone vertex) for the view limit, once per payload.
    if (S.domainFor !== (d.isochrones || null)) {
      S.domainFor = d.isochrones || null;
      const bounds = d.isochrones ? bounds360(collectionPoints(d.isochrones)) : null;
      const from = S.domainFrom;
      S.domain = bounds || FALLBACK_DOMAIN;
      S.domainFrom = d.isochrones && bounds ? "lines" : "fallback";
      // A slow load: the opening view on screen was framed on the fallback box. It is
      // framed again with the lines' own box, as a fast load frames it (lib/mapview.js
      // refitOnLines: first load only, same earthquake, the reader has not moved the map).
      // Asked before the new view limit, whose centre clamp can move the camera.
      const refit = refitOnLines({ firstLoad: S.loading, moved: S.moved, moving: map.isMoving(), framedOn: S.appliedOn,
        domainFrom: S.domainFrom, event: eventIdOf(d.state), cam: camNow(), applied: S.applied });
      applyViewLimit();
      if (refit) openingView(false);
      syncResetState();
      if (S.domainFrom !== from) renderLegend();
    }
    // The basemap's "view" box arriving (or changing) after the lines: the limit again.
    if (JSON.stringify(viewLimitBox(d.basemap, S.domain)) !== S.limitKey) applyViewLimit();
    // The edge is drawn only from the lines (outside it there are none).
    set("domain-edge", [S.domain, S.domainFrom], () => (S.domainFrom === "lines" ? domainOutline(S.domain) : EMPTY_FC));
    updateMe();
    updateBathymetry();
    updateBuildings();
    updateHazardTiles();
    updateEpicentreLabel();
    updateMapVisibility();
    updateMapTime();
    updateMapSelection(null);
    // The opening view once, with the first places, unless the reader has already moved
    // the map. A refresh never moves it.
    if (!S.fitted && S.views.length) {
      S.fitted = true;
      if (!S.moved && (!S.applied || frameState(camNow(), S.applied))) openingView(false);
    }
    // A refresh changes words in place: a read-out on screen follows the new data, and
    // is not announced again (the subject did not change).
    refreshReadout();
    updateEpiCue();
  }

  // True when a path resolves to the host this page came from.
  function ownHost(url) {
    try {
      return new URL(url, doc.baseURI).origin === new URL(doc.baseURI).origin;
    } catch (err) {
      return false;
    }
  }

  // The shaded sea-floor depth: one raster tile source and layer per entry of the
  // basemap's "depth" list (lib/marks.js depthLayerSpecs), each under the domain edge,
  // so under the land fill and every mark. Tiles only from this page's own host; none
  // with preloaded data (a page that asks for nothing). No list, or an empty one (a
  // basemap from before the tiles has "bathymetry": [] only): nothing drawn.
  function updateBathymetry() {
    const map = S.map;
    const resolve = (tiles) => {
      const rel = relativeToBase(opts.apiBase, tiles);
      return ownHost(rel) ? tileTemplateUrl(opts.apiBase, tiles, doc.baseURI) : null;
    };
    const specs = opts.data ? [] : depthLayerSpecs(S.data.basemap, resolve, { reducedMotion });
    const key = JSON.stringify(specs.map((s) => s.source));
    if (key === S.depthKey) return;
    S.depthKey = key;
    for (const id of S.depthIds) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
    S.depthIds = [];
    // In list order, each one under the domain edge: the first drawn lowest.
    for (const s of specs) {
      map.addSource(s.id, s.source);
      map.addLayer(s.layer, "domain-edge-case");
      S.depthIds.push(s.id);
    }
    renderLegend();
  }

  // Building outlines (lib/buildings.js): the archive source and its layers, added the
  // first time the reader turns the outlines on. The archive must be on the page's own
  // host; the vendored reader is loaded then, not before. Layers go under the Tribal
  // land outlines ("areas-fill"), above the hazard and coastal zone fills, under the
  // wave and the marks. Any failure leaves the rest of the map as it is; only a browser
  // that cannot read archives is told "in this browser" (ARCHIVE_BROWSER); anything else
  // is ARCHIVE_LOAD, and the switch, turned on again, tries again.
  async function updateBuildings() {
    if (!S.mapReady || !S.layers.buildings || S.buildingsAdding) return;
    // On again after the archive could not be loaded: try again from the start.
    if (S.buildingsFailed === ARCHIVE_LOAD) S.buildingsFailed = false;
    if (S.buildingsFailed) return;
    const index = buildingsIndex();
    if (!buildingsReady(index) || S.map.getSource(BUILDINGS_SOURCE)) return;
    const rel = relativeToBase(opts.apiBase, index.tiles.url);
    if (!ownHost(rel)) { failBuildings(ARCHIVE_LOAD); return; }
    if (!canReadArchives(win)) { failBuildings(ARCHIVE_BROWSER); return; }
    S.buildingsAdding = true;
    // The map this add is for: a flat rebuild (lib/globeview.js globeController) starts a
    // new one, and this add then gives up and leaves the flag to the new map's own add.
    const gen = S.mapGen;
    S.bldTileErrors = [];
    let why = ARCHIVE_LOAD;
    try {
      const mod = await loadArchiveReader();
      if (S.destroyed || !S.mapReady || gen !== S.mapGen) return;
      why = ARCHIVE_BROWSER;
      registerArchiveReader(S.lib, mod);
      why = ARCHIVE_LOAD;
      const url = new URL(rel, doc.baseURI).href;
      await openArchive(mod, url);
      if (S.destroyed || !S.mapReady || gen !== S.mapGen) return;
      const map = S.map;
      if (!map.getSource(BUILDINGS_SOURCE)) {
        map.addSource(BUILDINGS_SOURCE, buildingsSourceSpec(index, url));
        for (const spec of buildingLayerSpecs(index)) map.addLayer(spec, "areas-fill");
      }
    } catch (err) {
      if (!S.destroyed && gen === S.mapGen) failBuildings(why);
      return;
    } finally {
      if (gen === S.mapGen) S.buildingsAdding = false;
    }
    updateMapVisibility();
  }

  // Read an archive's header and root directory (one range request) before its source
  // is added, so an archive that cannot be read fails at once, as a whole; the map's
  // reader then uses this copy. A later try opens a fresh copy (a failed read is kept).
  async function openArchive(mod, url) {
    const protocol = archiveProtocol(S.lib);
    if (!protocol || typeof mod.PMTiles !== "function") throw new Error("the tile archive reader did not load");
    const archive = new mod.PMTiles(url);
    await archive.getHeader();
    protocol.add(archive);
  }

  // The outlines go off; the switch says why (lib/buildings.js buildingsToggleText).
  // `why`: ARCHIVE_BROWSER only when this browser cannot read the archive.
  function failBuildings(why) {
    S.buildingsFailed = why === ARCHIVE_BROWSER ? ARCHIVE_BROWSER : ARCHIVE_LOAD;
    S.layers.buildings = false;
    S.bldTileErrors = [];
    // The next try adds the source again, from a fresh copy of the archive.
    dropBuildings();
    updateMapVisibility();
    renderLegend();
  }

  function dropBuildings() {
    const map = S.map;
    if (!map) return;
    try {
      for (const id of BUILDINGS_LAYERS) if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(BUILDINGS_SOURCE)) map.removeSource(BUILDINGS_SOURCE);
    } catch (err) { /* the map is gone */ }
  }

  // The 3D view of the outlines ("Show heights from the source in 3D", owner Q4 (b)): the map
  // tilts and only outlines with a reported height are raised; the rest stay flat. It is
  // offered only while the outlines are on, loaded and drawn (their zoom and closer).
  // Every frame of lib/mapview.js (Reset, Basin, the opening view, the epicentre cue)
  // assumes a flat map, so the view ends, at pitch 0, before any of them is used and
  // whenever the outlines go off or the reader zooms out past them.
  function tiltAvailable() {
    if (!S.mapReady || !S.layers.buildings || S.buildingsFailed) return false;
    const index = buildingsIndex();
    return buildingsReady(index) && S.map.getZoom() >= buildingsMinZoom(index) - 0.01;
  }

  function setTilt(on) {
    if (!S.mapReady) return;
    S.tilted = !!on && tiltAvailable();
    updateMapVisibility();
    if (S.tilted) {
      if (reducedMotion) S.map.jumpTo({ pitch: BUILDINGS_TILT_PITCH });
      else S.map.easeTo({ pitch: BUILDINGS_TILT_PITCH, duration: 500 });
    } else {
      flatten(reducedMotion);
    }
    renderLegend();
  }

  // Pitch 0. `jump`: at once (the outlines went off, or the reader zoomed out past them).
  function flatten(jump) {
    if (!S.mapReady || S.map.getPitch() === 0) return;
    if (jump) S.map.jumpTo({ pitch: 0 });
    else S.map.easeTo({ pitch: 0, duration: 400 });
  }

  // After every move: zoomed out past the outlines, the 3D view ends; the switch is
  // drawn again when it becomes usable or not.
  function syncTilt() {
    if (!S.mapReady) return;
    if (S.tilted && !tiltAvailable()) {
      S.tilted = false;
      updateMapVisibility();
      flatten(true);
      renderLegend();
    } else if (tiltAvailable() !== S.tiltCan) {
      renderLegend();
    }
  }

  // Washington's official hazard zones at full resolution (lib/hazardtiles.js): from zoom
  // 13 drawn from the archive the build made of the published polygons, below 13 from the
  // simplified GeoJSON ("hazard-wa-lo-*"); other states from the GeoJSON at every zoom.
  // Added the first time the reader turns the zones on, only when the payload names an
  // archive on the page's own host, and never with preloaded data (no request then). The
  // GeoJSON layers are narrowed to the other states only once the archive layers are in;
  // any failure leaves them as they are, so Washington is still drawn.
  async function updateHazardTiles() {
    if (!S.mapReady || S.hazardTilesAdding) return;
    // Zones turned off after the archive could not be loaded: the next turn on tries again.
    if (!S.layers.hazard && S.hazardTilesFailed === ARCHIVE_LOAD) S.hazardTilesFailed = false;
    if (S.hazardTilesFailed) return;
    const fc = S.data.hazard_zones;
    const ready = !opts.data && hazardTilesReady(fc);
    // A newer payload that no longer names the archive: Washington from the GeoJSON again.
    if (!ready && S.map.getSource(HAZARD_TILE_SOURCE)) { dropHazardTiles(); return; }
    if (!S.layers.hazard || !ready || S.map.getSource(HAZARD_TILE_SOURCE)) return;
    const tiles = hazardTiles(fc);
    const rel = relativeToBase(opts.apiBase, tiles.url);
    if (!ownHost(rel)) { S.hazardTilesFailed = ARCHIVE_LOAD; return; }
    if (!canReadArchives(win)) { S.hazardTilesFailed = ARCHIVE_BROWSER; return; }
    S.hazardTilesAdding = true;
    // The map this add is for: a flat rebuild (lib/globeview.js globeController) starts a
    // new one, and this add then gives up and leaves the flag to the new map's own add.
    const gen = S.mapGen;
    S.hazardTileErrors = [];
    let why = ARCHIVE_LOAD;
    try {
      const mod = await loadArchiveReader();
      if (S.destroyed || !S.mapReady || gen !== S.mapGen) return;
      why = ARCHIVE_BROWSER;
      registerArchiveReader(S.lib, mod);
      why = ARCHIVE_LOAD;
      const url = new URL(rel, doc.baseURI).href;
      await openArchive(mod, url);
      if (S.destroyed || !S.mapReady || gen !== S.mapGen) return;
      const map = S.map;
      if (!map.getSource(HAZARD_TILE_SOURCE)) {
        map.addSource(HAZARD_TILE_SOURCE, hazardTileSourceSpec(tiles, url));
        for (const spec of hazardTileLayerSpecs(tiles, C)) map.addLayer(spec, "czone-fill");
        for (const spec of hazardLoLayerSpecs(tiles, C)) map.addLayer(spec, "czone-fill");
        map.setFilter("hazard-fill", HAZARD_SPLIT.gj);
        map.setFilter("hazard-line", HAZARD_SPLIT.gj);
      }
    } catch (err) {
      if (!S.destroyed && gen === S.mapGen) failHazardTiles(why);
      return;
    } finally {
      if (gen === S.mapGen) S.hazardTilesAdding = false;
    }
    updateMapVisibility();
  }

  // Take the archive layers out and give Washington back to the GeoJSON layers.
  function dropHazardTiles() {
    const map = S.map;
    if (!map) return;
    for (const id of HAZARD_TILE_LAYERS.concat(HAZARD_LO_LAYERS)) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(HAZARD_TILE_SOURCE)) map.removeSource(HAZARD_TILE_SOURCE);
    for (const id of ["hazard-fill", "hazard-line"]) if (map.getLayer(id)) map.setFilter(id, null);
  }

  // `why`: ARCHIVE_BROWSER when this browser cannot read the archive, else ARCHIVE_LOAD.
  function failHazardTiles(why) {
    if (S.hazardTilesFailed) return;
    S.hazardTilesFailed = why === ARCHIVE_BROWSER ? ARCHIVE_BROWSER : ARCHIVE_LOAD;
    S.hazardTileErrors = [];
    try { dropHazardTiles(); } catch (err) { /* the map is gone */ }
  }

  // The epicentre: an ink cross (A-calm s4, A1's .tsu-epi) in three sizes by the
  // record's magnitude (lib/plate.js crossSize), and its name plate (.tsu-epi-label) at
  // every width: "M 7.4" on phones, today's "M 7.4 (mww), origin 03:07 UTC" from 48rem,
  // both with ", no model lines" when the model did not run. Two markers, pointer-events
  // none: the pick finds the epicentre by its position. The plate's Marker is made once
  // per event with anchor "center" (a Marker's anchor is fixed when it is made);
  // placeEpiPlate moves it with setOffset. A refresh with the same event changes nothing.
  function updateEpicentreLabel() {
    const state = S.data.state || null;
    const ev = eventView(state);
    const raw = state && state.event ? state.event.magnitude : null;
    const words = ev && ev.lon !== null && ev.lat !== null ? plateWords(ev, { modelled: !noModelView(state) }) : null;
    const key = words ? [ev.lon, ev.lat, crossSize(raw), words.short, words.long].join("|") : "";
    if (key === S.epiKey) return;
    S.epiKey = key;
    if (S.epiMarker) { S.epiMarker.remove(); S.epiMarker = null; }
    if (S.epiLabelMarker) { S.epiLabelMarker.remove(); S.epiLabelMarker = null; }
    S.epiSize = "nr";
    if (!key) return;
    S.epiSize = crossSize(raw);
    const cross = h("div", { class: "tsu-epi", "aria-hidden": "true", "data-size": S.epiSize });
    const label = h("div", { class: "tsu-epi-label", "aria-hidden": "true" },
      h("span", { class: "tsu-epi-short" }, words.short),
      h("span", { class: "tsu-epi-long" }, words.long));
    S.epiMarker = new S.lib.Marker({ element: cross, anchor: "center" }).setLngLat([ev.lon, ev.lat]).addTo(S.map);
    S.epiLabelMarker = new S.lib.Marker({ element: label, anchor: "center" }).setLngLat([ev.lon, ev.lat]).addTo(S.map);
    cross.removeAttribute("tabindex");
    label.removeAttribute("tabindex");
    // On the globe a new cross on the far side is hidden at once.
    if (S.globeOffered) { S.epiFar = false; syncGlobeSide(); }
  }

  // The plate's side and its one visibility writer (BUILD_CONTRACT 4, challenge S3).
  // Shown only while no edge cue names the earthquake (S.epiCueOn), the cross is on the
  // map, and lib/plate.js plateSide finds a side inside the free area that covers no
  // place at watch or higher and not the selected place. Otherwise hidden. Called from
  // updateEpiCue (moves, resizes, new data) and when the selection changes; never on
  // the clock's tick.
  function placeEpiPlate() {
    const marker = S.epiLabelMarker;
    if (!marker) return;
    const el = marker.getElement();
    let side = null;
    const ev = S.mapReady && !S.epiCueOn ? eventView(S.data.state || null) : null;
    if (ev && ev.lon !== null && ev.lat !== null) {
      const free = S.free || measureFree().free;
      const size = { w: elMap.clientWidth, h: elMap.clientHeight };
      const cam = camNow();
      // On the globe the hemisphere test first: no plate for a far-side epicentre.
      const at = screenAt();
      const p = at([ev.lon, ev.lat]);
      const onMap = p.visible && p.x >= 0 && p.y >= 0 && p.x <= size.w && p.y <= size.h;
      // A place's mark reaches past its grain by its level disc and rings, and from
      // the coast band (MARK_ZOOM.rings) by its coastal, model and selected rings too
      // (lib/marks.js markReach: up to about R + 19, R + 28 when selected). Never
      // less than the grain plus 12 px, the room kept at the opening zooms.
      const coarse = coarsePointer();
      const floor = grainRadius(cam.zoom, coarse) + 12;
      const watch = levelRank("watch");
      const avoid = [];
      for (const v of S.views) {
        if (v.lon === null || v.lat === null) continue;
        // Watch, advisory, warning, and under evaluation (drawn as a level mark).
        const rank = v.displayLevel === "under_evaluation" ? watch : levelRank(v.displayLevel);
        if (v.id !== S.selectedId && (rank === null || rank < watch)) continue;
        const mp = markProps(v, S.ringIndex ? S.ringIndex.get(v.id) || null : null);
        const r = Math.max(floor, markReach(cam.zoom, coarse, mp, v.id === S.selectedId));
        const q = at([v.lon, v.lat]);
        if (q.visible && q.x >= -r && q.y >= -r && q.x <= size.w + r && q.y <= size.h + r) avoid.push({ x: q.x, y: q.y, r });
      }
      const box = { w: el.offsetWidth, h: el.offsetHeight };
      side = onMap && box.w > 0 ? plateSide(p, box, free.safeRect, avoid, plateGap(S.epiSize)) : null;
    }
    if (side) marker.setOffset(side.offset);
    el.style.visibility = side ? "" : "hidden";
  }

  function updateMapVisibility() {
    if (!S.mapReady) return;
    const map = S.map;
    const vis = (ids, on) => ids.forEach((id) => { if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none"); });
    vis(["areas-fill", "areas-line"], S.layers.areas);
    vis(["mk-gauge", "mk-gauge-dot", "mk-gauge-hover"], S.layers.gauges);
    vis(["iso-context", "iso-passed", "iso-now", "iso-front-case", "iso-front", "rupture-fill", "rupture-line", "domain-edge-case", "domain-edge"], S.layers.wavefront);
    vis(["hazard-fill", "hazard-line", "hazard-wa-lo-fill", "hazard-wa-lo-line", "hazard-wa-fill", "hazard-wa-line"], S.layers.hazard);
    // The 3D view ends with the outlines (switched off, failed or no longer loaded):
    // the map goes flat again (pitch 0).
    if (S.tilted && !tiltAvailable()) { S.tilted = false; flatten(true); }
    const bld = buildingLayerVisibility(S.layers.buildings, S.tilted);
    for (const id of Object.keys(bld)) vis([id], bld[id]);
    // Street-level zoom only while the outlines are shown; off, the camera goes back to 13.
    const maxZoom = S.layers.buildings && buildingsReady(buildingsIndex()) ? BUILDINGS_MAP_MAX_ZOOM : MAP_MAX_ZOOM;
    if (map.getMaxZoom() !== maxZoom) map.setMaxZoom(maxZoom);
  }

  // ---- the free area, the view limit and the camera --------------------------------------

  // What part of the map a reader can see, from the measured rectangles of the chrome on
  // it (mapOverlays()). A container whose children are separate islands (the phone's
  // edge column) carries data-tsu-overlay="children" and is measured child by child.
  function measureFree() {
    const mr = elMap.getBoundingClientRect();
    const size = { w: mr.width, h: mr.height };
    const rects = [];
    for (const el of mapOverlays()) {
      if (!el || el.hidden || !el.isConnected) continue;
      const parts = el.getAttribute("data-tsu-overlay") === "children" ? Array.from(el.children) : [el];
      for (const p of parts) {
        if (p.hidden) continue;
        const r = p.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        rects.push({ x: r.left - mr.left, y: r.top - mr.top, w: r.width, h: r.height });
      }
    }
    S.free = freeArea(size, rects);
    return { size, free: S.free };
  }

  // The map's padding is the free area, so flyTo, easeTo and getCenter work in the part
  // a reader can see. It changes without moving the view and never during a move.
  function syncPadding() {
    if (!S.mapReady || !S.free) return;
    const map = S.map;
    const ins = S.free.safe;
    const cur = map.getPadding();
    if (["top", "bottom", "left", "right"].every((k) => Math.abs((cur[k] || 0) - ins[k]) < 0.5)) return;
    if (map.isMoving()) {
      if (!S.padPending) { S.padPending = true; map.once("moveend", () => { S.padPending = false; measureFree(); syncPadding(); }); }
      return;
    }
    const w = elMap.clientWidth;
    const hgt = elMap.clientHeight;
    const c = map.unproject([ins.left + (w - ins.left - ins.right) / 2, ins.top + (hgt - ins.top - ins.bottom) / 2]);
    map.jumpTo({ center: c, padding: ins });
  }

  // The view limit (replaces setMaxBounds, which forced the phone's opening zoom): the
  // centre of the free area stays in the limit box, the basemap's "view" when it has one
  // (120 E to 70 W, 20 S to 72 N), else the modelled area (lib/mapview.js viewLimitBox).
  // The zoom floor still fits the modelled area, so the reader sees the whole ocean and
  // a little more: fitted on the wider box it would fall to 0.03 on a 390 px phone,
  // where the world is 523 px tall in an 844 px map. `cap` keeps the floor at or below
  // a view the page is about to show.
  function applyViewLimit(cap) {
    if (!S.mapReady) return;
    const map = S.map;
    S.limitBox = viewLimitBox(S.data.basemap, S.domain);
    S.limitKey = JSON.stringify(S.limitBox);
    const M = S.free ? { size: { w: elMap.clientWidth, h: elMap.clientHeight }, free: S.free } : measureFree();
    let floor = zoomFloor(S.domain, M.size, M.free.insets);
    if (typeof cap === "number") floor = Math.min(floor, cap);
    if (S.applied) floor = Math.min(floor, S.applied.zoom);
    // The globe: the floor is the zoom where the whole disc fits the safe rect, by the
    // centre's latitude (lib/globeview.js globeFloor, in the constraint below); the map's
    // own minZoom goes down to the lowest of them in the box (below 0 at 72 N on a phone).
    if (S.mapMode === "globe" && G) {
      const capZ = Math.min(typeof cap === "number" ? cap : Infinity, S.applied ? S.applied.zoom : Infinity);
      const rect = M.free.safeRect;
      S.globeFloorAt = (lat) => { const f = G.globeFloor(lat, M.size, rect); return f === null ? null : Math.min(f, capZ); };
      const low = G.lowestGlobeFloor(S.limitBox || S.domain, M.size, rect);
      floor = Math.max(-2, Math.min(low === null ? floor : low, capZ));
    }
    if (Math.abs(map.getMinZoom() - floor) > 0.01) map.setMinZoom(floor);
    if (!S.constrained) {
      S.constrained = true;
      // This replaces MapLibre's own constraint, so it clamps the zoom as well.
      map.setTransformConstrain((center, zoom) => {
        const z = Math.min(Math.max(zoom, map.getMinZoom()), map.getMaxZoom());
        // The globe: the centre in the same box (lib/globeview.js constrainView, pinned on
        // the real globe by the P4 harness) and the floor of its latitude.
        if (S.mapMode === "globe" && G) {
          const g = G.constrainView([center.lng, center.lat], z, { box: S.limitBox || S.domain, floor: S.globeFloorAt, minZoom: map.getMinZoom(), maxZoom: map.getMaxZoom() });
          return { center: new S.lib.LngLat(g.center[0], g.center[1]), zoom: g.zoom };
        }
        const c = clampCentre([center.lng, center.lat], S.limitBox || S.domain);
        // Flat map: after the box, the map's edges stay inside the world (no page-colour
        // band past 85 N or 85 S). Off while the projection is curved (the switch, in S).
        const lat = S.holdWorldEdge ? holdInsideWorld(c[1], z, map.getCanvas().clientHeight, map.getPadding()) : c[1];
        return { center: new S.lib.LngLat(c[0], lat), zoom: z };
      });
    }
  }

  // The camera { center, zoom } (map-box centre) shown now: the centre of the canvas as
  // drawn. When the stage changes size (the stack's red-line row arriving with the lines),
  // the canvas keeps its size until MapLibre's own resize; the box is already the new one.
  // While curved the camera is the map's own centre (the padding's middle) and zoom: the
  // globe's frames are made and kept in that form.
  function camNow() {
    if (curvedNow()) { const g = S.map.getCenter(); return { center: [g.lng, g.lat], zoom: S.map.getZoom() }; }
    const cv = S.map.getCanvas();
    const c = S.map.unproject([cv.clientWidth / 2, cv.clientHeight / 2]);
    return { center: [c.lng, c.lat], zoom: S.map.getZoom() };
  }

  // Move to a camera computed by lib/mapview.js, with the free area as the padding, or to
  // a globe frame (lib/globeview.js), which carries its padding (the same safe insets).
  // The move goes to pitch 0 and the 3D view ends.
  function moveCamera(cam, M, animate, duration) {
    const go = cam.padding ? { center: cam.center, zoom: cam.zoom, padding: Object.assign({}, cam.padding) } : cameraWithPadding(cam, M.size, M.free.safe);
    const o = { center: go.center, zoom: go.zoom, padding: go.padding, pitch: 0 };
    if (S.tilted) { S.tilted = false; updateMapVisibility(); renderLegend(); }
    if (animate && !reducedMotion) S.map.easeTo(Object.assign(o, { duration: duration || 600 }));
    else S.map.jumpTo(o);
  }

  // The earthquake's id as the record gives it (as applyData reads it), or null.
  function eventIdOf(state) {
    return state && state.event && state.event.event_id ? String(state.event.event_id) : null;
  }

  // The opening view (decision G): every place of the current filter in the free area;
  // the epicentre joins when that costs at most 0.5 zoom, else an edge cue names it.
  // At the first data, from Reset and from a region choice; never from a refresh.
  // Replaces fitRegion, regionBox, fitPadding and clearArea.
  function openingView(animate) {
    if (!S.mapReady) return;
    const M = measureFree();
    const ev = eventView(S.data.state || null);
    const epi = ev && ev.lon !== null && ev.lat !== null ? [ev.lon, ev.lat] : null;
    const places = filterSites(S.views, { region: S.region, text: "", area: S.area });
    const res = placesFrameNow(places, epi, M.size, M.free);
    if (!res.camera) return;
    S.applied = { center: res.camera.center, zoom: res.camera.zoom };
    // What this view was framed with (refitOnLines reads it when the lines' box arrives).
    S.appliedOn = { from: S.domainFrom, event: eventIdOf(S.data.state) };
    applyViewLimit(res.camera.zoom);
    moveCamera(res.camera, M, animate);
    if (!animate || reducedMotion) { updateEpiCue(); syncResetState(); }
  }

  // Frame some points in the free area (My location, a gauge from its section).
  function frameLngLats(points, maxZoom, animate) {
    if (!S.mapReady) return;
    const M = measureFree();
    const cam = framePoints(points, M, { maxZoom, padPx: 40 });
    if (cam) moveCamera(cam, M, animate, 800);
  }

  // Bring one point to the middle of the free area (list and search choices).
  function flyToPoint(lngLat, zoom) {
    if (!S.mapReady) return;
    const M = measureFree();
    const o = { center: [wrapNear(lngLat[0], S.map.getCenter().lng), lngLat[1]], zoom, padding: M.free.safe };
    if (reducedMotion) S.map.jumpTo(o);
    else S.map.flyTo(Object.assign(o, { duration: 900, essential: false }));
  }

  // The Basin view (the Reset cell's second state): the whole area of the model lines
  // in the free area (lib/mapview.js basinFrame). Not an opening view: S.applied stays.
  function basinView(animate) {
    if (!S.mapReady) return;
    const M = measureFree();
    const ev = eventView(S.data.state || null);
    const epi = ev && ev.lon !== null && ev.lat !== null ? [ev.lon, ev.lat] : null;
    let res = basinFrame(S.domain, M.size, M.free, epi ? [epi] : []);
    if (globeMaths(res.camera ? res.camera.zoom : null)) {
      // On the phone's touch layout the whole disc stays on the canvas, 8 px in (G3b).
      const g = G.globeBasinFrame(S.domain, M.size, M.free, epi ? [epi] : [], { box: S.limitBox || S.domain, floor: S.globeFloorAt, padding: M.free.safe,
        discMargin: touchLayout() ? 8 : null });
      if (g.camera) res = { camera: pageCamera(g.camera, M.size), fits: g.fits };
    }
    if (res.camera) moveCamera(res.camera, M, animate);
  }

  // Reset's state, the one writer of data-state: "opening" while the opening view is on
  // screen and a fresh places frame for the current size and free area still matches it
  // (a resize fires "resize" and then "moveend", so the stale-fit test lives here), else
  // "moved". At the opening view, when the box came from the lines, the cell is Basin.
  function syncResetState() {
    if (!S.mapReady) return;
    let opening = frameState(camNow(), S.applied);
    if (opening) {
      const free = S.free || measureFree().free;
      const size = { w: elMap.clientWidth, h: elMap.clientHeight };
      const ev = eventView(S.data.state || null);
      const epi = ev && ev.lon !== null && ev.lat !== null ? [ev.lon, ev.lat] : null;
      const places = filterSites(S.views, { region: S.region, text: "", area: S.area });
      const fresh = placesFrameNow(places, epi, size, free);
      opening = !!fresh.camera && frameState(fresh.camera, S.applied);
    }
    centerBtn.setAttribute("data-state", opening ? "opening" : "moved");
    const basin = opening && S.domainFrom === "lines";
    if (basin === S.resetBasin && centerBtn.firstChild) return;
    S.resetBasin = basin;
    // The name starts with the word on the cell (WCAG 2.5.3, label in name).
    centerBtn.setAttribute("aria-label", basin ? "Basin: show the whole area of the model lines" : "Reset map view");
    setKids(centerBtn, svgIcon(basin ? ICON.basin : ICON.reset), h("span", { class: "tsu-ctl-word" }, basin ? "Basin" : "Reset"));
  }

  // A window resize, a rotation or a panel that changed size: re-measure, keep the view
  // (MapLibre keeps the centre), re-sync the padding and the view limit. No refit.
  function onMapResize() {
    if (!S.mapReady) return;
    measureFree();
    applyViewLimit();
    syncPadding();
    updateEpiCue();
    // The read-out's sizes follow the text size and the free area: measured again.
    S.roFull = null;
    S.roCompact = null;
    placeReadout();
    if (S.cross) crossUpdate();
    syncResetState();
    // The map crossed 768 px: the red line and its Key swatches take the other widths.
    if (paintFrontWidths()) renderLegend();
  }

  // `how`: "fly" (list or search: the place to the middle of the free area, zoom 6.5 or
  // closer), "reveal" (a click or tap: after the sheet opens, the smallest pan that brings
  // it out from under the chrome, or the tap frame after a basin-zoom touch), null
  // (filters only). Never on a refresh. Replaces moveTo and reveal.
  function updateMapSelection(how) {
    if (!S.mapReady) return;
    const map = S.map;
    for (const id of SELECTED_LAYERS) if (map.getLayer(id)) map.setFilter(id, selectedFilter(S.selectedId));
    // The selected place is a mark the plate must not cover.
    placeEpiPlate();
    const v = S.selectedId ? S.viewById.get(S.selectedId) : null;
    const tapFrame = S.tapFrame;
    S.tapFrame = null;
    if (!v || v.lon === null || !how) return;
    if (how === "fly") { flyToPoint([v.lon, v.lat], Math.max(map.getZoom(), 6.5)); return; }
    if (S.revealTimer) win.clearTimeout(S.revealTimer);
    S.revealTimer = win.setTimeout(() => {
      S.revealTimer = null;
      if (S.destroyed || !S.mapReady || S.selectedId !== v.id) return;
      const M = measureFree();
      syncPadding();
      if (tapFrame) {
        const cam = framePoints(tapFrame.points, M, { maxZoom: tapFrame.maxZoom, minZoom: tapFrame.minZoom, padPx: 32 });
        if (cam) { moveCamera(cam, M, true, 500); return; }
      }
      // A place on the far side of the globe is not nudged (its pixel lies on the face).
      if (!screenAt()([v.lon, v.lat]).visible) return;
      const p = map.project([wrapNear(v.lon, map.getCenter().lng), v.lat]);
      const off = nudge(p, M.free.safeRect, 48);
      if (off[0] || off[1]) map.panBy(off, { duration: reducedMotion ? 0 : 300 });
    }, reducedMotion ? 0 : 260);
  }

  // ---- the epicentre cue -------------------------------------------------------------------

  // When the epicentre is outside the free area at basin zoom, a button on that edge
  // names it; one press frames it with the places in view.
  function updateEpiCue() {
    if (!S.mapReady) return;
    const ev = eventView(S.data.state || null);
    const free = S.free || measureFree().free;
    const size = { w: elMap.clientWidth, h: elMap.clientHeight };
    // No cue while the cross itself is on the map (the words would be false),
    // nor while Details or the key is open over the map. On the globe the hemisphere
    // test comes first: a far-side epicentre is off the map whatever its pixel.
    const pos = screenAt();
    const curved = curvedNow();
    const epiAt = ev && ev.lon !== null && ev.lat !== null ? pos([ev.lon, ev.lat]) : null;
    const epiOnMap = !!epiAt && epiAt.visible && epiAt.x >= 0 && epiAt.y >= 0 && epiAt.x <= size.w && epiAt.y <= size.h;
    const cue = epiAt && !epiOnMap && !status.isOpen() && !S.legendOpen && S.map.getZoom() < MARK_ZOOM.gauges
      ? (curved ? G.globeEdgeCue([ev.lon, ev.lat], projNow(), free.safeRect) : edgeCue([ev.lon, ev.lat], camNow(), size, free.safeRect)) : null;
    // While the cue names the epicentre, its own plate (at the edge) steps aside;
    // placeEpiPlate alone decides the plate's visibility.
    S.epiCueOn = !!cue;
    placeEpiPlate();
    if (!cue) {
      if (!elEpiCue.hidden && doc.activeElement === elEpiCue) S.map.getCanvas().focus({ preventScroll: true });
      elEpiCue.hidden = true;
      return;
    }
    // The button's name is its own visible words plus what a press does (WCAG 2.5.3:
    // the visible label is in the name), so there is no aria-label to drift from them.
    const words = ev.magnitudeText + ", off the map to the " + cue.direction;
    const turn = cueTurn(cue, curved, free.safeRect);
    if (S.epiCueKey !== words + "|" + cue.side + "|" + turn) {
      S.epiCueKey = words + "|" + cue.side + "|" + turn;
      const arrow = svgIcon(ICON.chevron);
      arrow.style.transform = "rotate(" + turn + "deg)";
      setKids(elEpiCue, arrow, h("span", null, h("b", null, "Epicentre"), " ", h("span", null, words),
        h("span", { class: "tsu-sr-only" }, ". Show it with the places in view.")));
    }
    elEpiCue.hidden = false;
    const marks = [];
    for (const v of S.views) {
      if (v.lon === null) continue;
      const p = pos([v.lon, v.lat]);
      if (p.visible && p.x >= 0 && p.y >= 0 && p.x <= size.w && p.y <= size.h) marks.push({ x: p.x, y: p.y });
    }
    const box = { w: elEpiCue.offsetWidth, h: elEpiCue.offsetHeight };
    const place = (rect) => layoutCues([{ at: cue.at, side: cue.side, w: box.w, h: box.h }], rect, marks)[0];
    // The phone's Globe cell hangs under the control row, outside the free area: a cue
    // laid out on it is laid out again in a rect cut back from it, so the layout's mark
    // test sees the final place (lib/globeview.js placeCueClearOfCell). The map's
    // padding is not changed. With no switch shown (the globe not on offer, or its
    // module failed; ?map=flat still has the switch): the layout as it is.
    let at;
    if (globeBtn && G && !globeBtn.hidden) {
      const mr = elMap.getBoundingClientRect();
      const gr = globeBtn.getBoundingClientRect();
      at = G.placeCueClearOfCell(place, free.safeRect, cue.side, box, { x: gr.left - mr.left, y: gr.top - mr.top, w: gr.width, h: gr.height });
    } else at = place(free.safeRect);
    placeAt(elEpiCue, at.x, at.y);
  }

  // The chevron's turn for a cue, in degrees (it points down at 0), along the line from the
  // middle of `rect` (the safe rect the cue was made on) toward the point, so the arrow and
  // the word share one 45 degree sector on both maps (gate G4). Globe: the cue's own angle.
  // Flat: lib/mapview.js edgeCue names its word from that same line (the rect's centre to
  // the point's pixel), so the angle is read from cue.x and cue.y. A cue with neither
  // (none today) keeps the old turn by its side.
  function cueTurn(cue, curved, rect) {
    if (curved && typeof cue.angle === "number") return Math.round(cue.angle * 180 / Math.PI - 90);
    if (rect && typeof cue.x === "number" && typeof cue.y === "number") {
      const a = Math.atan2(cue.y - (rect.y + rect.h / 2), cue.x - (rect.x + rect.w / 2));
      return Math.round(a * 180 / Math.PI - 90);
    }
    return { left: 90, right: -90, top: 180, bottom: 0 }[cue.side] || 0;
  }

  function showEpicentre() {
    if (!S.mapReady) return;
    const ev = eventView(S.data.state || null);
    if (!ev || ev.lon === null || ev.lat === null) return;
    const M = measureFree();
    const at = screenAt();
    const inView = filterSites(S.views, { region: S.region, text: "", area: S.area })
      .filter((v) => { if (v.lon === null) return false; const p = at([v.lon, v.lat]); return p.visible && visibleAt(p, M.free, 0); })
      .map((v) => [v.lon, v.lat]);
    let target = epicentreFrame(inView, [ev.lon, ev.lat], M.size, M.free);
    if (globeMaths(target ? target.zoom : null)) {
      target = pageCamera(G.globeFrame(inView.concat([[ev.lon, ev.lat]]), M.size, M.free, { maxZoom: 7, padding: M.free.safe }), M.size) || target;
    }
    if (target) moveCamera(target, M, true);
    sayMap("Showing the epicentre with the places that were in view.");
  }

  // ---- pointer, wheel, hover ---------------------------------------------------------------

  // Variant W (08-maplibre-facts s1, decision F): cooperative gestures stay on, so a finger
  // always scrolls the page. A mouse that has really moved over the map gets its wheel:
  // a capture-phase listener on the map's outer container switches the handler off for
  // that one event. A page scroll disarms it, so a scroll that slides the map under a
  // still pointer keeps scrolling the page.
  function bindPointer() {
    const map = S.map;
    const outer = map.getContainer();
    const coop = map.cooperativeGestures;
    const opt = { passive: true, signal: S.mapAbort.signal };
    outer.addEventListener("pointermove", (ev) => {
      if (ev.pointerType === "mouse" && (ev.movementX || ev.movementY)) S.wheelArmed = true;
      setPointer(ev.pointerType);
    }, opt);
    outer.addEventListener("pointerdown", (ev) => setPointer(ev.pointerType), Object.assign({ capture: true }, opt));
    outer.addEventListener("wheel", (ev) => {
      const r = outer.getBoundingClientRect();
      const st = { armed: S.wheelArmed, touchLayout: touchLayout(), mapFullWidth: r.width >= win.innerWidth - 2, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey };
      const policy = wheelPolicy(st);
      if (policy !== "zoom") {
        // MapLibre is about to flash its hint: say what would let this wheel zoom. Arming
        // only helps when the map is not a full-width touch layout (wheelPolicy).
        const hint = outer.querySelector(".maplibregl-desktop-message");
        const words = wheelPolicy(Object.assign({}, st, { armed: true })) === "zoom" ? COOP_ARM : COOP_KEY_ONLY;
        if (hint && hint.textContent !== words) hint.textContent = words;
        return;
      }
      if (ev.ctrlKey || ev.metaKey || !coop.isEnabled()) return;
      coop.disable();
      win.setTimeout(() => { if (!S.destroyed && S.map) coop.enable(); }, 0);
    }, Object.assign({ capture: true }, opt));
    win.addEventListener("scroll", () => { S.wheelArmed = false; }, opt);
  }

  function setPointer(type) {
    const p = type === "mouse" ? "mouse" : type === "pen" ? "pen" : type === "touch" ? "touch" : S.pointer;
    if (p === S.pointer) return;
    S.pointer = p;
    if (p !== "mouse" && S.hoverFrom === "pointer") setHover(null, null);
  }

  // The marks within `reach` px of a point, projected on the world copy nearest the
  // camera: a small box query on the mark layers, then exact positions from the data.
  function candidatesAt(point, reach) {
    const map = S.map;
    const lng0 = map.getCenter().lng;
    const out = [];
    // On the globe a far-side mark has a pixel on the face (map.project): no place, gauge
    // or epicentre is offered to a tap, a hover or the cross unless it is on the near side.
    const near = GC ? GC.nearSide() : null;
    const push = (kind, id, lon, lat) => {
      if (typeof lon !== "number" || typeof lat !== "number") return;
      if (near && !near([lon, lat])) return;
      const p = map.project([wrapNear(lon, lng0), lat]);
      out.push({ kind, id, x: p.x, y: p.y, lngLat: [lon, lat] });
    };
    const layers = PICK_LAYERS.place.concat(S.layers.gauges ? PICK_LAYERS.gauge : []).filter((id) => map.getLayer(id));
    const box = [[point.x - reach, point.y - reach], [point.x + reach, point.y + reach]];
    const seen = new Set();
    for (const f of map.queryRenderedFeatures(box, { layers })) {
      const gauge = PICK_LAYERS.gauge.includes(f.layer.id);
      const id = String(gauge ? f.properties.station_id : f.properties.site_id);
      if (seen.has((gauge ? "g:" : "p:") + id)) continue;
      seen.add((gauge ? "g:" : "p:") + id);
      if (gauge) { const s = S.stationById.get(id); if (s) push("gauge", id, s.lon, s.lat); }
      else { const v = S.viewById.get(id); if (v) push("place", id, v.lon, v.lat); }
    }
    const ev = eventView(S.data.state || null);
    if (ev) push("epicentre", "epicentre", ev.lon, ev.lat);
    return out;
  }

  function pickAt(point, pointer) {
    return pickMark(candidatesAt(point, PICK_REACH[pointer] || PICK_REACH.mouse), point, { pointer, zoom: S.map.getZoom() });
  }

  // A rupture patch, a building outline or an official hazard zone under the point
  // (their popups).
  function fillAt(point) {
    const map = S.map;
    const ids = ["rupture-fill"].concat(S.tilted ? ["buildings-3d"] : [], ["buildings-fill", "hazard-wa-fill", "hazard-wa-lo-fill", "hazard-fill", "czone-fill"]);
    const layers = ids.filter((id) => map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== "none");
    if (!layers.length) return null;
    const f = map.queryRenderedFeatures([[point.x - 2, point.y - 2], [point.x + 2, point.y + 2]], { layers })[0];
    if (!f) return null;
    const id = f.layer.id;
    const kind = id === "rupture-fill" ? "rupture" : id === "czone-fill" ? "czone" : id.indexOf("buildings-") === 0 ? "building" : "hazard";
    return { kind, props: f.properties || {} };
  }

  // One mousemove listener: the mark under a mouse lights (feature-state) and the read-out
  // shows beside it. Touch has no hover. After a click the read-out steps aside until the
  // pointer finds another mark.
  function onMapHover(e) {
    if (S.pointer !== "mouse" || S.cross || !S.mapReady) return;
    const pick = pickAt(e.point, "mouse");
    const canvas = S.map.getCanvas();
    const cursor = pick || fillAt(e.point) ? "pointer" : "";
    if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
    if (S.readoutMuted) {
      if ((pick ? pick.kind + ":" + pick.id : null) === S.readoutMuted) return;
      S.readoutMuted = null;
    }
    setHover(pick, "pointer");
  }

  // `from`: "pointer" (a mouse), "cross" (the keyboard cross), "row" (a list row), null.
  // The live region speaks only for the keyboard cross, and only when the cross comes to
  // a new subject (or leaves one for open water): never for a refresh or a tick.
  const NOTHING_AT_CROSS = "Nothing at the cross.";
  function setHover(pick, from) {
    if (!S.mapReady) return;
    const map = S.map;
    const key = pick ? pick.kind + ":" + pick.id : null;
    const prevFrom = S.hoverFrom;
    const subjectChanged = key !== S.hoverKey;
    if (subjectChanged || (pick && from !== prevFrom)) {
      if (S.hoverState) map.setFeatureState({ source: S.hoverState.source, id: S.hoverState.id }, { hover: false });
      S.hoverState = pick && pick.kind !== "epicentre" ? { source: pick.kind === "gauge" ? "gauges" : "sites", id: pick.id } : null;
      if (S.hoverState) map.setFeatureState({ source: S.hoverState.source, id: S.hoverState.id }, { hover: true });
      const rowChanged = from !== "row" && (S.hover && S.hover.kind === "place" ? S.hover.id : null) !== (pick && pick.kind === "place" ? pick.id : null);
      S.hoverKey = key;
      S.hover = pick;
      S.hoverFrom = pick ? from : null;
      if (rowChanged) markRowHover(pick && pick.kind === "place" ? pick.id : null);
      if (from !== "row") elEdgePointer.hidden = true;
      const crossCame = from === "cross" && (subjectChanged || prevFrom !== "cross");
      fillReadout(crossCame);
      // The cross left its subject: whatever was about to be said of it is dropped, and
      // the reader hears that Enter now opens nothing.
      if (from === "cross" && !pick && subjectChanged) sayMap(NOTHING_AT_CROSS, 450);
      else if (prevFrom === "cross" && from !== "cross") hushMap();
    }
    placeReadout();
  }

  // The read-out's words (lib/marks.js readoutView), rebuilt only when they change.
  // `announce`: the keyboard cross has just come to this subject, so its words are said
  // once in the polite live region after the map rests (450 ms).
  function fillReadout(announce) {
    const pick = S.hover;
    let ro = null;
    if (pick) {
      const ctx = {
        check: clockCheck(S.clock), dayRefMs: S.clock.referenceMs, clockMode: S.clockMode, originMs: parseTime(originTime()),
        pointer: S.hoverFrom === "cross" ? "keyboard" : "mouse",
        alsoHere: (pick.alsoHere || []).filter((m) => m.px <= 10).map((m) => ({ kind: m.kind, name: markName(m) }))
      };
      if (pick.kind === "place" && S.viewById.has(pick.id)) {
        ro = readoutView({ kind: "place", view: S.viewById.get(pick.id), props: S.propsById.get(pick.id) || {} },
          Object.assign(ctx, { coastalEntry: S.coastalIndex.get(pick.id) || null, qualifier: S.qualifiers.get(pick.id) || null }));
      } else if (pick.kind === "gauge" && S.stationById.has(String(pick.id))) {
        ro = readoutView({ kind: "gauge", station: S.stationById.get(String(pick.id)) }, ctx);
      } else if (pick.kind === "epicentre") {
        ro = readoutView({ kind: "epicentre", event: eventView(S.data.state || null) }, ctx);
      }
    }
    if (!ro) { S.roOn = false; elReadout.hidden = true; S.readoutText = ""; return; }
    if (ro.ariaText !== S.readoutText) {
      S.readoutText = ro.ariaText;
      // A line with no mark of its own keeps the swatch's room (the texts align) but has
      // no data-sw, so nothing is drawn there, in forced colours either.
      setKids(elReadout,
        h("div", { class: "tsu-ro-name" }, ro.title, ro.sub ? h("small", null, ro.sub) : null),
        ro.lines.map((l) => h("div", { class: "tsu-ro-line tsu-ro-" + l.kind + (l.tone ? " tsu-ro-" + l.tone : "") },
          h("span", { class: "tsu-ro-sw", "data-sw": l.swatch || null, "data-cz": l.cz || null }),
          h("span", null, l.lead ? h("span", { class: "tsu-ro-lead" }, l.lead) : null, h("span", { class: "tsu-ro-text" }, l.text)))),
        ro.label ? h("div", { class: "tsu-ro-label" }, ro.label) : null,
        h("div", { class: "tsu-ro-act" }, ro.action));
      S.roFull = null;
      S.roCompact = null;
    }
    S.roOn = true;
    if (announce && S.hoverFrom === "cross") sayMap(ro.ariaText, 450);
  }

  // The read-out's size, full or compact (.tsu-ro-compact: no leads, no action line, the
  // label under the name), measured once after its words, the text size or the free area
  // change (S.roFull and S.roCompact are cleared then), never on a plain move. The compact
  // size is measured only when the full one does not fit.
  function readoutSize(compact) {
    const key = compact ? "roCompact" : "roFull";
    if (!S[key]) {
      const el = elReadout;
      const was = el.hidden;
      const had = el.classList.contains("tsu-ro-compact");
      el.hidden = false;
      el.style.maxWidth = "";
      el.style.maxHeight = "";
      el.classList.toggle("tsu-ro-compact", compact);
      S[key] = { w: el.offsetWidth, h: el.offsetHeight };
      el.classList.toggle("tsu-ro-compact", had);
      el.hidden = was;
    }
    return S[key];
  }

  // Rebuild the words of the read-out on screen (a refresh, and the 5 s tick for its "in
  // about" words) without announcing them again, and keep it beside its mark.
  function refreshReadout() {
    if (!S.hover) return;
    fillReadout(false);
    placeReadout();
  }

  // A place's name as the list shows it: a shared name carries its qualifier.
  function placeName(v) {
    const q = S.qualifiers.get(v.id);
    return v.name + (q ? " (" + q + ")" : "");
  }

  function markName(m) {
    if (m.kind === "place") return S.viewById.has(m.id) ? placeName(S.viewById.get(m.id)) : null;
    if (m.kind === "gauge") return (S.stationById.get(String(m.id)) || {}).name || null;
    return "epicentre";
  }

  // Beside the mark, never over it, inside the free area (lib/mapview.js readoutPlace):
  // full size where it fits; else compact; else compact and cut to the side of the mark
  // with the most room (max-width and max-height; the label stays under the name, so it
  // is in view whenever a model value is). Shown only while its mark is in the free area.
  function placeReadout() {
    if (!S.roOn || !S.hover || !S.hover.lngLat || !S.mapReady) { elReadout.hidden = true; return; }
    const ll = S.hover.lngLat;
    const p = S.map.project([wrapNear(ll[0], S.map.getCenter().lng), ll[1]]);
    const free = S.free || measureFree().free;
    // A hovered list row whose place is off the map has the edge pointer instead. On the
    // globe a far-side mark has no read-out (its pixel lies on the face).
    const far = curvedNow() && !projNow().project(ll).visible;
    if (far || !visibleAt(p, free, 0) || (S.hoverFrom === "row" && !elEdgePointer.hidden)) { elReadout.hidden = true; return; }
    elReadout.hidden = false;
    const mark = { x: p.x, y: p.y, r: 14 };
    const rect = free.safeRect;
    let pos = readoutPlace(mark, readoutSize(false), rect);
    const compact = !pos.fits;
    if (compact) pos = readoutPlace(mark, readoutSize(true), rect);
    elReadout.classList.toggle("tsu-ro-compact", compact);
    const hold = (w, h) => {
      const mw = w === null ? "" : w + "px";
      const mh = h === null ? "" : h + "px";
      if (elReadout.style.maxWidth !== mw) elReadout.style.maxWidth = mw;
      if (elReadout.style.maxHeight !== mh) elReadout.style.maxHeight = mh;
    };
    if (pos.fits) { hold(null, null); placeAt(elReadout, pos.x, pos.y); return; }
    // Cut: the sides with room, best first. A narrower box grows taller, so each side is
    // tried until one holds the label and every line down to the method. None does: the
    // read-out stays hidden (the live region and the place card carry the words).
    for (const o of pos.options) {
      if (o.maxW < 120 || o.maxH < 48) continue;
      hold(o.maxW, o.maxH);
      if (!readoutHeadFits()) continue;
      const at = readoutPlace(mark, { w: elReadout.offsetWidth, h: elReadout.offsetHeight }, rect);
      placeAt(elReadout, at.x, at.y);
      return;
    }
    hold(null, null);
    elReadout.hidden = true;
  }

  // A cut read-out is shown only while it holds the label and every line down to the
  // method (the window and its status come before it): a modelled time is never shown
  // without its range, its method and the label (rule 2).
  function readoutHeadFits() {
    const el = elReadout;
    const last = el.querySelector(".tsu-ro-method") || el.querySelector(".tsu-ro-window") || el.querySelector(".tsu-ro-line");
    return [el.querySelector(".tsu-ro-label"), last].filter(Boolean).every((n) => n.offsetTop + n.offsetHeight <= el.clientHeight);
  }

  // The arrival list's ctx.onHover(id | null): the mark lights and the read-out shows at
  // the mark; a place outside the view gets a pointer at the edge instead (C-desk).
  function hoverFromRow(id) {
    if (!S.mapReady) return;
    if (!id) { if (S.hoverFrom === "row") setHover(null, null); elEdgePointer.hidden = true; return; }
    const v = S.viewById.get(id);
    if (!v || v.lon === null) return;
    elEdgePointer.hidden = true;
    setHover({ kind: "place", id, lngLat: [v.lon, v.lat], alsoHere: [] }, "row");
    const free = S.free || measureFree().free;
    const curved = curvedNow();
    const cue = curved ? G.globeEdgeCue([v.lon, v.lat], projNow(), free.safeRect)
      : edgeCue([v.lon, v.lat], camNow(), { w: elMap.clientWidth, h: elMap.clientHeight }, free.safeRect);
    if (!cue) return;
    elReadout.hidden = true;
    const arrow = svgIcon(ICON.chevron);
    arrow.style.transform = "rotate(" + cueTurn(cue, curved, free.safeRect) + "deg)";
    setKids(elEdgePointer, arrow, h("span", null, h("b", null, placeName(v)), h("span", null, "off the map to the " + cue.direction)));
    elEdgePointer.hidden = false;
    const r = free.safeRect;
    const x = Math.min(Math.max(cue.at.x - elEdgePointer.offsetWidth / 2, r.x), r.x + r.w - elEdgePointer.offsetWidth);
    const y = Math.min(Math.max(cue.at.y - elEdgePointer.offsetHeight / 2, r.y), r.y + r.h - elEdgePointer.offsetHeight);
    placeAt(elEdgePointer, x, y);
  }

  // One polite live region for the map; it speaks only when its words change. A newer
  // message replaces one still waiting.
  function sayMap(text, delay) {
    hushMap();
    S.sayTimer = win.setTimeout(() => {
      S.sayTimer = null;
      if (S.destroyed || text === S.lastSaid) return;
      S.lastSaid = text;
      elMapSay.textContent = text;
    }, delay || 0);
  }

  // Drop a message still waiting (the cross left the place it was about).
  function hushMap() {
    if (S.sayTimer) { win.clearTimeout(S.sayTimer); S.sayTimer = null; }
  }

  // ---- click and tap ------------------------------------------------------------------------

  // A mouse gets exactly what it clicked (8 px); a finger gets the nearest place within
  // 44 px, and at basin zoom the map then moves in so the pick and its neighbours show.
  // A click on open water waits 280 ms, so a double click only zooms (lib/mapview.js clickPlan).
  function onMapClick(e) {
    if (!S.mapReady) return;
    const o = e.originalEvent || null;
    const type = o && typeof o.pointerType === "string" && o.pointerType ? o.pointerType : S.pointer || (coarsePointer() ? "touch" : "mouse");
    const pointer = type === "mouse" ? "mouse" : type === "pen" ? "pen" : "touch";
    if (S.clickTimer) { win.clearTimeout(S.clickTimer); S.clickTimer = null; }
    const pick = pickAt(e.point, pointer === "mouse" ? "mouse" : "touch");
    const fill = pick ? null : fillAt(e.point);
    const plan = clickPlan({ pointer, detail: o && typeof o.detail === "number" ? o.detail : 1, pick, selectedId: S.selectedId, popupOpen: !!S.popup, fill });
    if (pointer === "mouse" && S.hover) { S.readoutMuted = S.hoverKey; setHover(null, null); }
    const lngLat = [e.lngLat.lng, e.lngLat.lat];
    const point = { x: e.point.x, y: e.point.y };
    const run = () => { S.clickTimer = null; if (!S.destroyed && S.mapReady) runClickPlan(plan, pick, fill, lngLat, pointer, point); };
    if (plan.delay > 0) S.clickTimer = win.setTimeout(run, plan.delay);
    else run();
  }

  // `point`: the tapped pixel (the globe's tap radius is read there).
  function runClickPlan(plan, pick, fill, lngLat, pointer, point) {
    if (plan.do === "select") {
      const v = S.viewById.get(plan.id);
      if (!v) return;
      if (pointer === "touch" || pointer === "pen") {
        const tp = tapPlan(pick, S.map.getZoom());
        S.tapFrame = tp.frame;
        const km = lngLat ? haversineKm(lngLat[1], lngLat[0], v.lat, v.lon) : null;
        const also = alsoNearText(tp.alsoIds.slice(0, 4).map((id) => S.viewById.get(id)).filter(Boolean).map(placeName));
        S.tapText = (km === null ? "" : tapText({ site: Object.assign({}, v, { name: placeName(v) }), km })) + (also ? " " + also : "");
        selectSite(v.id, "tap");
      } else {
        selectSite(v.id, "map");
      }
      sayMap(placeName(v) + " opened. " + levelLong(v.displayIsModel ? v.officialLevel : v.displayLevel) + ", official.");
    } else if (plan.do === "gauge") {
      const s = S.stationById.get(String(plan.id));
      if (s) showStation(s, false);
    } else if (plan.do === "epicentre") {
      const ev = eventView(S.data.state || null);
      if (ev && ev.lon !== null) openPopup([ev.lon, ev.lat], epicentrePopup(), "other");
    } else if (plan.do === "fill" && fill && lngLat) {
      const node = fill.kind === "rupture" ? rupturePopup(fill.props) : fill.kind === "czone" ? czonePopup(fill.props)
        : fill.kind === "building" ? buildingPopup(fill.props) : hazardPopup(fill.props);
      openPopup(lngLat, node, "other");
    } else if (plan.do === "close-popup") {
      closePopup();
    } else if (plan.do === "deselect") {
      selectSite(null, "map");
    } else if (plan.do === "nothing-near" && lngLat) {
      // On the globe a pixel covers a different distance across the screen: the radius is
      // read from unprojects at the tapped pixel (lib/globeview.js tapRadiusOnGlobe).
      const globeKm = curvedNow() && point ? G.tapRadiusOnGlobe(point, projNow(), PICK_REACH.touch) : null;
      S.tapText = tapText({ site: null, maxKm: globeKm !== null ? globeKm : tapRadiusKm(lngLat[1], S.map.getZoom(), PICK_REACH.touch) });
      renderFindMsg();
    }
  }

  // ---- the keyboard cross ----------------------------------------------------------------------

  // While the canvas has keyboard focus a cross marks the middle of the free area; the
  // mark nearest it (40 px) takes the hover state and the read-out, its words are said
  // once when the map rests (450 ms), and Enter opens it. Arrow keys and + and - are
  // MapLibre's own.
  function bindCross() {
    const canvas = S.map.getCanvas();
    canvas.addEventListener("focus", () => win.requestAnimationFrame(() => {
      if (S.destroyed || !S.mapReady || doc.activeElement !== canvas || !canvas.matches(":focus-visible")) return;
      S.cross = true;
      crossUpdate();
    }), { signal: S.mapAbort.signal });
    canvas.addEventListener("blur", () => {
      S.cross = false;
      elCross.hidden = true;
      hushMap();
      if (S.hoverFrom === "cross") setHover(null, null);
    }, { signal: S.mapAbort.signal });
    canvas.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || !S.cross || !S.hover) return;
      ev.preventDefault();
      const p = S.hover;
      runClickPlan({ do: p.kind === "place" ? "select" : p.kind, id: p.id }, p, null, null, "keyboard");
    }, { signal: S.mapAbort.signal });
    S.map.on("move", () => { if (S.cross) crossUpdate(); else if (S.hover) placeReadout(); });
    // The pick reads the loaded tiles. After a jump or a zoom the place under the cross
    // may arrive a moment after the last move, so the cross looks again once the map rests.
    S.map.on("idle", () => { if (S.cross) crossUpdate(); });
  }

  function crossUpdate() {
    if (!S.mapReady) return;
    const free = S.free || measureFree().free;
    const r = free.safeRect;
    const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    placeAt(elCross, c.x, c.y);
    elCross.hidden = false;
    setHover(pickMark(candidatesAt(c, PICK_REACH.cross), c, { pointer: "cross", zoom: S.map.getZoom() }), "cross");
  }

  // No map: the controls that only move the map go, and the hint stops
  // pointing at dots that are not there.
  function mapMessage(text) {
    S.noMap = true;
    root.classList.add("tsu-no-map");
    for (const b of [zoomInBtn, zoomOutBtn, centerBtn, keyBtn, globeBtn]) if (b) b.hidden = true;
    if (S.legendOpen) setLegendOpen(false);
    setPlaying(false);
    elWavePanel.hidden = true;
    renderStatus();
    renderSheet();
    elMapLoading.classList.add("hidden");
    elMapMsg.hidden = false;
    elMapMsg.textContent = text;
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
    }
    // The dashed now line is drawn only when the slider is somewhere else.
    const showNow = (S.followNow && !S.playing) || nm === fm ? -1 : nm;
    if (S.lastNowFront !== showNow) {
      S.lastNowFront = showNow;
      map.setFilter("iso-now", ["==", ["get", "minutes"], showNow]);
    }
  }

  function showStation(s, fly) {
    if (!S.mapReady || s.lon === null) return;
    if (!S.layers.gauges) { S.layers.gauges = true; renderLegend(); updateMapVisibility(); }
    openPopup([s.lon, s.lat], stationPopup(s), "other", null);
    if (fly) {
      flyToPoint([s.lon, s.lat], Math.max(S.map.getZoom(), 5.5));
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
    // On a narrow map the popup is kept inside it (lib/mapview.js narrowPopupPlace),
    // and its sideways shift follows the point while the map moves.
    const narrow = () => {
      const box = S.map.getContainer();
      const pt = S.map.project(lngLat);
      return narrowPopupPlace({ x: pt.x, y: pt.y }, { w: box.clientWidth, h: box.clientHeight });
    };
    const place = anchor ? null : narrow();
    if (place) Object.assign(popupOptions, { anchor: place.anchor, maxWidth: place.maxWidth + "px", offset: place.offset });
    const popup = new S.lib.Popup(popupOptions);
    popup.setLngLat(lngLat).setDOMContent(node).addTo(S.map);
    S.popup = popup;
    let follow = null;
    if (place) {
      follow = () => {
        const next = narrow();
        if (next) popup.setOffset([next.offset[0], place.offset[1]]);
      };
      S.map.on("move", follow);
    }
    popup.on("close", () => {
      if (follow) S.map.off("move", follow);
      if (S.popup === popup) S.popup = null;
    });
  }

  // A gauge's popup, in the same words as its row in the gauge section.
  function stationPopup(s) {
    return gaugePopup(h, s, {
      observations: S.data.observations, state: S.data.state, clock: S.clock,
      originMs: parseTime(originTime()),
      onSeeReadings: (id) => { closePopup(); gauges.select(id, { scroll: true, focus: true }); }
    });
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

  function czonePopup(p) {
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, fmtText(p.events)),
      h("dl", { class: "tsu-pop-facts" },
        fact("Zone", fmtText(p.name) + " (" + fmtText(p.zone) + ")"),
        fact("Issued by", fmtText(p.issuer)),
        fact("In force", fmtText(p.until))),
      h("p", { class: "tsu-pop-label" }, "Official NWS coastal alert zone. Not a tsunami level; it does not change the tsunami status."));
  }

  function hazardPopup(p) {
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, "Official hazard zone"),
      h("dl", { class: "tsu-pop-facts" }, hazardFacts(p).map((x) => fact(x.label, x.value))),
      h("p", { class: "tsu-pop-label" }, "Published planning zone: " + HAZARD_ZONE_CAVEAT + "."));
  }

  // One building outline: its zone mark in words, its height as reported (or not
  // reported), where the outline came from, and the layer's caveats.
  function buildingPopup(p) {
    // While the 3D view is offered, a reported height says what it does not show.
    const f = buildingFacts(p, buildingsIndex(), tiltAvailable());
    return h("div", { class: "tsu-pop" },
      h("p", { class: "tsu-pop-title" }, f.title),
      h("p", { class: "tsu-pop-sub" }, f.sub),
      h("dl", { class: "tsu-pop-facts" }, f.facts.map((x) => fact(x.label, x.value))),
      f.notes.map((n) => h("p", { class: "tsu-pop-label" }, n)));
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
    if (S.mapAbort) S.mapAbort.abort();
    if (resizeObserver) resizeObserver.disconnect();
    if (pinObserver) pinObserver.disconnect();
    for (const t of S.timers) win.clearInterval(t);
    if (S.playTimer) win.clearInterval(S.playTimer);
    if (S.refreshRetry) win.clearTimeout(S.refreshRetry);
    for (const t of [S.clickTimer, S.revealTimer, S.sayTimer]) if (t) win.clearTimeout(t);
    closePopup();
    for (const part of [status, sections, arrivals, place, gauges]) {
      try { part.destroy(); } catch (err) { /* already gone */ }
    }
    if (S.epiMarker) S.epiMarker.remove();
    if (S.epiLabelMarker) S.epiLabelMarker.remove();
    if (S.map) { try { S.map.remove(); } catch (err) { /* already gone */ } }
    S.map = null;
    S.mapReady = false;
    root.remove();
    releaseStyles(doc);
  }

  return { destroy };
}
