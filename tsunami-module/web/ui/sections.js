// The sections below the first screen: official alerts and hazards, official
// status and model, emergency contacts, quick resources, data sources and the
// footer. One element per section; the conductor places them (the gauge
// section goes between compare and contacts).
//
//   const sec = createSections({ doc, win, h, svgIcon, reducedMotion, onRetry });
//   sec.els.alerts, sec.els.compare, sec.els.contacts, sec.els.resources, sec.els.sources, sec.els.footer
//   sec.els.safety   the safety line and 911. It starts as the first child of
//                    els.alerts; placed as the first child of .tsu-pg instead,
//                    it leaves the section and spans the whole row.
//   sec.update({ state, region, loading, loadErrors, conn, coastalIndex, resources, resourcesState,
//                resourceRegion, views, sites, sitesMeta, basemap, buildings, apiBase })
//   buildings: the /buildings payload (Data sources and the footer credit);
//   apiBase: the page's data folder, which the database's file links are relative to.
//
// Every link that opens a new tab says so to a screen reader. Closed
// disclosures print open (the print sheet, and beforeprint for engines
// without ::details-content).
//
// The DOM is built once. update() computes a signature for each part of each
// section and rebuilds only the parts whose words changed; inside a part that
// changes, keyboard focus (data-fk) and open disclosures are kept, and the
// reader's place on the page is held (see "keeping the reader's place"). The
// alert filter and which disclosures are open live here and survive update().
// No requests, no storage, no timers, no device clock: every time shown is a
// record time from the payload, with its zone.

import { UNOFFICIAL_LABEL } from "../lib/levels.js";
import { fmtNumber, fmtText, isNumber } from "../lib/format.js";
import { fmtUtc } from "../lib/time.js";
import { alertBannerView, modelErrorText } from "../lib/status.js";
import { coastalView, tidyHeadline } from "../lib/ui.js";
import { COASTAL_SEPARATE, coastalAbsenceView, coastalCountText, coastalCounts } from "../lib/coastal.js";
import { EMERGENCY_LINE, SHAKING_LINE, resourcesView } from "../lib/resources.js";
import { regionLabel } from "../lib/sites.js";
import {
  SOURCE_LINKS, alertSegmentsView, areaParts, coastalLinkNames, compareTableView, contactLinkNames, footerView,
  buildingsSourceView, loadErrorView, mapLayerLines, regionWords, secondMessageView, slug, sourceRowsView, uniqueKeys
} from "../lib/sectionviews.js";

const CHEVRON = "M6 9l6 6 6-6";
const TSUNAMI_GOV = "https://www.tsunami.gov";
// Said to a screen reader after the name of every link that opens a new tab.
const NEW_TAB = " (opens in a new tab)";
let seq = 0;

export function createSections(ctx) {
  const doc = ctx.doc;
  const h = ctx.h;
  const win = ctx.win || doc.defaultView;
  const n = ++seq;
  // Component state: the alert filter, the open disclosures, the last
  // signature of each part, the last words of the live line, and whether a
  // print is under way (disclosures opened for it are not the reader's).
  const st = { filter: "all", open: new Map(), sig: Object.create(null), statusWords: null, destroyed: false, printing: null };

  // ---- small builders ------------------------------------------------------------

  function put(el, kids) {
    for (const k of kids) {
      if (k === null || k === undefined || k === false) continue;
      if (Array.isArray(k)) put(el, k);
      else el.appendChild(k.nodeType ? k : doc.createTextNode(String(k)));
    }
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  // Every write below goes through these helpers, and each one calls touch()
  // first, so the reader's place is read before the first change of an update.
  function setText(el, text) {
    const t = text === null || text === undefined ? "" : String(text);
    if (el.textContent !== t) { touch(); el.textContent = t; }
  }

  function setAttr(el, name, value) {
    if (value === null || value === undefined) { if (el.hasAttribute(name)) { touch(); el.removeAttribute(name); } return; }
    if (el.getAttribute(name) !== String(value)) { touch(); el.setAttribute(name, String(value)); }
  }

  function setHidden(el, hidden) {
    if (el.hidden !== !!hidden) { touch(); el.hidden = !!hidden; }
  }

  function setClass(el, name, on) {
    if (el.classList.contains(name) !== !!on) { touch(); el.classList.toggle(name, !!on); }
  }

  function chevron() {
    if (typeof ctx.svgIcon !== "function") return null;
    const s = ctx.svgIcon(CHEVRON);
    s.setAttribute("class", "tsu-pg-chev");
    return s;
  }

  // A link that opens the agency's own page in a new tab. `fk` is its stable
  // key; `name` is its accessible name when the visible words repeat on the
  // page. Either way the name ends "(opens in a new tab)": at the end of the
  // aria-label, which starts with the visible words, or, without one, in
  // hidden words after the visible ones.
  function link(url, text, fk, name, cls) {
    return h("a", {
      href: url, rel: "noopener noreferrer", target: "_blank", class: cls || "tsu-pg-a", "data-fk": fk,
      "aria-label": name ? name + NEW_TAB : null
    }, text, name ? null : h("span", { class: "tsu-pg-sr" }, NEW_TAB));
  }

  function lvl(key, text) {
    return h("span", { class: "tsu-pg-lvl", "data-level": key }, text);
  }

  function glyph(kind, tone) {
    return h("span", { class: "tsu-pg-glyph", "data-glyph": kind, "data-tone": tone || "ink", "aria-hidden": "true" });
  }

  function swatch(kind, product) {
    return h("span", { class: "tsu-pg-swatch", "data-kind": kind === "warning" ? "warning" : "other", "data-cz": product || null, "aria-hidden": "true" });
  }

  function meta(text, cls) {
    return h("p", { class: "tsu-pg-meta" + (cls ? " " + cls : "") }, text);
  }

  // A disclosure whose open state is remembered by key across rebuilds.
  function disclosure(key, summaryKids, bodyKids, defaultOpen, cls) {
    const sum = h("summary", { class: "tsu-pg-sum", "data-fk": "det-" + key }, h("span", { class: "tsu-pg-sum-text" }, summaryKids), chevron());
    const d = h("details", { class: "tsu-pg-det" + (cls ? " " + cls : "") }, sum, h("div", { class: "tsu-pg-det-body" }, bodyKids));
    const open = st.open.has(key) ? st.open.get(key) : !!defaultOpen;
    if (open) d.open = true;
    // Rebuilt while a print is under way: open for paper, closed again after.
    else if (st.printing) { d.setAttribute("data-tsu-print-open", ""); d.open = true; }
    // The state is read when the event runs (toggle events are queued), so a
    // disclosure opened for print and closed again records what it is now.
    d.addEventListener("toggle", () => { if (!st.destroyed && !st.printing) st.open.set(key, d.open); });
    return d;
  }

  function section(key, title, tag) {
    const id = "tsu-pg-" + key + "-h-" + n;
    const h2 = h("h2", { class: "tsu-pg-h2", id, tabindex: "-1" }, title);
    const el = h(tag || "section", { class: "tsu-pg-sec tsu-pg-" + key, "aria-labelledby": id, "data-section": key }, h2);
    return { el, h2 };
  }

  function byFk(root, key) {
    return key ? root.querySelector("[data-fk=\"" + String(key).replace(/[^a-z0-9-]/g, "") + "\"]") : null;
  }

  // Rebuild a part without losing keyboard focus from inside it: the control
  // with the same data-fk takes it back. When that control is gone, focus goes
  // to the section heading, never the body. Scrolling is not touched here: the
  // reader's place is held once for the whole update (below).
  function keepFocus(el, render, fallback) {
    const a = doc.activeElement;
    const had = !!(a && a !== el && el.contains(a));
    const key = had ? a.getAttribute("data-fk") : null;
    render();
    if (!had) return;
    const target = byFk(el, key) || fallback || null;
    if (target && doc.activeElement !== target) target.focus({ preventScroll: true });
  }

  function patch(name, el, sig, render, fallback) {
    if (st.sig[name] === sig) return false;
    st.sig[name] = sig;
    touch();
    keepFocus(el, () => { clear(el); put(el, [render()]); }, fallback);
    return true;
  }

  // ---- keeping the reader's place --------------------------------------------------
  // A refresh never moves the reader (rule 10). Before the first write of an
  // update (or of a filter press), the place is read once: the focused control
  // when it is in view, otherwise the first element at or below the top of the
  // view, with its chain of ancestors up to its section and their heights. After
  // the last write, the first link of that chain still on the page (a rebuilt
  // control is found again by its data-fk; a rebuilt part falls back to the part
  // itself) goes back to the same height with one scroll. The browser's own
  // scroll anchoring cannot be relied on: Safari has none, and Chromium's gives
  // up when two parts of one section change in the same update. Where it did
  // work, the heights read after the writes already include it, so the two never
  // add up. An update with nothing to change reads and writes nothing.

  let txn = null;

  function begin() {
    if (txn) return false;
    txn = { read: false, place: null };
    return true;
  }

  function touch() {
    if (!txn || txn.read) return;
    txn.read = true;
    txn.place = readPlace();
  }

  function finish(own) {
    if (!own) return;
    const t = txn;
    txn = null;
    if (t && t.place) putPlace(t.place);
  }

  function isDocScroller(sc) {
    return sc === doc.scrollingElement || sc === doc.documentElement || sc === doc.body;
  }

  function scrollParent(el) {
    const win = ctx.win || doc.defaultView;
    for (let p = el.parentElement; p && p !== doc.body && p !== doc.documentElement; p = p.parentElement) {
      const oy = win.getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll" || oy === "overlay") && p.scrollHeight > p.clientHeight) return p;
    }
    return doc.scrollingElement || doc.documentElement;
  }

  // The visible band of the scroller, in viewport coordinates.
  function viewOf(sc) {
    if (isDocScroller(sc)) return { top: 0, bottom: doc.documentElement.clientHeight };
    const r = sc.getBoundingClientRect();
    return { top: r.top + sc.clientTop, bottom: r.top + sc.clientTop + sc.clientHeight };
  }

  function shown(r) {
    return r.width > 0 || r.height > 0;
  }

  // The first block of words the reader sees: going down only into elements
  // that reach into the view, the first leaf (no element children) that is
  // at least half below the top edge. A heading with only its last pixels in
  // view is passed over for the line under it.
  function firstWordsInView(list, view, depth) {
    for (const k of list) {
      if (!k || k.nodeType !== 1) continue;
      const r = k.getBoundingClientRect();
      if (!shown(r) || r.bottom <= view.top || r.top >= view.bottom) continue;
      if (!k.children.length || depth > 30) {
        if (r.top + r.height / 2 > view.top) return k;
        continue;
      }
      const inner = firstWordsInView(k.children, view, depth + 1);
      if (inner) return inner;
      if (r.top >= view.top) return k;
    }
    return null;
  }

  function words(e) {
    return String(e.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300);
  }

  // Words that occur once in the section, under that tag: such a block can be
  // found again after its part is rebuilt around it.
  function onlyOne(sec, tag, text) {
    let found = null;
    for (const x of sec.querySelectorAll(tag)) {
      if (words(x) !== text) continue;
      if (found) return null;
      found = x;
    }
    return found;
  }

  // The anchor and up to six more blocks of words below it, in view, whose
  // words are found once in the section. When a part is rebuilt and the
  // anchor's own words changed (a status from "OK" to "Stale"), the next
  // block that is still there holds the place.
  function wordBlocks(sec, from, view) {
    const out = [];
    // How often each block of words occurs in the section, counted once per
    // tag, so the cost does not grow with the number of blocks looked at.
    const counts = new Map();
    const countOf = (tag, text) => {
      let m = counts.get(tag);
      if (!m) {
        m = new Map();
        for (const x of sec.querySelectorAll(tag)) { const w = words(x); m.set(w, (m.get(w) || 0) + 1); }
        counts.set(tag, m);
      }
      return m.get(text) || 0;
    };
    const walker = doc.createTreeWalker(sec, 1);
    walker.currentNode = from;
    let n = from;
    for (let steps = 0; n && steps < 120 && out.length < 7; steps++, n = walker.nextNode()) {
      if (n.children.length) continue;
      const r = n.getBoundingClientRect();
      if (!shown(r)) continue;
      if (r.top >= view.bottom) break;
      const text = words(n);
      if (text && countOf(n.localName, text) === 1) out.push({ e: n, y: r.top, tag: n.localName, text });
    }
    return out;
  }

  function readPlace() {
    const secs = [A.el, C.el, K.el, R.el, D.el, F.el].filter((e) => e.isConnected);
    if (!secs.length) return null;
    const sc = scrollParent(secs[0]);
    if (!sc) return null;
    const view = viewOf(sc);
    const inSecs = (e) => secs.some((s) => s.contains(e));
    let el = null;
    let edge = "top";
    const a = doc.activeElement;
    if (a && a !== doc.body && inSecs(a)) {
      const r = a.getBoundingClientRect();
      if (shown(r) && r.bottom > view.top && r.top < view.bottom) el = a;
    }
    if (!el) el = firstWordsInView(secs, view, 0);
    if (!el) {
      // None of the sections is in view: the reader is on something else
      // (the gauge section between them, or the page after them). Hold the
      // first section below the top of the view, or, when every section is
      // above it, the bottom of the lowest one.
      let below = null;
      let lowest = null;
      for (const s of secs) {
        const r = s.getBoundingClientRect();
        if (!shown(r)) continue;
        if (r.top >= view.top && (!below || r.top < below.r.top)) below = { s, r };
        if (!lowest || r.bottom > lowest.r.bottom) lowest = { s, r };
      }
      if (below) el = below.s;
      else if (lowest && lowest.r.bottom <= view.top) { el = lowest.s; edge = "bottom"; }
      else return null;
    }
    const sec = secs.find((s) => s === el || s.contains(el));
    const at = (e) => { const r = e.getBoundingClientRect(); return edge === "bottom" ? r.bottom : r.top; };
    // In order of trust: the anchor itself (or the control with its data-fk),
    // blocks of words in view found once in the section, then the anchor's
    // own parents up to the section (a rebuilt part holds its top).
    const items = [{ e: el, y: at(el), fk: el.getAttribute("data-fk") }];
    if (edge === "top") for (const b of wordBlocks(sec, el, view)) if (b.e !== el || !items[0].fk) items.push(b);
    for (let e = el.parentElement; e && sec.contains(e); e = e.parentElement) items.push({ e, y: at(e), fk: e.getAttribute("data-fk") });
    return { sc, sec, edge, items };
  }

  // Find a recorded element again after the writes: itself; a rebuilt control
  // by its data-fk; a rebuilt block by its words, when they are still found
  // exactly once.
  function findAgain(p, it) {
    if (it.e.isConnected) return it.e;
    if (!p.sec.isConnected) return null;
    if (it.fk) return byFk(p.sec, it.fk);
    if (it.text) return onlyOne(p.sec, it.tag, it.text);
    return null;
  }

  function putPlace(p) {
    let dy = null;
    for (const it of p.items) {
      const e = findAgain(p, it);
      if (!e || !e.isConnected) continue;
      const r = e.getBoundingClientRect();
      if (!shown(r)) continue;
      dy = (p.edge === "bottom" ? r.bottom : r.top) - it.y;
      break;
    }
    if (dy === null || Math.abs(dy) < 0.5) return;
    // Whole pixels, rounded here: an engine that cuts a fraction off instead
    // would let a reader drift by up to a pixel on every refresh.
    const top = Math.round(p.sc.scrollTop + dy);
    try {
      p.sc.scrollTo({ top, behavior: "instant" });
    } catch (e) {
      p.sc.scrollTop = top;
    }
  }

  // ---- 1. Official alerts and hazards ----------------------------------------------

  const A = section("alerts", "Official alerts and hazards");

  // The safety line comes first on the long page, before any section: what
  // to do when the ground shakes, and 911 one press away. Its words are
  // lib/resources.js's. It starts at the top of the alerts section (above its
  // heading); a conductor that places els.safety in the grid moves it out of
  // the section (a node has one parent), and it then spans the whole row.
  const elSafety = h("div", { class: "tsu-pg-safety" },
    h("p", { class: "tsu-pg-safety-line" }, SHAKING_LINE),
    h("p", { class: "tsu-pg-safety-call" },
      h("a", { href: "tel:911", class: "tsu-pg-a tsu-pg-safety-tel", "data-fk": "lk-safety-911" }, EMERGENCY_LINE)));
  A.el.insertBefore(elSafety, A.h2);

  const aLede = h("p", { class: "tsu-pg-lede" }, "Official messages only: the newest tsunami bulletin, then other official coastal alerts. Nothing in this section comes from this page's model.");
  const aSeg = h("div", { class: "tsu-pg-seg", role: "group", "aria-label": "Show alert areas of the bulletin" });
  const segs = new Map();
  for (const s of alertSegmentsView(null, "all").segments) {
    const count = h("span", { class: "tsu-pg-seg-count", "aria-hidden": "true", hidden: true });
    const b = h("button", {
      type: "button", class: "tsu-pg-seg-btn", "data-fk": "af-" + s.id, "aria-pressed": s.id === st.filter ? "true" : "false",
      onclick: () => setFilter(s.id)
    }, h("span", { class: "tsu-pg-seg-label" }, s.label), count);
    segs.set(s.id, { b, count });
    aSeg.appendChild(b);
  }
  // Says the result of the filter; its words change only when the result does.
  const aStatus = h("p", { class: "tsu-pg-count", role: "status" });
  const aList = h("div", { class: "tsu-pg-part tsu-pg-list" });
  const aMsg2 = h("div", { class: "tsu-pg-part tsu-pg-sub tsu-pg-msg2", hidden: true });
  const aLayers = h("div", { class: "tsu-pg-part tsu-pg-sub tsu-pg-layers", hidden: true });
  const aCoastal = h("div", { class: "tsu-pg-part tsu-pg-sub tsu-pg-coastal" });
  const aBulletin = h("div", { class: "tsu-pg-part tsu-pg-bulletin", hidden: true });
  const aFoot = h("div", { class: "tsu-pg-part tsu-pg-srcline" });
  put(A.el, [aLede, aSeg, aStatus, aList, aMsg2, aLayers, aCoastal, aBulletin, aFoot]);

  function setFilter(id) {
    if (st.destroyed || id === st.filter) return;
    st.filter = id;
    if (!last) return;
    const own = begin();
    try { renderAlertList(last); } finally { finish(own); }
  }

  function renderAlertList(m) {
    const state = m.state;
    const waiting = !state && m.loading;
    const sv = alertSegmentsView(state, st.filter);
    st.filter = sv.filter;
    setHidden(aSeg, !(state && state.official));
    for (const s of sv.segments) {
      const e = segs.get(s.id);
      if (!e) continue;
      setAttr(e.b, "aria-pressed", s.pressed ? "true" : "false");
      setAttr(e.b, "aria-label", s.ariaLabel);
      setText(e.count, s.count === null ? "" : String(s.count));
      setHidden(e.count, s.count === null);
    }
    const words = waiting ? "" : sv.countText || "";
    if (words !== st.statusWords) { st.statusWords = words; setText(aStatus, words); }
    setHidden(aStatus, !words);
    const cur = sv.current;
    patch("alerts-list", aList, JSON.stringify([waiting, cur.filter, cur.items, cur.empty]), () => {
      if (waiting) return h("p", { class: "tsu-pg-empty" }, "Loading the official bulletin...");
      if (cur.empty) {
        return h("div", { class: "tsu-pg-empty" }, h("p", { class: "tsu-pg-empty-title" }, cur.empty.title), meta(cur.empty.sub));
      }
      // A cancelled area is a sentence-case title and the area as sent: no
      // chip, and no level face, because a cancelled level is not in force.
      return h("ul", { class: "tsu-pg-items", role: "list" }, cur.items.map((it) => h("li", { class: "tsu-pg-item" },
        it.cancelled
          ? h("p", { class: "tsu-pg-item-top" }, h("span", { class: "tsu-pg-item-type" }, it.cancelTitle))
          : h("p", { class: "tsu-pg-item-top" }, lvl(it.levelKey, it.tag), h("span", { class: "tsu-pg-item-type" }, it.type)),
        h("p", { class: "tsu-pg-item-text" }, it.cancelled ? it.cancelText : it.headline),
        meta(it.meta.join(". ") + "."))));
    }, A.h2);
  }

  function renderSecond(m) {
    const c = secondMessageView(m.state);
    const s2 = c.second;
    setHidden(aMsg2, !s2);
    patch("alerts-msg2", aMsg2, JSON.stringify([s2, c.eventMatch]), () => {
      if (!s2) return null;
      const areas = s2.areas.map((a) => a.cancelled
        ? h("li", { class: "tsu-pg-arealine" }, h("span", null, h("strong", { class: "tsu-pg-strong" }, a.title + ". "), a.text))
        : h("li", { class: "tsu-pg-arealine" }, lvl(a.levelKey, a.short), h("span", null, a.text)));
      if (s2.elsewhere) areas.push(h("li", { class: "tsu-pg-arealine" }, lvl(s2.elsewhere.levelKey, s2.elsewhere.short), h("span", null, s2.elsewhere.text)));
      return [
        h("h3", { class: "tsu-pg-h3" }, "Last official message for the modelled earthquake"),
        c.eventMatch === false ? h("p", { class: "tsu-pg-text" },
          "The newest official message is about a different earthquake than the one modelled on this page. This was the last official message about the modelled one.") : null,
        s2.cancelled ? null : h("p", { class: "tsu-pg-item-top" }, lvl(s2.levelKey, s2.levelShort)),
        s2.stateText ? h("p", { class: "tsu-pg-state-line" }, s2.stateText) : null,
        h("p", { class: "tsu-pg-item-text" }, tidyHeadline(s2.headline) || s2.headline),
        areas.length ? h("ul", { class: "tsu-pg-arealist", role: "list" }, areas) : null,
        meta(s2.center + ", " + s2.message + ", issued " + s2.issued + "."),
        s2.sourceUrl ? h("p", { class: "tsu-pg-links" }, link(s2.sourceUrl, "Message as fetched", "lk-msg2",
          "Message as fetched: " + s2.center + ", " + s2.message)) : null
      ];
    }, A.h2);
  }

  // Map layers that could not be loaded, one line each, so a reader can tell
  // "no hazard zone was loaded" from "there is no hazard zone".
  function renderLayers(m) {
    const lines = mapLayerLines(m.loadErrors);
    setHidden(aLayers, !lines.length);
    patch("alerts-layers", aLayers, JSON.stringify(lines), () => lines.length ? [
      h("h3", { class: "tsu-pg-h3" }, "Not drawn on the map"),
      h("ul", { class: "tsu-pg-notes", role: "list" }, lines.map((l) => h("li", { class: "tsu-pg-note is-problem", "data-layer": l.key },
        glyph("struck", "amber"), h("span", null, l.text))))
    ] : null, A.h2);
  }

  function coastalItem(it, key, name) {
    const parts = areaParts(it.area);
    const where = regionWords(it.region);
    return h("li", { class: "tsu-pg-ci" }, swatch(it.kind, it.product),
      h("div", { class: "tsu-pg-ci-body" },
        h("p", { class: "tsu-pg-ci-title" }, it.event + ", " + it.until),
        meta(it.issuer + (where ? ", " + where : "")),
        parts.shown.length && it.area !== "area not reported"
          ? meta("Areas: " + parts.shown.join("; ") + (parts.rest.length ? "; and " + parts.rest.length + " more." : "."), "tsu-pg-ci-areas")
          : meta("Area not reported."),
        it.url || parts.rest.length ? h("div", { class: "tsu-pg-ci-acts" },
          it.url ? link(it.url, "Full alert text", "lk-" + key, name) : null,
          parts.rest.length ? disclosure(key + "-areas", ["Show all " + (parts.shown.length + parts.rest.length) + " areas",
            h("span", { class: "tsu-pg-sr" }, " of " + String(name || it.event).replace(/^Full alert text: /, ""))],
            h("ul", { class: "tsu-pg-plain", role: "list" }, parts.shown.concat(parts.rest).map((a) => h("li", null, a))), false, "tsu-pg-det-small") : null) : null));
  }

  function renderCoastal(m) {
    const state = m.state;
    const coastal = state ? coastalView(state) : null;
    const absence = state ? coastalAbsenceView(state) : null;
    const countText = state ? coastalCountText(coastalCounts(m.coastalIndex)) : null;
    const checked = state && state.coastal_alerts && state.coastal_alerts.retrieved_at ? fmtUtc(state.coastal_alerts.retrieved_at) : null;
    const sig = JSON.stringify([!!state, m.loading, coastal && coastal.items, absence, countText, checked]);
    patch("alerts-coastal", aCoastal, sig, () => {
      const head = [
        h("h3", { class: "tsu-pg-h3" }, "Other official coastal alerts (not tsunami)"),
        h("p", { class: "tsu-pg-text" }, "Coastal flooding, high surf and storm surge alerts from the US National Weather Service and Environment Canada. " +
          COASTAL_SEPARATE + " They never raise, lower or replace it.")
      ];
      if (!state) {
        return [head, h("p", { class: "tsu-pg-note" }, glyph(m.loading ? "hollow" : "struck", m.loading ? "ink" : "amber"),
          h("span", null, m.loading ? "Loading the official coastal alerts..." : "Coastal alerts were not received, so none are shown. Check weather.gov and weather.gc.ca."))];
      }
      const keys = uniqueKeys(coastal.items, (it) => "ca-" + it.event + "-" + it.issuer + "-" + (it.region || "") + "-" + it.until);
      const names = coastalLinkNames(coastal.items);
      const problem = absence.state === "partial" || absence.state === "unknown" || (absence.state === "in_force" && absence.missing.length > 0);
      return [
        head,
        coastal.show ? h("ul", { class: "tsu-pg-cilist", role: "list" }, coastal.items.map((it, i) => coastalItem(it, keys[i], names[i]))) : null,
        absence.text ? h("p", { class: "tsu-pg-note" + (problem ? " is-problem" : "") }, glyph(problem ? "struck" : "solid", problem ? "amber" : "ink"),
          h("span", null, absence.text)) : null,
        countText ? meta(countText + " They are marked on the map and in the arrival list.") : null,
        checked && coastal.show ? meta("Checked " + checked + ".") : null,
        h("p", { class: "tsu-pg-links" },
          link("https://www.weather.gov", "US National Weather Service", "lk-nws", "US National Weather Service (weather.gov)"),
          link("https://weather.gc.ca/warnings/index_e.html?prov=bc", "Environment Canada", "lk-eccc", "Environment Canada alerts for British Columbia (weather.gc.ca)"))
      ];
    }, A.h2);
  }

  function renderBulletin(m) {
    const state = m.state;
    const official = state && state.official ? state.official : null;
    setHidden(aBulletin, !official);
    const v = alertBannerView(state, m.region);
    const sig = official ? JSON.stringify([v.center, v.message, official.forecast_start, official.observations, official.observations_text,
      v.nextUpdate, official.raw_text]) : "none";
    patch("alerts-bulletin", aBulletin, sig, () => {
      if (!official) return null;
      const fs = Array.isArray(official.forecast_start) ? official.forecast_start : [];
      const obs = Array.isArray(official.observations) ? official.observations : [];
      return disclosure("bulletin", "Official bulletin: forecast start times, observations and full text (" + v.message + ")", [
        h("h4", { class: "tsu-pg-h4" }, "Forecast start of tsunami (" + v.center + ")"),
        fs.length ? h("ul", { class: "tsu-pg-plain", role: "list" }, fs.map((f) =>
          h("li", null, fmtText(f.site) + ": " + fmtUtc(f.time_utc) + (f.time_text ? " (" + f.time_text + ")" : ""))))
          : h("p", { class: "tsu-pg-text" }, "This bulletin lists no forecast start times."),
        h("h4", { class: "tsu-pg-h4" }, "Official observations"),
        obs.length ? h("ul", { class: "tsu-pg-plain", role: "list" }, obs.map((o) =>
          h("li", null, fmtText(o.site) + ": " + (isNumber(o.max_height_m) ? "observed maximum height " + fmtNumber(o.max_height_m, 2, "m") : "height not reported") +
            ", " + fmtUtc(o.time_utc, "time not reported") + (o.text ? ". " + o.text : ""))))
          : h("p", { class: "tsu-pg-text" }, fmtText(official.observations_text, "Observations: not reported.")),
        v.nextUpdate ? h("p", { class: "tsu-pg-text" }, v.nextUpdate) : null,
        h("h4", { class: "tsu-pg-h4" }, "Full text as sent"),
        official.raw_text ? h("pre", { class: "tsu-pg-raw" }, String(official.raw_text)) : h("p", { class: "tsu-pg-text" }, "Full text: not reported.")
      ], false);
    }, A.h2);
  }

  function renderSourceLine(m) {
    const state = m.state;
    const official = state && state.official ? state.official : null;
    const v = alertBannerView(state, m.region);
    const sig = JSON.stringify([!!official, v.center, v.message, v.issued, v.sourceUrl]);
    patch("alerts-foot", aFoot, sig, () => [
      official ? meta("Source: the official bulletin only (" + v.center + ", " + v.message + "), issued " + v.issued + ".") : null,
      h("p", { class: "tsu-pg-links" },
        official ? (v.sourceUrl ? link(v.sourceUrl, "Bulletin as fetched", "lk-bulletin", "Bulletin as fetched: " + v.center + ", " + v.message)
          : h("span", { class: "tsu-pg-meta" }, "Bulletin link: not reported.")) : null,
        link("https://www.emergencyinfobc.gov.bc.ca", "EmergencyInfoBC", "lk-eibc", "EmergencyInfoBC, official emergency information for British Columbia")),
      h("p", { class: "tsu-pg-cta" }, link(TSUNAMI_GOV, "Official status at tsunami.gov", "lk-tsunami-gov", null, "tsu-pg-btn"))
    ], A.h2);
  }

  // ---- 2. Official status and model --------------------------------------------------

  const C = section("compare", "Official status and model");
  const cLead = h("p", { class: "tsu-pg-lede" });
  const cLabel = h("p", { class: "tsu-pg-unofficial" }, UNOFFICIAL_LABEL);
  const cErr = h("p", { class: "tsu-pg-note is-problem", hidden: true });
  const cSummary = h("p", { class: "tsu-pg-text tsu-pg-cmp-sum" });
  const cBody = h("tbody", { role: "rowgroup" });
  const th = (text, cls) => h("th", { scope: "col", role: "columnheader", class: cls || null }, text);
  const cTable = h("table", { class: "tsu-pg-table tsu-pg-cmp", role: "table" },
    h("caption", { class: "tsu-pg-sr" }, "Official level and unofficial model band by region"),
    h("thead", { role: "rowgroup" }, h("tr", { role: "row" },
      th("Region"), th("Official level"), th("Model band (unofficial)"), th("Model amplitude range"), th("Relation"))),
    cBody);
  const cNote = meta("Model amplitude range: the model's lowest and highest estimate across the places in each region, if a tsunami was generated. It is not a forecast.");
  put(C.el, [cLead, cLabel, cErr, cSummary, cTable, cNote]);

  function renderCompare(m) {
    const sitesState = m.sites ? "loaded" : (m.loadErrors.sites ? "failed" : (m.loading ? "loading" : "failed"));
    const v = compareTableView(m.state, m.region, { sites: m.sites, sitesState });
    setHidden(C.el, !v.show);
    setHidden(cLabel, !v.show);
    setText(cLead, v.lead);
    patch("compare-err", cErr, JSON.stringify(v.modelError), () => v.modelError
      ? [glyph("struck", "amber"), h("span", null, h("strong", null, "Model: unavailable. "), v.modelError)] : null, C.h2);
    setHidden(cErr, !v.modelError);
    setText(cSummary, v.summary || "");
    setHidden(cSummary, !v.summary);
    setHidden(cTable, !v.rows.length);
    setHidden(cNote, !v.rows.length);
    patch("compare-rows", cBody, JSON.stringify(v.rows), () => v.rows.map((r) => h("tr", {
      role: "row", class: "tsu-pg-cmp-row", "data-higher": r.higher ? "true" : "false", "data-region": r.region
    },
    h("th", { scope: "row", role: "rowheader", class: "tsu-pg-cmp-region", "data-label": "Region" },
      h("span", { class: "tsu-pg-cmp-name" }, r.regionLabel),
      h("span", { class: "tsu-pg-meta" }, r.placesText + (r.selected ? ", selected region" : ""))),
    h("td", { role: "cell", "data-label": "Official level" }, lvl(r.officialKey, r.officialShort)),
    // The label also rides in each row; the sheet shows it only when the
    // table is stacked, where the label above can be a screen or more away.
    // The badge is the place card's: "Model: middle", dashed in the model's ink, in
    // every row; "above official" is said by the relation words.
    h("td", { role: "cell", "data-label": "Model band (unofficial)" }, r.model
      ? h("span", { class: "tsu-pg-model" }, r.model.text)
      : h("span", { class: "tsu-pg-meta" }, r.modelMissing),
    r.unofficial ? h("span", { class: "tsu-pg-cmp-label" }, r.unofficial) : null),
    h("td", { role: "cell", "data-label": "Model amplitude range" }, h("span", { class: "tsu-pg-cell" },
      h("span", { class: "tsu-pg-range" }, r.rangeText),
      h("span", { class: "tsu-pg-meta" }, r.rangeNote))),
    h("td", { role: "cell", "data-label": "Relation" },
      h("span", { class: "tsu-pg-rel", "data-tone": r.higher ? "model" : "quiet" }, r.relationText)))), C.h2);
  }

  // ---- 3. Emergency contacts -----------------------------------------------------------

  // The shaking sentence is not repeated here: it opens the long page (elSafety).
  const K = section("contacts", "Emergency contacts");
  const kSos = h("div", { class: "tsu-pg-sos" },
    h("p", { class: "tsu-pg-sos-line" }, EMERGENCY_LINE),
    h("a", { href: "tel:911", class: "tsu-pg-btn tsu-pg-call", "data-fk": "lk-call-911" }, "Call 911"));
  const kBody = h("div", { class: "tsu-pg-part" });
  put(K.el, [kSos, kBody]);

  function contactItem(c, key) {
    const names = contactLinkNames(c);
    return h("li", { class: "tsu-pg-ct", "data-near": c.relevant && c.rank < 2 ? "true" : null },
      h("p", { class: "tsu-pg-ct-name" }, c.name),
      meta(c.regionText + (c.audience ? ". For " + c.audience + "." : "")),
      h("p", { class: "tsu-pg-acts" },
        c.telHref ? h("a", { href: c.telHref, class: "tsu-pg-a tsu-pg-tel", "data-fk": "lk-" + key + "-tel", "aria-label": names.tel }, c.phone)
          : h("span", { class: "tsu-pg-tel" }, c.phone),
        c.smsHref ? h("a", { href: c.smsHref, class: "tsu-pg-a", "data-fk": "lk-" + key + "-sms", "aria-label": names.sms }, "Text " + c.sms) : null,
        c.url ? link(c.url, "Website", "lk-" + key + "-web", names.web) : null,
        c.sourceUrl ? link(c.sourceUrl, "Source", "lk-" + key + "-src", names.source)
          : h("span", { class: "tsu-pg-meta" }, "Source link not given")),
      c.note ? meta(c.note) : null);
  }

  function renderContacts(m, v) {
    const region = m.resourceRegion;
    patch("contacts", kBody, JSON.stringify([m.resourcesState, region, v.available, v.note, v.checkedText, v.contactGroups]), () => {
      if (!v.available) {
        return [
          h("p", { class: "tsu-pg-note" + (m.resourcesState === "loading" ? "" : " is-problem") },
            glyph(m.resourcesState === "loading" ? "hollow" : "struck", m.resourcesState === "loading" ? "ink" : "amber"),
            h("span", null, m.resourcesState === "loading" ? "Loading the contact list..." : v.unavailableText)),
          h("p", { class: "tsu-pg-links" }, link(TSUNAMI_GOV, "Official alerts: tsunami.gov", "lk-contacts-tsunami-gov"))
        ];
      }
      const all = [];
      for (const g of v.contactGroups) for (const c of g.items) all.push(c);
      const keys = uniqueKeys(all, (c) => "ct-" + c.name);
      let i = 0;
      return [
        meta((v.note ? v.note + " " : "") + v.checkedText.charAt(0).toUpperCase() + v.checkedText.slice(1) + "." +
          (region ? " Entries for " + regionLabel(region) + " are listed first." : "")),
        h("div", { class: "tsu-pg-groups" }, v.contactGroups.map((g) => disclosure("contacts-" + slug(g.group),
          [g.group, " ", h("span", { class: "tsu-pg-num" }, "(" + g.items.length + ")")],
          h("ul", { class: "tsu-pg-ctlist", role: "list" }, g.items.map((c) => contactItem(c, keys[i++]))), true))),
        meta("For local instructions contact your Tribal or local emergency management office. This page does not list Nation-specific contacts.")
      ];
    }, K.h2);
  }

  // ---- 4. Quick resources ----------------------------------------------------------------

  const R = section("resources", "Quick resources");
  const rBody = h("div", { class: "tsu-pg-part" });
  put(R.el, [rBody]);

  function renderResources(m, v) {
    patch("resources", rBody, JSON.stringify([m.resourcesState, v.available, v.checkedText, v.linkGroups]), () => {
      if (!v.available) {
        return [
          h("p", { class: "tsu-pg-note" + (m.resourcesState === "loading" ? "" : " is-problem") },
            glyph(m.resourcesState === "loading" ? "hollow" : "struck", m.resourcesState === "loading" ? "ink" : "amber"),
            h("span", null, m.resourcesState === "loading" ? "Loading the resource list..." : v.unavailableText)),
          h("p", { class: "tsu-pg-links" }, link(TSUNAMI_GOV, "Official alerts: tsunami.gov", "lk-resources-tsunami-gov"))
        ];
      }
      const all = [];
      for (const g of v.linkGroups) for (const l of g.items) all.push(l);
      const keys = uniqueKeys(all, (l) => "rs-" + l.name);
      let i = 0;
      return [
        v.linkGroups.map((g) => h("div", { class: "tsu-pg-lg" },
          h("h3", { class: "tsu-pg-h3" + (/\d/.test(g.group) ? " tsu-pg-textface" : "") }, g.group),
          h("ul", { class: "tsu-pg-rl", role: "list" }, g.items.map((l) => h("li", { "data-near": l.relevant && l.rank < 2 ? "true" : null },
            link(l.url, l.name, "lk-" + keys[i++], null, "tsu-pg-a tsu-pg-rl-a"),
            h("span", { class: "tsu-pg-meta" }, l.regionText)))))),
        meta("Links open the agency's own site. List " + v.checkedText + ".")
      ];
    }, R.h2);
  }

  // ---- 5. Data sources ----------------------------------------------------------------

  const D = section("sources", "Data sources");
  const dBody = h("div", { class: "tsu-pg-part" });
  put(D.el, [dBody]);

  function retryButton() {
    if (typeof ctx.onRetry !== "function") return null;
    return h("button", { type: "button", class: "tsu-pg-btn tsu-pg-retry", "data-fk": "retry", onclick: () => ctx.onRetry() }, "Try again");
  }

  function renderSources(m) {
    const rows = sourceRowsView(m.state);
    const errs = loadErrorView(m.loadErrors);
    const modelError = modelErrorText(m.state);
    const conn = m.conn;
    const bld = buildingsSourceView(m.buildings, m.apiBase);
    const sig = JSON.stringify([rows, errs, modelError, conn.lost, conn.everLoaded, conn.error, m.loading, !!m.state, bld]);
    patch("sources", dBody, sig, () => {
      const out = [];
      if (modelError) {
        out.push(h("p", { class: "tsu-pg-note is-problem" }, glyph("struck", "amber"), h("span", null, h("strong", null, "Model: unavailable. "), modelError)));
      }
      if (conn.lost && conn.everLoaded) {
        out.push(h("div", { class: "tsu-pg-note is-problem" }, glyph("struck", "amber"),
          h("span", null, "Connection to the data service is lost. The statuses below are the last ones received and may be out of date."), retryButton()));
      } else if (!conn.everLoaded && conn.error) {
        out.push(h("div", { class: "tsu-pg-note is-problem" }, glyph("struck", "amber"),
          h("span", null, "No data has been received from the data service (" + String(conn.error) + "), so no source status is shown. Check tsunami.gov for official status."),
          retryButton()));
      }
      if (rows.length) {
        const col = (t, cls) => h("th", { scope: "col", role: "columnheader", class: cls || null }, t);
        out.push(h("table", { class: "tsu-pg-table tsu-pg-src", role: "table" },
          h("caption", { class: "tsu-pg-sr" }, "Status of each data source"),
          h("thead", { role: "rowgroup" }, h("tr", { role: "row" },
            col("Source"), col("Status"), col("Newest record"), col("Age"), col("Fetched"), col("Stale after"), col("Link"))),
          h("tbody", { role: "rowgroup" }, rows.map((r) => h("tr", { role: "row", "data-status": r.statusKey },
            h("th", { scope: "row", role: "rowheader", "data-label": "Source" }, r.label),
            h("td", { role: "cell", "data-label": "Status" }, h("span", { class: "tsu-pg-cell" },
              h("span", { class: "tsu-pg-state" }, glyph(r.glyph, r.statusKey === "ok" ? "ink" : "amber"), r.statusText),
              r.detail ? h("span", { class: "tsu-pg-meta" }, r.detail) : null)),
            h("td", { role: "cell", class: "tsu-pg-n", "data-label": "Newest record" }, r.recordTime),
            h("td", { role: "cell", class: "tsu-pg-n", "data-label": "Age" }, r.age),
            h("td", { role: "cell", class: "tsu-pg-n", "data-label": "Fetched" }, r.retrievedAt),
            h("td", { role: "cell", class: "tsu-pg-n", "data-label": "Stale after" }, r.limit),
            h("td", { role: "cell", "data-label": "Link" }, r.url && r.host
              ? link(r.url, r.host, "lk-" + r.key, r.host + ", source address for " + r.label)
              : h("span", { class: "tsu-pg-meta" }, "not reported")))))));
      } else {
        out.push(h("p", { class: "tsu-pg-empty" }, m.loading && !m.state ? "Loading source status..." : "No source status received."));
      }
      // Building outlines: a separate database under the ODbL, with its credit,
      // its sources and their licences, and its own files.
      const bldKids = [h("h3", { class: "tsu-pg-h3" }, "Building outlines")];
      if (bld.credit.length) {
        bldKids.push(h("p", null, bld.credit.map((p) => (typeof p === "string" ? p : link(p.href, p.text, "lk-bld-osm")))));
      }
      bldKids.push(h("ul", { class: "tsu-pg-plain", role: "list" }, bld.lines.map((l) => h("li", null, l))));
      if (bld.links.length) {
        bldKids.push(h("p", { class: "tsu-pg-links" }, bld.links.map((l, i) => link(l.href, l.text, "lk-bld-file-" + i))));
      }
      out.push(h("div", { class: "tsu-pg-bld", "data-ready": bld.ready ? "true" : "false" }, bldKids));
      if (errs) {
        out.push(h("div", { class: "tsu-pg-note is-problem" }, glyph("struck", "amber"),
          h("div", null, h("p", null, errs.lead), h("ul", { class: "tsu-pg-plain", role: "list" }, errs.lines.map((l) => h("li", null, l))))));
      }
      return out;
    }, D.h2);
  }

  // ---- 6. Footer ------------------------------------------------------------------------

  const F = section("foot", "About this page", "footer");
  const fBody = h("div", { class: "tsu-pg-part tsu-pg-foot-body" });
  put(F.el, [fBody]);

  function renderFooter(m) {
    const f = footerView(m.state, { views: m.views, sitesMeta: m.sitesMeta, basemap: m.basemap, buildings: m.buildings });
    patch("footer", fBody, JSON.stringify(f), () => [
      h("nav", { class: "tsu-pg-foot-nav", "aria-label": "Official and data sources" },
        h("ul", { role: "list" }, SOURCE_LINKS.map((l) => h("li", null, link(l.url, l.text, "lk-ft-" + l.key))))),
      h("div", { class: "tsu-pg-foot-cols" },
        h("div", null,
          h("p", null, h("strong", null, "Arrival time: "), f.definition),
          h("p", null, h("strong", null, "Method: "), f.method + ". ", h("span", { class: "tsu-pg-unofficial-inline" }, UNOFFICIAL_LABEL)),
          f.officialFirst ? h("p", null, f.officialFirst) : null,
          f.validation ? [
            h("p", null, h("strong", null, "Travel-time check against official forecast arrival times for this event:")),
            h("ul", { class: "tsu-pg-plain", role: "list" }, f.validation.lines.map((l) => h("li", null, l))),
            f.validation.sourceUrl ? h("p", { class: "tsu-pg-links" }, link(f.validation.sourceUrl, "Official times used for the check", "lk-ft-validation")) : null
          ] : null),
        h("div", null,
          h("p", null, h("strong", null, "Sources: "), f.attributions.join("; ") + "."),
          f.tribalText ? h("p", null, h("strong", null, "Tribal location layer (as named in the data): "), f.tribalText) : null,
          f.basemapText ? h("p", null, h("strong", null, "Basemap: "), f.basemapText) : null,
          h("p", null, f.fonts),
          h("p", { class: "tsu-pg-privacy" }, f.privacy)))
    ], F.h2);
  }

  // ---- update -----------------------------------------------------------------------------

  let last = null;

  function read(model) {
    const m = model || {};
    const state = m.state || null;
    const loadErrors = m.loadErrors && typeof m.loadErrors === "object" ? m.loadErrors : {};
    const conn = m.conn && typeof m.conn === "object" ? m.conn : {};
    return {
      state,
      region: m.region || "all",
      loading: !!m.loading,
      loadErrors,
      conn: { everLoaded: conn.everLoaded === undefined ? !!state : !!conn.everLoaded, lost: !!conn.lost, error: conn.error || null },
      coastalIndex: m.coastalIndex || null,
      resources: m.resources || null,
      resourcesState: m.resourcesState || (m.resources ? "ok" : "loading"),
      resourceRegion: m.resourceRegion || null,
      views: Array.isArray(m.views) ? m.views : [],
      sites: m.sites && Array.isArray(m.sites.features) ? m.sites : null,
      sitesMeta: m.sitesMeta || (m.sites && m.sites.metadata) || null,
      basemap: m.basemap || null,
      buildings: m.buildings && typeof m.buildings === "object" ? m.buildings : null,
      apiBase: typeof m.apiBase === "string" ? m.apiBase : null
    };
  }

  function update(model) {
    if (st.destroyed) return;
    const m = read(model);
    last = m;
    const own = begin();
    try {
      renderAlertList(m);
      renderSecond(m);
      renderLayers(m);
      renderCoastal(m);
      renderBulletin(m);
      renderSourceLine(m);
      renderCompare(m);
      // Alone, the alerts section takes the whole row.
      setClass(A.el, "is-alone", C.el.hidden);
      const rv = resourcesView(m.resourcesState === "ok" ? m.resources : null, m.resourceRegion);
      renderContacts(m, rv);
      renderResources(m, rv);
      renderSources(m);
      renderFooter(m);
    } finally {
      finish(own);
    }
  }

  // ---- print: closed disclosures print open -------------------------------------------
  // sections.css opens them in print with ::details-content. For an engine
  // without it, each closed disclosure of these sections is opened just
  // before printing and closed again after; the reader's open and closed
  // choices are not touched (st.printing), and the reader's place on the
  // page, read before the first change, is put back after the last.

  function ownEls() {
    return [elSafety, A.el, C.el, K.el, R.el, D.el, F.el];
  }

  function onBeforePrint() {
    if (st.destroyed || st.printing) return;
    st.printing = { place: readPlace() };
    for (const el of ownEls()) {
      for (const d of el.querySelectorAll("details:not([open])")) { d.setAttribute("data-tsu-print-open", ""); d.open = true; }
    }
  }

  function onAfterPrint() {
    const p = st.printing;
    if (!p) return;
    for (const el of ownEls()) {
      for (const d of el.querySelectorAll("details[data-tsu-print-open]")) { d.removeAttribute("data-tsu-print-open"); d.open = false; }
    }
    st.printing = null;
    if (p.place && !st.destroyed) putPlace(p.place);
  }

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("beforeprint", onBeforePrint);
    win.addEventListener("afterprint", onAfterPrint);
  }

  function destroy() {
    st.destroyed = true;
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("beforeprint", onBeforePrint);
      win.removeEventListener("afterprint", onAfterPrint);
    }
    st.printing = null;
    for (const el of ownEls()) if (el.parentNode) el.parentNode.removeChild(el);
  }

  return {
    els: { safety: elSafety, alerts: A.el, compare: C.el, contacts: K.el, resources: R.el, sources: D.el, footer: F.el },
    update,
    // The alert filter in use ("all" | "warning" | "watch"), and a way to set it.
    filter: () => st.filter,
    setFilter,
    // Focus a section heading (for "go to the comparison" from the status stack).
    focusSection(key) {
      const map = { alerts: A, compare: C, contacts: K, resources: R, sources: D, footer: F };
      const s = map[key];
      if (!s || s.el.hidden) return false;
      s.h2.focus({ preventScroll: true });
      return true;
    },
    destroy
  };
}
