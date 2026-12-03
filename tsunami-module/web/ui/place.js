// The place card: the content of the place sheet over the map (decision B,
// the answer card). The conductor owns the sheet box, its grip and its mode.
//
// With no place: one sentence on how to choose one, and a 44 px button that
// opens the arrival list. With a place, in this order: the name and where it
// is, Close and More or Less; "Earliest a wave could arrive here, if one was
// generated" with the window large (zone and weekday) on the reader's clock
// (model.clockMode, the list's Local | UTC switch), the status words, the
// unofficial label, the same window on the other clock and the method; the
// official level line with the model line directly under it; official
// coastal alerts for this place; the nearest gauge; the hazard-zone note.
// "More" (mode "full") adds everything else the old sheet's More showed; the
// arrival is stated once, in the head, never again in More.
//
// The label under the window sticks under the card head while any line of
// the answer (window, official line, model line) is in view, so a short peek
// or a scrolled one never shows a model value without it. In peek that one
// label serves the model line too, and the model line's own copy is read by
// a screen reader but not drawn (the peek is shorter by one line).
//
// The DOM is built once and patched. tick() changes only the status words.

import {
  NOT_ESTIMATED_ROW, UNOFFICIAL_LABEL, WINDOW_LEAD, cardStatus, clockCheck, hazardNote, moreView, placeCardView
} from "../lib/arrivals.js";
import { coastalForSite } from "../lib/ui.js";
import { levelShort } from "../lib/levels.js";

let instances = 0;
const MODEL_KEYS = ["site", "mode", "state", "stations", "hazard", "hazardShown", "coastal", "clock", "noMap", "loading", "haveSites",
  "gaugeLine", "raw", "rawById", "clockMode", "originMs", "modelFaint"];
const CLOSE = "M6 6l12 12M18 6L6 18";

function finite(v) { return typeof v === "number" && Number.isFinite(v); }

export function createPlace(ctx) {
  const c = ctx || {};
  const doc = c.doc;
  const h = c.h;
  const call = (name, ...args) => { if (typeof c[name] === "function") c[name](...args); };
  instances += 1;
  const moreId = "tsu-pc-more-" + instances;
  const win = c.win || (doc ? doc.defaultView : null);
  const S = { m: {}, inited: false, cache: {}, win: null, moreSig: null, destroyed: false, headH: 0, pad: "" };

  // ---- no place ---------------------------------------------------------------------

  const hintP = h("p", { class: "tsu-pc-hint" });
  const listBtn = h("button", { type: "button", class: "tsu-pc-btn tsu-pc-listbtn", "data-fk": "sheet-list", onclick: () => call("onListOpen") },
    "Arrival times - find a place");
  const hintBox = h("div", { class: "tsu-pc-hintbox" }, hintP, listBtn);

  // ---- a place --------------------------------------------------------------------------

  const title = h("h2", { class: "tsu-pc-title", tabindex: "-1", "data-fk": "sheet-title" });
  const where = h("p", { class: "tsu-pc-where" });
  const moreBtn = h("button", { type: "button", class: "tsu-pc-btn tsu-pc-more", "data-fk": "sheet-more", "aria-expanded": "false",
    "aria-controls": moreId, onclick: () => call("onToggleMore") }, "More");
  const closeIcon = typeof c.svgIcon === "function" ? c.svgIcon(CLOSE) : "x";
  const closeBtn = h("button", { type: "button", class: "tsu-pc-close", "data-fk": "sheet-close", "aria-label": "Close",
    onclick: () => call("onClose") }, closeIcon);
  const head = h("div", { class: "tsu-pc-head" },
    h("div", { class: "tsu-pc-id" }, title, where),
    h("div", { class: "tsu-pc-actions" }, moreBtn, closeBtn));
  const warnP = h("p", { class: "tsu-pc-warn", hidden: true });

  const figT = h("span", { class: "tsu-pc-figt tsu-num" });
  // "Sun Nov 29" on screen, "Sunday Nov 29" to a screen reader.
  const figDs = h("span", { "aria-hidden": "true" });
  const figDl = h("span", { class: "tsu-pc-sr" });
  const figD = h("span", { class: "tsu-pc-day" }, figDs, figDl);
  const stB = h("b", { class: "tsu-pc-st" });
  const stS = h("span", { class: "tsu-pc-stsub" });
  const statusP = h("p", { class: "tsu-pc-status" }, stB, " ", stS);
  const utcP = h("p", { class: "tsu-pc-utc tsu-num" });
  const figP = h("p", { class: "tsu-pc-fig" }, figT, " ", figD);
  const winLabel = h("p", { class: "tsu-pc-label tsu-pc-winlabel" }, UNOFFICIAL_LABEL);
  // Only what the data says: its eta fields are empty, or what it sent cannot
  // be right (then said in neutral words; nothing is made of it).
  const noEta = h("p", { class: "tsu-pc-noeta", hidden: true }, NOT_ESTIMATED_ROW + ".");
  const timedParts = [figP, statusP, winLabel, utcP];

  // Official: the level face and its words, then "Official (NTWC)." and, when
  // the state says so, that the message is for another earthquake.
  const offBadge = h("span", { class: "tsu-pc-lvl" });
  const offLong = h("b", { class: "tsu-pc-words" });
  // Real spaces between face and words, so they read as words, not "INFORMATIONOfficial".
  const offP = h("p", { class: "tsu-pc-official" }, offBadge, " ", offLong);
  const otherP = h("p", { class: "tsu-pc-other" });
  // Model, directly under it: "Model: higher, above official ADVISORY.",
  // the range with its method, the label.
  const modBadge = h("span", { class: "tsu-pc-model" });
  const modWords = h("span", { class: "tsu-pc-words" });
  const modRange = h("p", { class: "tsu-pc-range" });
  const modBox = h("div", { class: "tsu-pc-modbox", hidden: true },
    h("p", { class: "tsu-pc-modline" }, modBadge, ", ", modWords),
    modRange,
    h("p", { class: "tsu-pc-label tsu-pc-modlabel" }, UNOFFICIAL_LABEL));
  const modMissing = h("p", { class: "tsu-pc-mmiss", hidden: true });
  const levels = h("div", { class: "tsu-pc-levels" }, offP, otherP, modBox, modMissing);
  // The answer: the window block and the levels in one box, so the sticky
  // window label stays in view down to the last model line.
  const answer = h("div", { class: "tsu-pc-answer" }, h("p", { class: "tsu-pc-lead" }, WINDOW_LEAD), timedParts, noEta, levels);

  const coastalUl = h("ul", { class: "tsu-pc-coastal", hidden: true });
  const gaugeText = h("p", { class: "tsu-pc-gtext" });
  const gaugeBtn = h("button", { type: "button", class: "tsu-pc-btn", "data-fk": "sheet-gauge", onclick: () => {
    const g = S.m.gaugeLine;
    if (g && g.stationId !== null && g.stationId !== undefined) call("onSeeGauge", g.stationId);
  } }, "See its readings");
  const gaugeBox = h("div", { class: "tsu-pc-gauge", hidden: true }, gaugeText, gaugeBtn);
  const hazText = h("p", { class: "tsu-pc-haztext" });
  const hazBtn = h("button", { type: "button", class: "tsu-pc-btn tsu-pc-toggle", "data-fk": "sheet-hazard", "aria-pressed": "false",
    onclick: () => call("onToggleHazard") }, "Show hazard zones on map");
  const hazBox = h("div", { class: "tsu-pc-hazard" }, hazText, hazBtn);
  const moreBox = h("div", { class: "tsu-pc-morebody", id: moreId, hidden: true });

  const siteBox = h("div", { class: "tsu-pc-site", hidden: true }, head, warnP, answer, coastalUl, gaugeBox, hazBox, moreBox);
  const root = h("div", { class: "tsu-pc", "data-mode": "hint" }, hintBox, siteBox);

  // The sticky head and window label are opaque bars that reach the sheet's
  // own edges, whatever padding the sheet body has (the conductor's): the
  // card reads that padding and the bars take it back (negative margins), so
  // there is no box inside a box and no strip above the stuck head where
  // text scrolls through (art-14). The window label sits just under the head,
  // whatever the head's height (a long name wraps).
  function measureHead() {
    if (S.destroyed || siteBox.hidden) return;
    const parent = root.parentElement;
    if (parent && win && typeof win.getComputedStyle === "function") {
      const cs = win.getComputedStyle(parent);
      const pad = [cs.paddingTop, cs.paddingRight, cs.paddingLeft].map((v) => (parseFloat(v) || 0) + "px");
      const sig = pad.join(" ");
      if (sig !== S.pad) {
        S.pad = sig;
        root.style.setProperty("--tsu-pc-pt", pad[0]);
        root.style.setProperty("--tsu-pc-pr", pad[1]);
        root.style.setProperty("--tsu-pc-pl", pad[2]);
      }
    }
    const hh = head.offsetHeight;
    if (hh && hh !== S.headH) { S.headH = hh; root.style.setProperty("--tsu-pc-head-h", hh + "px"); }
  }
  const ro = win && typeof win.ResizeObserver === "function" ? new win.ResizeObserver(measureHead) : null;
  if (ro) { ro.observe(head); ro.observe(root); }

  // ---- patch helpers ----------------------------------------------------------------------

  function put(key, el, text) {
    if (S.cache[key] === text) return;
    S.cache[key] = text;
    el.textContent = text;
  }
  function show(el, on) { if (el.hidden === !!on) el.hidden = !on; }
  function attr(el, name, value) { if (el.getAttribute(name) !== value) el.setAttribute(name, value); }
  function cls(key, el, value) { if (S.cache[key] !== value) { S.cache[key] = value; el.className = value; } }

  // Rebuild one small block without dropping keyboard focus from inside it.
  function keepFocus(container, render) {
    const a = doc.activeElement;
    const key = a && container.contains(a) && a.getAttribute ? a.getAttribute("data-fk") : null;
    render();
    if (key) {
      for (const el of container.querySelectorAll("[data-fk]")) {
        if (el.getAttribute("data-fk") === key) { el.focus({ preventScroll: true }); break; }
      }
    }
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  function rawOf(m, site) {
    if (m.raw && typeof m.raw === "object") return m.raw;
    const r = m.rawById;
    if (r && typeof r.get === "function") return r.get(site.id) || {};
    if (r && typeof r === "object") return r[site.id] || {};
    return {};
  }

  // m.coastal may be the place's alert list, its coastalSiteIndex entry, or
  // the whole index; without it the alerts are read from the state.
  function coastalItems(m, site) {
    const v = m.coastal;
    if (Array.isArray(v)) return v;
    if (v && typeof v.get === "function") { const e = v.get(site.id); return e && Array.isArray(e.items) ? e.items : []; }
    if (v && Array.isArray(v.items)) return v.items;
    return m.state ? coastalForSite(m.state, site) : [];
  }

  // ---- render ---------------------------------------------------------------------------------

  function renderHint(m) {
    show(hintBox, true);
    show(siteBox, false);
    const have = m.haveSites !== false;
    const text = !have && m.loading ? "Loading the places and their arrival windows."
      : !have ? "No Tribal locations were received. Check tsunami.gov for the official status."
        : m.noMap ? "Choose a place from the list or the search for its arrival window."
          : "Choose a place on the map for its arrival window.";
    put("hint", hintP, text);
    show(listBtn, have);
    attr(root, "data-mode", "hint");
    S.win = null;
  }

  function renderSite(m, site) {
    show(hintBox, false);
    show(siteBox, true);
    const raw = rawOf(m, site);
    const v = placeCardView(site, raw, {
      state: m.state || null, coastalItems: coastalItems(m, site),
      clockMode: m.clockMode === "utc" ? "utc" : "local", originMs: finite(m.originMs) ? m.originMs : null
    });
    S.win = v.win;
    put("title", title, v.title);
    put("where", where, v.where);
    attr(closeBtn, "aria-label", "Close " + v.title);
    const full = m.mode === "full";
    attr(root, "data-mode", full ? "full" : "peek");
    put("more", moreBtn, full ? "Less" : "More");
    attr(moreBtn, "aria-expanded", full ? "true" : "false");
    put("warn", warnP, v.inconsistency || "");
    show(warnP, !!v.inconsistency);

    for (const el of timedParts) show(el, v.window.has);
    cls("answer", answer, "tsu-pc-answer" + (v.window.has ? " is-timed" : ""));
    show(noEta, !v.window.has);
    if (v.window.has) {
      put("fig", figT, v.window.fig);
      put("day", figDs, v.window.day);
      put("dayl", figDl, v.window.dayAria);
      // The same window on the other clock, then the method.
      put("utc", utcP, v.window.second + " " + v.window.method);
    } else {
      put("noeta", noEta, v.window.text);
    }

    cls("offc", offBadge, "tsu-pc-lvl tsu-pc-lvl-" + v.official.key);
    put("offb", offBadge, v.official.short);
    put("offl", offLong, v.official.head);
    put("other", otherP, v.official.sub);
    show(modBox, !!v.model);
    show(modMissing, !v.model);
    if (v.model) {
      // Amber when the model is higher than official (or stands in for it),
      // ink when it is the same or lower: one rule for the card, the list and
      // the sections table.
      cls("modc", modBadge, "tsu-pc-model" + (v.model.tone === "ink" ? " is-quiet" : ""));
      put("modb", modBadge, v.model.badge);
      put("modw", modWords, v.model.words);
      put("modrange", modRange, v.model.range);
    } else {
      put("modmiss", modMissing, v.modelMissing);
    }

    const csig = v.coastal.map((x) => x.kind + "|" + (x.product || "") + "|" + x.text).join("~");
    if (S.cache.coastal !== csig) {
      S.cache.coastal = csig;
      keepFocus(coastalUl, () => {
        clear(coastalUl);
        v.coastal.forEach((x, i) => coastalUl.appendChild(h("li", { class: "tsu-pc-citem" },
          h("span", { class: "tsu-pc-disc", "data-cz": x.product || null, "aria-hidden": "true" }),
          h("span", { class: "tsu-pc-ctext" }, x.text),
          h("button", { type: "button", class: "tsu-pc-btn tsu-pc-small", "data-fk": "sheet-coastal-" + i,
            "aria-label": "Details: " + x.text, onclick: () => call("onCoastalDetails") }, "Details"))));
      });
    }
    show(coastalUl, v.coastal.length > 0);

    const g = m.gaugeLine && m.gaugeLine.text ? m.gaugeLine : null;
    show(gaugeBox, !!g);
    if (g) {
      put("gauge", gaugeText, String(g.text));
      show(gaugeBtn, g.stationId !== null && g.stationId !== undefined);
    }

    const hazardCount = m.hazard && Array.isArray(m.hazard.features) ? m.hazard.features.length : 0;
    const hz = hazardNote(site, hazardCount);
    put("haz", hazText, hz.text);
    show(hazBtn, hz.canToggle);
    attr(hazBtn, "aria-pressed", m.hazardShown ? "true" : "false");

    show(moreBox, full);
    if (full) renderMore(m, site, raw);
    renderStatus(null);
    measureHead();
  }

  function renderMore(m, site, raw) {
    const mv = moreView(site, raw, { state: m.state || null, stations: m.stations || [], hazard: m.hazard || null });
    const sig = JSON.stringify(mv);
    if (sig === S.moreSig) return;
    S.moreSig = sig;
    keepFocus(moreBox, () => {
      clear(moreBox);
      for (const t of mv.tiles) {
        if (t.key === "gauge") continue;
        // The model-beside tile exists only when the model is above official or
        // stands in for it. Its value is already the model's label ("Model: higher",
        // lib/tracking.js), drawn as the model's dashed badge once; never an official
        // level's name on a model value. An official tile keeps its level face.
        const badge = t.model
          ? h("span", { class: "tsu-pc-model" }, t.value)
          : t.levelKey ? h("span", { class: "tsu-pc-lvl tsu-pc-lvl-" + t.levelKey }, levelShort(t.levelKey)) : null;
        moreBox.appendChild(h("section", { class: "tsu-pc-tile" },
          h("h3", { class: "tsu-pc-tlabel" }, t.label),
          t.model ? h("p", { class: "tsu-pc-tvalue" }, badge)
            : h("p", { class: "tsu-pc-tvalue" }, badge, badge ? " " : null, t.value),
          t.sub.map((s) => h("p", { class: "tsu-pc-tsub" }, s)),
          t.unofficial ? h("p", { class: "tsu-pc-label" }, UNOFFICIAL_LABEL) : null,
          t.stationId ? h("button", { type: "button", class: "tsu-pc-btn", "data-fk": "sheet-gauge-tile",
            onclick: () => call("onSeeGauge", t.stationId) }, "Show gauge on map") : null));
      }
      moreBox.appendChild(h("section", { class: "tsu-pc-tile" },
        h("h3", { class: "tsu-pc-tlabel" }, "About this place"),
        h("dl", { class: "tsu-pc-facts" }, mv.facts.map((f) => h("div", { class: "tsu-pc-fact" }, h("dt", null, f[0]), h("dd", null, f[1]))))));
      moreBox.appendChild(h("p", { class: "tsu-pc-todo" }, h("b", null, "If an alert is issued for your area: "), mv.whatToDo));
      moreBox.appendChild(h("p", { class: "tsu-pc-link" },
        h("a", { href: mv.link.url, rel: "noopener noreferrer", target: "_blank", "data-fk": "sheet-region-link" }, mv.link.label, h("span", { class: "tsu-sr-only" }, " (opens in a new tab)"))));
    });
  }

  function renderStatus(nowMs) {
    if (!S.win || !S.win.has) return;
    const check = clockCheck(S.m.clock);
    if (check.ok && finite(nowMs)) check.nowMs = nowMs;
    const st = cardStatus(S.win, check);
    put("st", stB, st.text);
    put("sts", stS, st.sub || "");
    cls("stc", statusP, "tsu-pc-status" + (st.key === "withheld" ? " is-withheld" : ""));
  }

  // ---- public ------------------------------------------------------------------------------------

  function update(model) {
    if (S.destroyed) return;
    const m = model || {};
    const p = S.m;
    if (S.inited && MODEL_KEYS.every((k) => p[k] === m[k])) return;
    S.m = m;
    S.inited = true;
    // Faint model marks (lib/winddown.js): the card's model face and words turn
    // from the model's ink to muted ink (ui/place.css); the unofficial label stays.
    attr(root, "data-model", m.modelFaint === true ? "faint" : "full");
    if (!m.site || (p.site && m.site.id !== p.site.id)) S.moreSig = null;
    if (!m.site) renderHint(m);
    else renderSite(m, m.site);
  }

  function tick(nowMs) {
    if (S.destroyed || !S.inited) return;
    renderStatus(nowMs);
  }

  // Both say whether focus landed: a card in a hidden sheet cannot take it.
  function focusTitle() {
    if (S.destroyed || siteBox.hidden) return false;
    title.focus({ preventScroll: true });
    return doc.activeElement === title;
  }
  // "Arrival times - find a place", shown when no place is open: where focus
  // goes back to on a phone when the card closes and the list is not on screen.
  function focusListButton() {
    if (S.destroyed || hintBox.hidden || listBtn.hidden || !listBtn.getClientRects().length) return false;
    listBtn.focus({ preventScroll: true });
    return doc.activeElement === listBtn;
  }

  return {
    el: root,
    update,
    tick,
    focusTitle,
    focusListButton,
    // Pixels from the top of the card to the end of the answer (the last
    // model line), for sizing the sheet's peek so the window, its label, the
    // official line and the model line with its range are all in view.
    peekHeight: () => (siteBox.hidden ? hintBox.offsetHeight : Math.ceil(levels.getBoundingClientRect().bottom - root.getBoundingClientRect().top)),
    destroy: () => { S.destroyed = true; if (ro) ro.disconnect(); }
  };
}
