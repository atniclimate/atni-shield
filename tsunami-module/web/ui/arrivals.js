// The arrival list (decision B): every place, flat, by the start of its
// modelled arrival window, earliest first, with one "now" line in ink between
// the windows that have opened and the rest.
//
// Three parts above the rows:
//   head  the title, the count, one sentence on what a window is and which
//         clock the words follow. It scrolls away: the list opens at "now".
//   bar   the controls, in two short lines: region segments with counts,
//         then the two one-press filters with counts and Local | UTC (and,
//         only while the list is cut to one county, that line and its
//         button). It sticks, so region, filter and clock can be changed from
//         anywhere in the list (desk-4, art-06).
//   label the exact unofficial label and the method. It sticks under the bar.
// When bar and label together would take over half the box (200 percent
// text, a short box) only the label sticks and the bar scrolls with the head
// (data-pin="label"): the rows keep the room, and the label stays in view.
//
// ARIA pattern: an ordered list of buttons with one roving tab stop (not a
// listbox). Each row is a native button, so Enter and Space work as everywhere
// else, and the list can hold a line of plain words (the now line) without
// breaking a listbox's rule that it holds only options. A selected row is
// aria-current. Arrow keys, Home, End, Page keys and type-ahead move the focus.
//
// The DOM is built once. update() and tick() patch it, keyed by site id: rows
// are never rebuilt, so focus, scroll position, hover and the selection
// survive a refresh and the 5 s clock tick. Nothing here fetches, stores,
// writes to the address bar or starts a timer.

import {
  LIST_LABEL, LIST_LEAD, LIST_TITLE, MODEL_FILTER_WORDS, UNOFFICIAL_LABEL, areaLine, arrivalOrder, arrivalWindow, clockCheck, clockLine, countLine, emptyText,
  filterCells, filterUnknownText, listFit, listedIds, methodLine, moveIndex, nameQualifiers, nowLineView, nowZone, officialRegionsText,
  openedCount, originMsOf, regionCells, regionLevelOf, rowAria, rowBase, scopeViews, typeAhead, windowStatus
} from "../lib/arrivals.js";
import { parseTime } from "../lib/time.js";
import { REGIONS } from "../lib/sites.js";
import { MODEL_FOOTNOTE } from "../lib/levels.js";

let instances = 0;
const MODEL_KEYS = ["views", "rawById", "coastalIndex", "state", "region", "area", "selectedId", "clock", "loading",
  "sitesLoaded", "sitesError", "modelError", "originMs", "modelFaint"];
const ALL_REGIONS = REGIONS.filter((r) => r.id !== "all").map((r) => r.id);

function finite(v) { return typeof v === "number" && Number.isFinite(v); }

// rawById may be a Map, a plain object, or absent.
function rawGetter(raw) {
  if (raw && typeof raw.get === "function") return (id) => raw.get(id) || {};
  if (raw && typeof raw === "object") return (id) => raw[id] || {};
  return () => ({});
}

export function createArrivals(ctx) {
  const c = ctx || {};
  const doc = c.doc;
  const win = c.win || (doc ? doc.defaultView : null);
  const h = c.h;
  const call = (name, ...args) => { if (typeof c[name] === "function") c[name](...args); };
  instances += 1;
  const uid = (n) => "tsu-arr-" + n + "-" + instances;
  // Where the browser keeps the reader's row in place itself, the clock tick
  // does not read layout at all; elsewhere the component anchors by site id.
  let nativeAnchor = false;
  try { nativeAnchor = !!(win && win.CSS && win.CSS.supports("overflow-anchor", "auto")); } catch (err) { nativeAnchor = false; }

  const S = {
    m: {}, inited: false, mode: "local", filter: null, text: "",
    selectedId: null, hoverId: null, listHover: null, focusHover: false,
    tabId: null, tabAuto: true, extraKeep: null,
    views: [], viewById: new Map(), winById: new Map(), baseById: new Map(), order: [],
    rows: new Map(), visible: [], visIndex: new Map(), names: [], zones: [], timed: 0,
    listed: { ids: new Set(), matched: 0, kept: 0 }, scopeCount: 0,
    check: { ok: false }, opened: null, nowRefId: undefined, nowShown: false, ver: 0,
    fit: "split", pin: "all", barTop: 0, stickyH: 0, anchor: null, typeBuf: "", typeAt: -1e9, down: null, destroyed: false, cache: {}
  };

  // ---- head: scrolls away -----------------------------------------------------------

  const titleId = uid("title");
  const countP = h("p", { class: "tsu-arr-count", role: "status", "aria-live": "polite" });
  const clockP = h("p", { class: "tsu-arr-clock" });
  const errP = h("p", { class: "tsu-arr-err", hidden: true });
  const head = h("div", { class: "tsu-arr-head" },
    h("h2", { class: "tsu-arr-title", id: titleId }, LIST_TITLE), countP, h("p", { class: "tsu-arr-lead" }, LIST_LEAD), clockP, errP);

  // ---- bar: the controls, sticky -----------------------------------------------------

  const modeBtns = {};
  const modeGroup = h("div", { class: "tsu-arr-switch", role: "group", "aria-label": "Times shown in" },
    ["local", "utc"].map((id) => {
      const b = h("button", { type: "button", class: "tsu-arr-sw", "data-fk": "arr-mode-" + id, "aria-pressed": id === "local" ? "true" : "false",
        onclick: () => setMode(id, true) }, id === "local" ? "Local" : "UTC");
      modeBtns[id] = b;
      return b;
    }));

  const regionBtns = {};
  const regionGroup = h("div", { class: "tsu-arr-regions", role: "group", "aria-label": "Region" },
    REGIONS.map((r) => {
      const code = h("span", { class: "tsu-arr-code" }, r.id === "all" ? "All" : r.id);
      const count = h("span", { class: "tsu-arr-n tsu-num" }, "0");
      const sr = h("span", { class: "tsu-arr-sr" }, " places, " + (r.id === "all" ? "all regions" : r.label));
      const b = h("button", { type: "button", class: "tsu-arr-reg", "data-fk": "arr-region-" + r.id, "aria-pressed": "false",
        onclick: () => call("onRegion", r.id) }, code, " ", count, sr);
      regionBtns[r.id] = { b, count, sr };
      return b;
    }));

  const areaText = h("span", { class: "tsu-arr-areatext" });
  // Clears the area only; its words name what it shows next ("Show all of Washington").
  const areaBtn = h("button", { type: "button", class: "tsu-arr-btn", "data-fk": "arr-area-clear", onclick: () => {
    if (typeof c.onAreaClear === "function") c.onAreaClear(); else call("onRegion", S.m.region || "all");
  } }, "Show all places");
  const areaRow = h("p", { class: "tsu-arr-area", hidden: true }, areaText, areaBtn);

  // Small toggles: glyph, word and count on one line. What the word means is
  // read after the count (visually hidden), so the name starts with the
  // visible words (WCAG 2.5.3).
  const filterBtns = {};
  const filterGroup = h("div", { class: "tsu-arr-filters", role: "group", "aria-label": "Show only" },
    ["model", "coastal"].map((id) => {
      const glyph = id === "model" ? h("span", { class: "tsu-arr-g tsu-arr-g-dashed", "aria-hidden": "true" })
        : h("span", { class: "tsu-arr-disc", "aria-hidden": "true" });
      // The model filter's word in two lengths; the sheet shows one (ui/arrivals.css).
      const word = id === "model"
        ? h("span", { class: "tsu-arr-fw" }, h("span", { class: "tsu-arr-fw-long" }, MODEL_FILTER_WORDS.long), h("span", { class: "tsu-arr-fw-short" }, MODEL_FILTER_WORDS.short))
        : h("span", { class: "tsu-arr-fw" }, "Coastal alert");
      const count = h("span", { class: "tsu-arr-fn tsu-num" });
      const sr = h("span", { class: "tsu-arr-sr" });
      const b = h("button", { type: "button", class: "tsu-arr-filter tsu-arr-filter-" + id, "data-fk": "arr-filter-" + id, "aria-pressed": "false",
        onclick: () => setFilter(S.filter === id ? null : id, true) },
        glyph, h("span", { class: "tsu-arr-f1" }, word, " ", count), sr);
      filterBtns[id] = { b, count, sr, word, glyph };
      return b;
    }));

  const bar = h("div", { class: "tsu-arr-bar" }, regionGroup, h("div", { class: "tsu-arr-ctl" }, filterGroup, modeGroup), areaRow);

  // ---- the label line, sticky under the bar; then the rows ----------------------------

  const labelId = uid("label");
  const methodP = h("p", { class: "tsu-arr-method" });
  const officialP = h("p", { class: "tsu-arr-official", hidden: true });
  const withheldP = h("p", { class: "tsu-arr-withheld", hidden: true });
  const sticky = h("div", { class: "tsu-arr-sticky" },
    h("p", { class: "tsu-arr-label", id: labelId }, h("span", { class: "tsu-arr-g tsu-arr-g-dashed", "aria-hidden": "true" }), UNOFFICIAL_LABEL),
    methodP, officialP, withheldP);
  const nowLabel = h("b", null);
  const nowText = h("span", null);
  const nowLi = h("li", { class: "tsu-arr-now", "aria-hidden": "true", hidden: true }, nowLabel, " ", nowText);
  // One footnote for the panel: the rose marks and the wave-front line are the
  // model's (lib/levels.js MODEL_FOOTNOTE), after the rows. The list names it as part
  // of its own description, so it is said once with the list, never with every row.
  const footId = uid("foot");
  const footP = h("p", { class: "tsu-arr-foot", id: footId, "data-fk": "arr-model-foot" }, MODEL_FOOTNOTE);
  const list = h("ol", { class: "tsu-arr-list", "aria-label": LIST_LABEL, "aria-describedby": labelId + " " + footId }, nowLi);
  const emptyP = h("p", { class: "tsu-arr-empty", hidden: true });
  // The bar and the label line sit between the head and the scrolling rows:
  // outside the scroll box when only the rows scroll ("split"), sticky when
  // the whole component scrolls ("flow").
  const body = h("div", { class: "tsu-arr-body" }, list, emptyP, footP);
  const root = h("section", { class: "tsu-arr", "aria-labelledby": titleId, "data-fit": "split", "data-pin": "all" }, head, bar, sticky, body);

  // ---- rows -----------------------------------------------------------------------

  function makeRow(id) {
    const name = h("span", { class: "tsu-arr-name" });
    const q = h("span", { class: "tsu-arr-q", hidden: true });
    const rc = h("span", { class: "tsu-arr-rc" });
    const ws = h("span", { class: "tsu-arr-ws" });
    const we = h("span", { class: "tsu-arr-we" });
    // The status words change on the clock: one kept text node, written by
    // .data, so a tick never replaces nodes.
    const stText = doc.createTextNode("");
    const st = h("span", { class: "tsu-arr-st" }, stText);
    const l2 = h("span", { class: "tsu-arr-l2" }, st);
    // Real spaces between the pieces, so the row's text reads as words in
    // order ("Atka AK 7:15 to 7:36 pm AKST began ...") to a screen reader and
    // to the label-in-name check; in the flex lines they draw nothing.
    const btn = h("button", { type: "button", class: "tsu-arr-row", "data-fk": "arr-row-" + id, "data-id": id, tabindex: "-1" },
      h("span", { class: "tsu-arr-l1" },
        h("span", { class: "tsu-arr-who" }, name, " ", q, " ", rc),
        " ",
        h("span", { class: "tsu-arr-when tsu-num" }, ws, " ", we)),
      " ",
      l2);
    const li = h("li", { class: "tsu-arr-item", "data-id": id }, btn);
    return { id, li, btn, name, q, rc, ws, we, st, stText, l2, extras: [], c: { st: "" } };
  }

  function put(r, key, el, text) {
    if (r.c[key] === text) return;
    r.c[key] = text;
    el.textContent = text;
  }

  function extraNode(n) {
    if (n.kind === "badge") return h("span", { class: "tsu-arr-lvl tsu-arr-lvl-" + n.key }, n.text);
    // The model's words carry a mark in the wave-front line's colour of the band's
    // class (tsunami.css .tsu-model-mark), with its own text alternative; the words
    // beside it say the same, so the colour is never the only carrier.
    const glyph = n.kind === "model" && n.cls !== null && n.cls !== undefined
      ? h("span", { class: "tsu-model-mark", "data-cls": String(n.cls), role: "img", "aria-label": n.mark || "model mark" })
      : n.kind === "model" ? h("span", { class: "tsu-arr-g tsu-arr-g-dashed", "aria-hidden": "true" })
      : n.kind === "coastal" ? h("span", { class: "tsu-arr-disc", "data-cz": n.cz || null, "aria-hidden": "true" })
        : n.kind === "warn" ? h("span", { class: "tsu-arr-g tsu-arr-g-struck", "aria-hidden": "true" })
          : h("span", { class: "tsu-arr-g", "aria-hidden": "true" });
    return h("span", { class: "tsu-arr-x tsu-arr-x-" + n.kind }, glyph, n.text);
  }

  function patchBase(r, b) {
    put(r, "name", r.name, b.name);
    put(r, "q", r.q, b.qualifier || "");
    if (r.q.hidden !== !b.qualifier) r.q.hidden = !b.qualifier;
    put(r, "rc", r.rc, b.region || "");
    put(r, "ws", r.ws, b.on.start);
    put(r, "we", r.we, b.on.end);
    const untimed = !b.win.has;
    if (r.c.untimed !== untimed) { r.c.untimed = untimed; r.li.classList.toggle("is-untimed", untimed); }
    const items = [];
    if (b.badge) items.push({ kind: "badge", key: b.badge.key, text: b.badge.short });
    for (const n of b.notes) items.push(n);
    const sig = items.map((n) => n.kind + "/" + (n.key || n.sub || "") + "/" + (n.cz || "") + "/" + (n.cls === undefined ? "" : n.cls) + "/" + n.text).join("|");
    if (r.c.extras !== sig) {
      r.c.extras = sig;
      for (const e of r.extras) e.remove();
      // Each note after a space text node (see makeRow).
      r.extras = [];
      for (const n of items) r.extras.push(doc.createTextNode(" "), extraNode(n));
      for (const e of r.extras) r.l2.appendChild(e);
    }
    r.c.ver = -1;
  }

  function applyStatus(r, b, s, check) {
    if (r.c.st !== s.text) { r.c.st = s.text; r.stText.data = s.text; }
    if (r.st.hidden !== !s.text) r.st.hidden = !s.text;
    const emptyL2 = !s.text && !r.extras.length;
    if (r.l2.hidden !== emptyL2) r.l2.hidden = emptyL2;
    const aria = rowAria(b, s, check);
    if (r.c.aria !== aria) { r.c.aria = aria; r.btn.setAttribute("aria-label", aria); }
    r.c.ver = S.ver;
  }

  const NONE = { key: "none", text: "" };
  const HELD = { key: "withheld", text: "" };
  function statusOf(b, check) {
    if (!b.win.has) return NONE;
    return check.ok ? windowStatus(b.win, check.nowMs) : HELD;
  }

  // ---- data -----------------------------------------------------------------------

  function dayRefOf(m) {
    const ck = m.clock;
    if (ck && finite(ck.referenceMs)) return ck.referenceMs;
    return parseTime(m.state && m.state.server_time);
  }

  // The earthquake's origin time: a window that ends before it cannot be
  // right and is not shown (lib arrivalWindow). m.originMs when the conductor
  // passes it, else the state's event.
  function originOf(m) {
    return finite(m.originMs) ? m.originMs : originMsOf(m.state || null);
  }

  function rebuildData() {
    const m = S.m;
    const views = Array.isArray(m.views) ? m.views : [];
    const raw = rawGetter(m.rawById);
    const dayRef = dayRefOf(m);
    const origin = originOf(m);
    S.views = views;
    S.viewById = new Map(views.map((v) => [v.id, v]));
    S.quals = nameQualifiers(views);
    S.winById = new Map();
    for (const v of views) S.winById.set(v.id, arrivalWindow(raw(v.id), dayRef, origin));
    S.order = arrivalOrder(views, S.winById);
    const fresh = [];
    for (const v of views) {
      let r = S.rows.get(v.id);
      if (!r) { r = makeRow(v.id); S.rows.set(v.id, r); fresh.push(r); }
    }
    const keep = new Set(views.map((v) => v.id));
    for (const [id, r] of S.rows) {
      if (!keep.has(id)) { r.li.remove(); S.rows.delete(id); S.baseById.delete(id); }
    }
    rebase();
    reorder(fresh);
  }

  // Everything on a row that does not move with the clock (also on a Local | UTC change).
  function rebase() {
    const m = S.m;
    const raw = rawGetter(m.rawById);
    const ci = m.coastalIndex && typeof m.coastalIndex.get === "function" ? m.coastalIndex : null;
    for (const v of S.views) {
      const b = rowBase(v, raw(v.id), {
        win: S.winById.get(v.id), mode: S.mode, qualifier: S.quals.get(v.id),
        regionLevel: regionLevelOf(m.state, v.state), coastalEntry: ci ? ci.get(v.id) || null : null
      });
      S.baseById.set(v.id, b);
      patchBase(S.rows.get(v.id), b);
    }
    S.ver += 1;
  }

  // Put the row nodes in order with the fewest moves; never replaceChildren.
  function reorder(fresh) {
    if (fresh.length === S.order.length && fresh.length) {
      const frag = doc.createDocumentFragment();
      for (const id of S.order) frag.appendChild(S.rows.get(id).li);
      list.appendChild(frag);
    } else {
      let cursor = list.firstChild;
      for (const id of S.order) {
        const li = S.rows.get(id).li;
        while (cursor === nowLi) cursor = cursor.nextSibling;
        if (cursor === li) { cursor = cursor.nextSibling; continue; }
        list.insertBefore(li, cursor);
      }
    }
    S.nowRefId = undefined;
  }

  function focusedRowId() {
    const a = doc.activeElement;
    return a && list.contains(a) && a.getAttribute ? a.getAttribute("data-id") : null;
  }

  function applyVisibility() {
    const m = S.m;
    const keep = [S.selectedId, focusedRowId(), S.extraKeep].filter(Boolean);
    const ci = m.coastalIndex && typeof m.coastalIndex.get === "function" ? m.coastalIndex : null;
    S.listed = listedIds(S.views, { region: m.region || "all", area: m.area || null, text: S.text, filter: S.filter, coastalIndex: ci, keepIds: keep });
    S.scope = scopeViews(S.views, { region: m.region || "all", area: m.area || null });
    S.scopeCount = S.scope.length;
    const vis = [];
    let timed = 0;
    for (const id of S.order) {
      const r = S.rows.get(id);
      const show = S.listed.ids.has(id);
      if (r.c.shown !== show) { r.c.shown = show; r.li.hidden = !show; }
      if (show) { vis.push(id); if (S.winById.get(id).has) timed += 1; }
    }
    S.visible = vis;
    S.visIndex = new Map(vis.map((id, i) => [id, i]));
    S.names = vis.map((id) => S.viewById.get(id).name);
    S.timed = timed;
    S.nowRefId = undefined;
  }

  // Idempotent: a row made after the selection was set still gets its face.
  function applySelected(id) {
    const next = id || null;
    if (S.selectedId !== next) {
      const old = S.rows.get(S.selectedId);
      if (old) { old.btn.removeAttribute("aria-current"); old.li.classList.remove("is-selected"); }
      S.selectedId = next;
    }
    const r = S.rows.get(next);
    if (r && !r.li.classList.contains("is-selected")) { r.btn.setAttribute("aria-current", "true"); r.li.classList.add("is-selected"); }
  }

  // ---- the roving tab stop ----------------------------------------------------------

  function setTabStop(id) {
    if (S.tabId === id) { const r = S.rows.get(id); if (r && r.btn.tabIndex !== 0) r.btn.tabIndex = 0; return; }
    const old = S.rows.get(S.tabId);
    if (old) old.btn.tabIndex = -1;
    S.tabId = id;
    const r = S.rows.get(id);
    if (r) r.btn.tabIndex = 0;
  }

  // The first tab stop is the selected row, else the row the reader last
  // moved to, else the first row after the now line.
  function autoTabStop() {
    if (focusedRowId()) return;
    const vis = S.listed.ids;
    let id = null;
    if (S.selectedId && vis.has(S.selectedId)) id = S.selectedId;
    else if (!S.tabAuto && S.tabId && vis.has(S.tabId)) id = S.tabId;
    else if (S.visible.length) {
      const i = S.opened !== null && S.opened < S.visible.length ? S.opened : 0;
      id = S.visible[i];
    }
    setTabStop(id);
  }

  // ---- the now line -------------------------------------------------------------------

  function placeNowLine() {
    const check = S.check;
    if (!check.ok || !S.visible.length) {
      if (!nowLi.hidden) nowLi.hidden = true;
      S.opened = null;
      S.nowShown = false;
      return;
    }
    const opened = openedCount(S.visible, S.winById, check.nowMs);
    S.opened = opened;
    const v = nowLineView(check, { mode: S.mode, zone: nowZone(S.visible, S.winById, opened), opened, timed: S.timed });
    if (S.cache.nowLabel !== v.label) { S.cache.nowLabel = v.label; nowLabel.textContent = v.label + "."; }
    if (S.cache.nowText !== v.text) { S.cache.nowText = v.text; nowText.textContent = v.text; }
    const refId = opened < S.visible.length ? S.visible[opened] : null;
    if (refId !== S.nowRefId) {
      S.nowRefId = refId;
      list.insertBefore(nowLi, refId === null ? null : S.rows.get(refId).li);
    }
    if (nowLi.hidden) nowLi.hidden = false;
    S.nowShown = true;
  }

  // ---- keep the reader's place ------------------------------------------------------------

  function scroller() { return S.fit === "flow" ? root : body; }
  // What covers the top of the scroll box when the whole component scrolls:
  // the bar (while it is pinned) and the label line. The observer keeps it
  // current; before the first measure it is read directly.
  function stickyHeight() {
    if (S.fit !== "flow") return 0;
    if (S.stickyH) return S.stickyH;
    return (S.pin === "all" ? bar.offsetHeight : 0) + (sticky.hidden ? 0 : sticky.offsetHeight);
  }

  // Where the stuck label ends, to the fraction of a pixel: it sticks at
  // --tsu-arr-bar-h (S.barTop, whole pixels) and is as tall as laid out.
  function stickyEdge() {
    if (S.fit !== "flow") return 0;
    return S.barTop + (sticky.hidden ? 0 : sticky.getBoundingClientRect().height);
  }

  function rowTop(sc, scRect, li) {
    const r = li.getBoundingClientRect();
    return { top: r.top - scRect.top + sc.scrollTop, height: r.height };
  }

  // The first listed row whose bottom is below the sticky line, found by a
  // binary search (a handful of reads, never one per row). Offsets are kept
  // from the label's edge, so a label that changes height keeps the row
  // under it. `nowOff` is the now line's offset when it sits at the edge,
  // right above that row.
  function captureAnchor() {
    const sc = scroller();
    if (!sc || !S.visible.length || sc.scrollTop <= 0 || sc.scrollHeight <= sc.clientHeight + 1) return null;
    const scRect = sc.getBoundingClientRect();
    const edge = sc.scrollTop + stickyEdge();
    let lo = 0;
    let hi = S.visible.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = rowTop(sc, scRect, S.rows.get(S.visible[mid]).li);
      if (t.top + t.height > edge) { found = mid; hi = mid - 1; } else lo = mid + 1;
    }
    if (found < 0) return null;
    const id = S.visible[found];
    const li = S.rows.get(id).li;
    const t = rowTop(sc, scRect, li);
    let nowOff = null;
    if (!nowLi.hidden && li.previousElementSibling === nowLi) {
      const n = rowTop(sc, scRect, nowLi);
      if (n.top + n.height > edge) nowOff = n.top - edge;
    }
    return { id, off: t.top - edge, nowOff, sc };
  }

  // Puts the anchor back at its offset from the label's edge. The now line
  // keeps its place while it still stands above the row; when it moved (a
  // window opened), the row takes the now line's place, so no row is left
  // half under the label.
  function restoreAnchor(a) {
    if (!a || a.sc !== scroller()) return;
    let id = a.id;
    if (!S.visIndex.has(id)) {
      const at = S.order.indexOf(id);
      id = null;
      for (let i = at + 1; i < S.order.length && at >= 0; i += 1) if (S.visIndex.has(S.order[i])) { id = S.order[i]; break; }
      if (id === null) return;
    }
    const sc = a.sc;
    const scRect = sc.getBoundingClientRect();
    const li = S.rows.get(id).li;
    const edge = stickyEdge();
    // A line that sat at the edge (under it by less than a pixel, from
    // rounding) is put back at the edge, so rounding never builds up.
    const off = a.nowOff !== null ? a.nowOff : a.off;
    const keep = off > -1 && off < 0 ? 0 : off;
    let want;
    if (a.nowOff !== null && !nowLi.hidden && li.previousElementSibling === nowLi) want = rowTop(sc, scRect, nowLi).top - edge - keep;
    else want = rowTop(sc, scRect, li).top - edge - keep;
    want = Math.max(0, Math.round(want));
    if (Math.abs(sc.scrollTop - want) >= 1) sc.scrollTop = want;
  }

  // While the bar and label stick over the top of the box ("flow"), the
  // browser's own scroll anchoring holds a row under the bar in place, not
  // the one at the label's edge: rows that change height between the two
  // (fonts arriving, a wrap, new words) leave a row half under the label.
  // So the component keeps the row at the edge itself: noted after each of
  // its own scrolls and the reader's, put back whenever the list changes size.
  function noteAnchor() {
    S.anchor = S.fit === "flow" ? captureAnchor() : null;
  }
  function holdAnchor() {
    if (S.destroyed || S.fit !== "flow" || !S.anchor) return;
    restoreAnchor(S.anchor);
    noteAnchor();
  }

  // ---- head, sticky line, empty state ---------------------------------------------------------

  function putText(key, el, text) {
    if (S.cache[key] === text) return;
    S.cache[key] = text;
    el.textContent = text;
  }

  function patchHead() {
    const m = S.m;
    const region = m.region || "all";
    // Before the places arrive (or when they failed) a count is unknown, not 0.
    const known = m.sitesLoaded === undefined ? S.views.length > 0 : !!m.sitesLoaded;
    for (const cell of regionCells(S.views, region)) {
      const r = regionBtns[cell.id];
      if (!r) continue;
      const pressed = cell.pressed ? "true" : "false";
      if (r.b.getAttribute("aria-pressed") !== pressed) r.b.setAttribute("aria-pressed", pressed);
      putText("rn-" + cell.id, r.count, known ? String(cell.count) : "");
      putText("rs-" + cell.id, r.sr, known ? cell.srText : ", " + cell.label);
    }
    const area = m.area || null;
    const al = areaLine(area, region);
    if (areaRow.hidden !== !al) areaRow.hidden = !al;
    if (al) { putText("area", areaText, al.text); putText("areab", areaBtn, al.button); }
    const ci = m.coastalIndex && typeof m.coastalIndex.get === "function" ? m.coastalIndex : null;
    const fc = filterCells(S.scope || [], ci);
    for (const id of ["model", "coastal"]) {
      const f = filterBtns[id];
      const cell = fc[id];
      const pressed = S.filter === id ? "true" : "false";
      if (f.b.getAttribute("aria-pressed") !== pressed) f.b.setAttribute("aria-pressed", pressed);
      putText("fn-" + id, f.count, known ? String(cell.count) : "");
      if (id === "coastal") {
        const cz = known && cell.product ? cell.product : null;
        if ((f.glyph.getAttribute("data-cz") || null) !== cz) {
          if (cz) f.glyph.setAttribute("data-cz", cz);
          else f.glyph.removeAttribute("data-cz");
        }
      }
      putText("fs-" + id, f.sr, known ? cell.sr : filterUnknownText(m.sitesError));
    }
    for (const id of ["local", "utc"]) {
      const pressed = S.mode === id ? "true" : "false";
      if (modeBtns[id].getAttribute("aria-pressed") !== pressed) modeBtns[id].setAttribute("aria-pressed", pressed);
    }
    const loaded = m.sitesLoaded === undefined ? S.views.length > 0 : !!m.sitesLoaded;
    const count = loaded && S.views.length
      ? countLine({ matched: S.listed.matched, kept: S.listed.kept, scopeCount: S.scopeCount, region, area, filter: S.filter })
      : "";
    putText("count", countP, count);
    if (countP.hidden !== !count) countP.hidden = !count;
    // As the payload's error text says it (the windows may be missing or out
    // of date), never "unavailable" over a list of windows.
    const err = m.modelError ? String(m.modelError) : "";
    if (errP.hidden !== !err) errP.hidden = !err;
    if (err && S.cache.err !== err) {
      S.cache.err = err;
      while (errP.firstChild) errP.removeChild(errP.firstChild);
      errP.appendChild(h("span", { class: "tsu-arr-g tsu-arr-g-struck", "aria-hidden": "true" }));
      errP.appendChild(h("span", null, err));
    }
    patchClock();
  }

  function patchClock() {
    const loaded = S.views.length > 0;
    const text = loaded ? clockLine(S.check) : "";
    putText("clock", clockP, text);
    if (clockP.hidden !== !text) clockP.hidden = !text;
    const held = loaded && !S.check.ok ? S.check.reason : "";
    putText("held", withheldP, held);
    if (withheldP.hidden !== !held) withheldP.hidden = !held;
  }

  function patchSticky() {
    const m = S.m;
    putText("method", methodP, methodLine(S.views));
    const region = m.region || "all";
    const off = !m.state && m.loading ? null : officialRegionsText(m.state || null, region === "all" ? ALL_REGIONS : [region]);
    putText("official", officialP, off || "");
    if (officialP.hidden !== !off) officialP.hidden = !off;
  }

  function patchEmpty() {
    const m = S.m;
    const none = !S.visible.length;
    const loaded = m.sitesLoaded === undefined ? S.views.length > 0 : !!m.sitesLoaded;
    const text = none ? emptyText({
      loading: !!m.loading, sitesLoaded: loaded, sitesError: m.sitesError || null, total: S.views.length,
      scopeCount: scopeViews(S.views, { region: m.region || "all", area: m.area || null, text: S.text }).length,
      text: S.text, filter: S.filter, region: m.region || "all", area: m.area || null
    }) : "";
    putText("empty", emptyP, text);
    if (emptyP.hidden !== !none) emptyP.hidden = !none;
    if (list.hidden !== none) list.hidden = none;
    if (sticky.hidden !== none) sticky.hidden = none;
  }

  // ---- the clock -----------------------------------------------------------------------------

  function freshCheck(nowMs) {
    const check = clockCheck(S.m.clock);
    if (check.ok && finite(nowMs)) check.nowMs = nowMs;
    return check;
  }

  // Status words for the listed rows and the now line. A hidden row keeps its
  // last words (r.c.ver and r.c.st say how stale they are) and is brought up
  // to date by refilter() the moment a filter shows it again, so a tick costs
  // the listed rows only.
  function runClock(check, withAnchor) {
    S.check = check;
    const writes = [];
    for (const id of S.visible) {
      const r = S.rows.get(id);
      const b = S.baseById.get(id);
      const s = statusOf(b, check);
      if (r.c.st !== s.text || r.c.ver !== S.ver || r.c.okClock !== check.ok) { r.c.okClock = check.ok; writes.push([r, b, s]); }
    }
    const opened = check.ok && S.visible.length ? openedCount(S.visible, S.winById, check.nowMs) : null;
    const lineMoves = opened !== S.opened || check.ok !== S.nowShown || S.nowRefId === undefined;
    // The browser's own anchoring keeps a node at the top of the box in
    // place. While the bar and label stick over that top ("flow"), the row
    // the reader sees at the label's edge is what must stay, so the
    // component anchors there itself.
    const keyed = !nativeAnchor || stickyHeight() > 0;
    const a = withAnchor && keyed && (writes.length || lineMoves) ? captureAnchor() : null;
    for (const w of writes) applyStatus(w[0], w[1], w[2], check);
    placeNowLine();
    if (lineMoves) autoTabStop();
    patchClock();
    restoreAnchor(a);
    if (a) noteAnchor();
  }

  // ---- public ---------------------------------------------------------------------------------

  function update(model) {
    if (S.destroyed) return;
    const m = model || {};
    const p = S.m;
    if (S.inited && MODEL_KEYS.every((k) => p[k] === m[k])) return;
    const dataChanged = !S.inited || p.views !== m.views || p.rawById !== m.rawById || p.coastalIndex !== m.coastalIndex ||
      p.state !== m.state || p.clock !== m.clock || p.originMs !== m.originMs;
    // A new region or area is a new list: it opens at "now" like the first
    // one. A refresh with the same scope keeps the reader's row.
    const scopeChanged = S.inited && ((p.region || "all") !== (m.region || "all") || (p.area || null) !== (m.area || null));
    const a = S.inited && !scopeChanged ? captureAnchor() : null;
    S.m = m;
    S.inited = true;
    // Faint model marks (lib/winddown.js): the row's model words turn from the
    // model's ink to muted ink and its mark takes the faint colours (ui/arrivals.css,
    // tsunami.css); nothing else changes.
    const faint = m.modelFaint === true ? "faint" : "full";
    if (root.getAttribute("data-model") !== faint) root.setAttribute("data-model", faint);
    if (dataChanged) rebuildData();
    applySelected(m.selectedId);
    applyVisibility();
    runClock(freshCheck(null), false);
    patchHead();
    patchSticky();
    patchEmpty();
    autoTabStop();
    if (scopeChanged) goNow(); else { restoreAnchor(a); noteAnchor(); }
  }

  function tick(nowMs) {
    if (S.destroyed || !S.inited) return;
    runClock(freshCheck(nowMs), true);
  }

  // A filter only shows and hides rows. Rows it shows again get their words
  // brought up to the last clock check (only those whose words differ are
  // written), then the now line moves.
  function refilter() {
    const a = captureAnchor();
    applyVisibility();
    runClock(S.check, false);
    patchHead();
    patchEmpty();
    autoTabStop();
    restoreAnchor(a);
    noteAnchor();
  }

  // A filter shows a new set of places: the list goes to its now line, never
  // to the oldest rows (desk-9). Focus stays on the button that was pressed.
  function setFilter(id, fromUser) {
    const next = id === "model" || id === "coastal" ? id : null;
    if (next === S.filter) return;
    S.filter = next;
    if (!S.inited) return;
    applyVisibility();
    runClock(S.check, false);
    patchHead();
    patchEmpty();
    autoTabStop();
    goNow();
    if (fromUser) call("onChange");
  }

  function setMode(id, fromUser) {
    const next = id === "utc" ? "utc" : "local";
    if (next === S.mode) return;
    S.mode = next;
    if (!S.inited) { patchHead(); return; }
    const a = captureAnchor();
    rebase();
    runClock(S.check.ok ? S.check : freshCheck(null), false);
    S.nowRefId = undefined;
    placeNowLine();
    patchHead();
    restoreAnchor(a);
    noteAnchor();
    if (fromUser) call("onChange");
  }

  function setSelected(id, opts) {
    if (S.destroyed) return;
    applySelected(id);
    if (S.inited && id && !S.listed.ids.has(id)) refilter();
    else autoTabStop();
    if (opts && opts.reveal && id) reveal(id);
  }

  function setHover(id) {
    const next = id || null;
    if (S.hoverId === next) return;
    const old = S.rows.get(S.hoverId);
    if (old) old.li.classList.remove("is-hover");
    S.hoverId = next;
    const r = S.rows.get(next);
    if (r) r.li.classList.add("is-hover");
  }

  // Scroll the row into view inside the list only (never the page).
  function reveal(id) {
    measureFit();
    const r = S.rows.get(id);
    const sc = scroller();
    if (!r || r.li.hidden || !sc || sc.scrollHeight <= sc.clientHeight + 1) return;
    const t = rowTop(sc, sc.getBoundingClientRect(), r.li);
    const sh = stickyHeight();
    const viewTop = sc.scrollTop + sh;
    const viewBottom = sc.scrollTop + sc.clientHeight;
    if (t.top < viewTop) sc.scrollTop = Math.max(0, t.top - sh - 8);
    else if (t.top + t.height > viewBottom) sc.scrollTop = t.top + t.height - sc.clientHeight + 8;
  }

  // Put the now line at the top of the list's scroll box (under the sticky
  // label), so "who is next" is in view and the opened rows are one scroll up.
  // For the first time the list shows data; never on a refresh.
  function scrollToNow() {
    measureFit();
    const sc = scroller();
    if (S.destroyed || !S.nowShown || nowLi.hidden || !sc || sc.scrollHeight <= sc.clientHeight + 1) return false;
    const scRect = sc.getBoundingClientRect();
    const t = rowTop(sc, scRect, nowLi);
    // The label's edge as laid out (fractional), not the rounded heights the
    // observer keeps; rounded up, so no line of the row above shows under it.
    const sh = stickyEdge();
    let want = Math.max(0, Math.ceil(t.top - sh));
    // Near the end of the list (every window opened) the box cannot scroll
    // that far, and the browser's clamp would leave a row half under the
    // label. Stop instead where a row starts right under the label.
    const max = sc.scrollHeight - sc.clientHeight;
    if (want > max) want = Math.max(0, Math.ceil(rowStartAbove(sc, scRect, max + sh) - sh));
    if (Math.abs(sc.scrollTop - want) >= 1) sc.scrollTop = want;
    // Fonts arriving or new words may still change heights: the row now at
    // the label's edge is held there (holdAnchor).
    noteAnchor();
    return true;
  }

  // The top of the listed row or now line that the edge (a scroll offset)
  // falls inside, or the edge itself when it falls between two. Walks up from
  // the end of the list: the edge is within one box height of it.
  function rowStartAbove(sc, scRect, edge) {
    for (let li = list.lastElementChild; li; li = li.previousElementSibling) {
      if (li.hidden || !li.getClientRects().length) continue;
      const r = rowTop(sc, scRect, li);
      if (r.top <= edge) return r.top + r.height > edge ? r.top : edge;
    }
    return edge;
  }

  // After what is listed changed (a filter, a region, an area): the now line
  // of the new list under the sticky part, or the top of the list when it has
  // no now line. Works while the phone panel is closed too (it keeps its
  // layout), so the list is at "now" when it opens.
  function goNow() {
    if (S.destroyed || !root.isConnected) return;
    if (scrollToNow()) return;
    const sc = scroller();
    if (sc && sc.scrollTop !== 0) sc.scrollTop = 0;
    noteAnchor();
  }

  // Move keyboard focus to a place's row and say whether it worked. A list
  // that is not on screen (the phone's Arrival times panel closed, or any
  // display: none above it) cannot take focus: false at once and nothing
  // changes, so the caller can send focus somewhere the reader can see.
  function focusRow(id) {
    if (S.destroyed || !S.rows.has(id) || !root.isConnected || !root.getClientRects().length) return false;
    const kept = !S.listed.ids.has(id);
    if (kept) { S.extraKeep = id; refilter(); }
    const r = S.rows.get(id);
    r.btn.focus({ preventScroll: true });
    if (doc.activeElement !== r.btn) {
      // Not focusable after all (inert or invisible above): undo the keep.
      if (kept && S.extraKeep === id) { S.extraKeep = null; refilter(); }
      return false;
    }
    setTabStop(id);
    S.tabAuto = false;
    reveal(id);
    return true;
  }

  function setFilterText(text) {
    const t = String(text || "");
    if (t === S.text) return;
    S.text = t;
    if (S.inited) refilter();
  }

  // ---- events ------------------------------------------------------------------------------------

  list.addEventListener("pointerdown", (ev) => { S.down = { x: ev.clientX, y: ev.clientY }; });
  list.addEventListener("click", (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest(".tsu-arr-row") : null;
    if (!btn || !list.contains(btn)) return;
    const d = S.down;
    S.down = null;
    // A drag to copy a time selects text, not the place.
    if (ev.detail > 0 && d && Math.abs(ev.clientX - d.x) + Math.abs(ev.clientY - d.y) > 6) return;
    const sel = win && win.getSelection ? win.getSelection() : null;
    if (ev.detail > 0 && sel && !sel.isCollapsed && sel.toString().trim() && btn.contains(sel.anchorNode)) return;
    const id = btn.getAttribute("data-id");
    setTabStop(id);
    S.tabAuto = false;
    call("onSelect", id);
  });

  list.addEventListener("keydown", (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest(".tsu-arr-row") : null;
    if (!btn || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const id = btn.getAttribute("data-id");
    const i = S.visIndex.has(id) ? S.visIndex.get(id) : -1;
    const next = moveIndex(ev.key, i, S.visible.length, 10);
    if (next !== null) { ev.preventDefault(); focusIndex(next); return; }
    if (ev.key && ev.key.length === 1 && ev.key !== " ") {
      const t = ev.timeStamp;
      S.typeBuf = (t - S.typeAt > 800 ? "" : S.typeBuf) + ev.key;
      S.typeAt = t;
      const j = typeAhead(S.names, i, S.typeBuf);
      if (j >= 0) { ev.preventDefault(); focusIndex(j); }
    }
  });

  // The list moves only as far as the row needs, and never leaves it under
  // the stuck bar and label (the browser's own focus scrolling does not know
  // the sticky height in every case: 1280x720 left rows under the bar).
  function focusIndex(i) {
    const id = S.visible[i];
    if (!id) return;
    setTabStop(id);
    S.tabAuto = false;
    S.rows.get(id).btn.focus({ preventScroll: true });
    reveal(id);
  }

  list.addEventListener("focusin", (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest(".tsu-arr-row") : null;
    if (!btn) return;
    const id = btn.getAttribute("data-id");
    setTabStop(id);
    let kb = false;
    try { kb = btn.matches(":focus-visible"); } catch (err) { kb = false; }
    if (kb) {
      // Tab into the list: the row is shown clear of the stuck bar.
      reveal(id);
      S.focusHover = true;
      call("onHover", id);
    }
  });
  list.addEventListener("focusout", (ev) => {
    const to = ev.relatedTarget;
    if (to && list.contains(to)) return;
    if (S.extraKeep) { S.extraKeep = null; }
    if (S.focusHover) { S.focusHover = false; call("onHover", null); }
  });
  list.addEventListener("pointerover", (ev) => {
    if (ev.pointerType !== "mouse") return;
    const btn = ev.target && ev.target.closest ? ev.target.closest(".tsu-arr-row") : null;
    const id = btn ? btn.getAttribute("data-id") : null;
    if (id === S.listHover) return;
    S.listHover = id;
    call("onHover", id);
  });
  list.addEventListener("pointerleave", () => {
    if (S.listHover === null) return;
    S.listHover = null;
    call("onHover", null);
  });

  // The head, bar and label stay and only the rows scroll while the rows keep
  // a fair part of the box (a tall rail: see listFit). Otherwise the whole
  // component scrolls ("flow"): the head scrolls away, and the bar and the
  // label line stick. When bar and label together would take over half the
  // box (200 percent text, a short box) only the label sticks ("label"): the
  // rows keep the room, the bar is one scroll up, and the label, which rule 2
  // needs in view beside every window, still sticks. None of these heights
  // depends on the fit or the pin, so the two cannot flip each other.
  function measureFit() {
    if (S.destroyed) return;
    const rh = root.clientHeight;
    const bh = bar.offsetHeight;
    const sh = sticky.hidden ? 0 : sticky.offsetHeight;
    let fontPx = 14;
    try { fontPx = parseFloat(win.getComputedStyle(root).fontSize) || 14; } catch (err) { fontPx = 14; }
    const fit = listFit({ box: rh, head: head.offsetHeight, sticky: bh + sh, fontPx, current: S.fit });
    if (fit !== S.fit) {
      S.fit = fit;
      root.setAttribute("data-fit", fit);
      // While the whole component scrolls, the component anchors at the
      // label's edge itself (holdAnchor); the browser's anchoring, which
      // holds a row under the bar, would undo it. The rows' box ("split")
      // keeps the browser's.
      root.style.setProperty("overflow-anchor", fit === "flow" ? "none" : "");
      S.anchor = null;
    }
    const pin = fit === "flow" && rh > 0 && bh + sh > rh / 2 ? "label" : "all";
    if (pin !== S.pin) { S.pin = pin; root.setAttribute("data-pin", pin); }
    const barTop = pin === "all" ? bh : 0;
    if (barTop !== S.barTop) { S.barTop = barTop; root.style.setProperty("--tsu-arr-bar-h", barTop + "px"); }
    const covered = fit === "flow" ? barTop + sh : 0;
    if (covered !== S.stickyH) { S.stickyH = covered; root.style.setProperty("--tsu-arr-sticky-h", covered + "px"); }
  }
  const ro = win && typeof win.ResizeObserver === "function" ? new win.ResizeObserver(() => { measureFit(); holdAnchor(); }) : null;
  if (ro) { ro.observe(root); ro.observe(head); ro.observe(bar); ro.observe(sticky); ro.observe(list); }
  // Any scroll (the reader's, focus, the browser's) notes the row at the
  // label's edge again. The browser sends at most one scroll event a frame,
  // after the frame's own resize work, so the row noted is the one shown.
  root.addEventListener("scroll", () => { if (!S.destroyed && S.fit === "flow") noteAnchor(); }, { capture: true, passive: true });

  function destroy() {
    S.destroyed = true;
    if (ro) ro.disconnect();
  }

  return {
    el: root,
    update,
    tick,
    setSelected,
    setHover,
    focusRow,
    visibleIds: () => S.visible.slice(),
    setFilterText,
    scrollToNow,
    setFilter: (id) => setFilter(id, false),
    setMode: (id) => setMode(id, false),
    getView: () => ({ filter: S.filter, mode: S.mode, text: S.text, fit: S.fit, pin: S.pin }),
    destroy
  };
}
