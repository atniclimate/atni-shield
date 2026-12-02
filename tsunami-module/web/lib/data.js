// Where payloads come from (CONTRACT sections 7 and 8).
// Three ways in: preloaded `data` (no request at all), static files
// (<apiBase>/<name>.json, read once), or the live API (<apiBase>/<name>, polled).
// There is no fallback from one to another: a failed request is reported.

export const ENDPOINTS = [
  "state", "sites", "isochrones", "source", "observations",
  "site_areas", "land", "hazard_zones", "basemap"
];

// Fetched once (they change only when the event or its solution changes).
export const ONCE = ["isochrones", "source", "site_areas", "land", "hazard_zones", "basemap"];

// Polled in live mode.
export const POLLED = ["state", "sites", "observations"];

export function trimBase(apiBase) {
  const s = String(apiBase === undefined || apiBase === null ? "/api" : apiBase);
  return s.replace(/\/+$/, "");
}

export function endpointUrl(apiBase, name, isStatic) {
  return trimBase(apiBase) + "/" + name + (isStatic ? ".json" : "");
}

// Resolve a path that a payload gives relative to apiBase (depth tiles, archives).
export function relativeToBase(apiBase, path) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.charAt(0) === "/") return path;
  return trimBase(apiBase) + "/" + path;
}

// The absolute address template of a tile set (a raster source's "tiles") from a
// path the payload gives relative to apiBase, resolved against the page's own
// address (baseURI). The URL parser writes "{" and "}" as %7B and %7D, and MapLibre
// fills only the literal {z}, {x} and {y}, so those three are put back.
export function tileTemplateUrl(apiBase, template, baseURI) {
  const href = new URL(relativeToBase(apiBase, template), baseURI).href;
  return href.replace(/%7[Bb]([zxy])%7[Dd]/g, "{$1}");
}

// The data folder a standalone page may take from its own address bar
// (?api=...). Only a path on the page's own host is accepted. A link that
// names another host ("https://...", "//host", a backslash form) could make
// this page show someone else's data under its own address, so anything of
// that shape is ignored and the page's default is used.
export function pageApiBase(value, fallback) {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v) return fallback;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return fallback;
  if (v.charAt(0) === "/" && v.charAt(1) === "/") return fallback;
  if (v.indexOf("\\") >= 0) return fallback;
  for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) < 32) return fallback;
  return v;
}

// The map the page shows when the `map` option is absent. One constant: the
// globe (slice G3b, after the owner's phone check of the flat default), curved
// below zoom 9 and mercator from 9 (lib/globeview.js FLAT_FROM_ZOOM). ?map=flat
// starts flat, with the switch there to turn the globe on; "flat" here would make
// the flat page the default again, with no switch.
export const MAP_DEFAULT = "globe";

// The `map` option's value: "globe" or "flat" whatever its case and spaces
// (?map=Globe, ?map=FLAT); anything else is null (the default applies).
export function mapOption(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : null;
  return v === "globe" || v === "flat" ? v : null;
}

// The `map` option (static.html, index.html and iframe.html ?map=, mount({ map })):
// "globe", "flat", or anything else for none. Returns { offered, mode }: the
// switch is shown and lib/globeview.js is loaded only when the globe is on offer
// (the option says globe, or the default is globe); the map starts in `mode`.
// With the default at globe every page offers the switch; ?map=flat starts flat.
export function globeOffer(option, def = MAP_DEFAULT) {
  const o = mapOption(option);
  const d = mapOption(def) === "globe" ? "globe" : "flat";
  const offered = o === "globe" || d === "globe";
  return { offered, mode: offered ? (o || d) : "flat" };
}

// The words the globe switch and its fallback say (lib/globeview.js mapModeStep).
// Here, not in lib/globeview.js, so the page can say "could not start" when that
// module itself cannot be loaded. The note is shown on the map (the find line)
// and said once in the map's live region; it stays until the reader moves the
// map or presses the switch.
export const MAP_MODE_WORDS = {
  globe: "Showing the map as a globe when zoomed out.",
  globeLater: "Globe view on. The globe shows when you zoom out.",
  flat: "Showing the flat map.",
  lost: "The globe view stopped on this device. Showing the flat map.",
  failed: "The globe view could not start on this device. Showing the flat map.",
  failedOff: "The map had to start again on this device. Showing the flat map."
};

export function normalizeOptions(options) {
  const o = options || {};
  const poll = Number(o.pollSeconds);
  return {
    apiBase: o.apiBase === undefined || o.apiBase === null || o.apiBase === "" ? "/api" : String(o.apiBase),
    isStatic: o.static === true || (o.data !== undefined && o.data !== null),
    region: typeof o.region === "string" ? o.region : "all",
    data: o.data === undefined ? null : o.data,
    // "globe" or "flat" in any case (mapOption); anything else: none.
    map: mapOption(o.map),
    // Not faster than every 5 s: this is a status page, not a stream.
    pollSeconds: Number.isFinite(poll) && poll > 0 ? Math.max(5, poll) : 60
  };
}

// The solved wavefront and source belong to one event and one solution.
// When either changes between polls, the lines must be read again.
export function solutionKey(state, sites) {
  const eventId = state && state.event ? state.event.event_id : null;
  const meta = sites && sites.metadata ? sites.metadata : null;
  return String(eventId) + "|" + String(meta ? meta.data_as_of : null) + "|" + String(meta ? meta.origin_time : null);
}

// Fetch one endpoint as JSON. Throws with a plain message on any failure.
export async function fetchJson(fetchImpl, url, signal) {
  let response;
  try {
    response = await fetchImpl(url, { cache: "no-store", credentials: "same-origin", signal });
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    throw new Error("no response from " + url);
  }
  if (!response.ok) throw new Error("HTTP " + response.status + " from " + url);
  try {
    return await response.json();
  } catch (err) {
    throw new Error("unreadable JSON from " + url);
  }
}
