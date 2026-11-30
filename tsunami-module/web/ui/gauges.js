// Tide gauges and DART buoys: the section (createGauges) and the map popup
// (gaugePopup). Design decision D (docs/handoff/DESIGN_DECISIONS.md).
//
//   const g = createGauges({ doc, win, h, svgIcon, reducedMotion, onShowOnMap, onHover });
//   place g.el; g.update(model) on data changes; g.tick(nowMs) every 5 s.
//
// The DOM is built once and patched: rows are keyed by station id, words are
// written only when they change, and focus, scroll, hover and the open facts
// survive update() and tick(). The cursor is local: it never moves the map.
// Only the one 44 px button "Show <gauge> ... on the map" (in the selected
// row's facts) calls ctx.onShowOnMap. Traces are drawn once per data build as
// SVG paths in their own units (viewBox = time window x scale), so a width
// change needs no redraw and a pointer move only moves an overlay (one
// transform per line) and patches text. Every word is HTML; lines use
// currentColor.
//
// The sticky bar (time axis and read-out) never hides the row being read: its
// height is kept in --tsu-g-bar-h for the rows' scroll margin, and a row the
// reader selects or moves to is scrolled clear of it. With a mouse the read-out
// keeps its place at rest (a short how-to), so pointing at a line never grows
// the bar over it. The bar, and the table's controls and column heads, stick
// below the page's pinned status bar (--tsu-pin-h on the page root, through
// --tsu-g-stick in gauges.css).
//
// No fetch, no storage, no timers of its own beyond one animation frame, no
// markup from strings. Plain ASCII.

import * as G from "../lib/gauges.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const KEY_STEP = 5;
const REST_TIME = "Read every line at one time";
const REST_LINE = "Point at the lines or drag along them. On a row, Left and Right move the time, Enter selects the row and Escape clears.";
const PIN_HINT = "To read every line at one time, point at the lines, drag along them, or press Left and Right.";
let seq = 0;

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

// Write words only when they change; reuse the text node so no layout object is replaced.
function setText(el, text) {
  const t = text === null || text === undefined ? "" : String(text);
  const n = el.firstChild;
  if (n && n.nodeType === 3 && n === el.lastChild) { if (n.data !== t) n.data = t; return; }
  if (el.textContent !== t) el.textContent = t;
}
function setAttr(el, name, value) {
  if (value === null || value === undefined || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  const v = value === true ? "" : String(value);
  if (el.getAttribute(name) !== v) el.setAttribute(name, v);
}
function showEl(el, on) {
  if (el.hidden === !!on) el.hidden = !on;
}
function svgEl(doc, tag, cls) {
  const e = doc.createElementNS(SVG_NS, tag);
  if (cls) e.setAttribute("class", cls);
  return e;
}

// Patch a list of text lines into a <ul> or a block of <p>, reusing nodes.
function patchLines(doc, parent, tag, lines) {
  const list = lines || [];
  while (parent.children.length > list.length) parent.removeChild(parent.lastElementChild);
  for (let i = 0; i < list.length; i++) {
    let el = parent.children[i];
    if (!el) { el = doc.createElement(tag); parent.appendChild(el); }
    setText(el, list[i]);
  }
}

// Put nodes in this order inside parent, moving only what is out of place;
// focus inside a moved node is put back.
function placeChildren(doc, parent, nodes) {
  const active = doc.activeElement;
  let moved = false;
  let ref = parent.firstChild;
  for (const n of nodes) {
    if (n === ref) { ref = ref.nextSibling; continue; }
    if (active && n.contains(active)) moved = true;
    parent.insertBefore(n, ref);
  }
  for (let x = ref; x;) {
    const next = x.nextSibling;
    if (nodes.indexOf(x) < 0 && x.nodeType === 1 && x.hasAttribute("data-row-slot")) parent.removeChild(x);
    x = next;
  }
  if (moved && active && active.isConnected && typeof active.focus === "function") active.focus({ preventScroll: true });
}

export function createGauges(ctx) {
  const doc = ctx.doc;
  const win = ctx.win || (doc && doc.defaultView);
  const h = ctx.h;
  const id = "tsu-g" + (++seq);

  const S = {
    view: "lines", orderMode: "coast", revealed: false,
    pinned: null, active: null, hover: null, mapHover: null,
    cursor: null, probe: null, reveal: null,
    obs: undefined, state: undefined, originKey: undefined, stationsRef: undefined,
    model: null, domain: null, scale: { tide: null, dart: null }, prevHalf: { tide: null, dart: null }, scaleNote: { tide: null, dart: null },
    groups: [], order: [], clock: null, nowMs: null, build: 0, factsKey: null,
    mapMinutes: null, followNow: true, mapStep: 5, mapMax: null,
    loading: false, error: null, force: null, raf: 0, pending: false,
    plotBox: null, axisW: 0, barH: null, barBox: null, toolsH: null, drag: null, suppressClick: false, destroyed: false
  };
  const rows = new Map();      // id -> row parts
  const tRows = new Map();     // id -> table row parts
  const groupEls = new Map();  // group key -> group parts

  // ---- the skeleton (built once) -------------------------------------------------

  const title = h("h2", { class: "tsu-g-title", id: id + "-t" }, "Tide gauges and DART buoys");
  const offText = h("p", { class: "tsu-g-official-text" });
  const offRows = h("ul", { class: "tsu-g-official-rows", hidden: true });
  const official = h("div", { class: "tsu-g-official" }, offText, offRows);
  const force = h("p", { class: "tsu-g-force", hidden: true });
  const how = h("p", { class: "tsu-g-how", hidden: true });
  const status = h("p", { class: "tsu-g-status", hidden: true });
  const gateText = h("p", { class: "tsu-g-gate-text" });
  const gateBtn = h("button", {
    type: "button", class: "tsu-g-btn", "data-fk": "gauge-reveal", "aria-expanded": "false", "aria-controls": id + "-body",
    onclick: () => { S.revealed = !S.revealed; paintGate(); }
  }, "Show the readings");
  const gate = h("div", { class: "tsu-g-gate", hidden: true }, gateText, gateBtn);

  const viewLines = h("button", { type: "button", class: "tsu-g-segbtn", "data-fk": "gauge-view-lines", "aria-pressed": "true", onclick: () => pressView("lines", viewLines) }, "Lines");
  const viewTable = h("button", { type: "button", class: "tsu-g-segbtn", "data-fk": "gauge-view-table", "aria-pressed": "false", onclick: () => pressView("table", viewTable) }, "Table");
  const viewSeg = h("div", { class: "tsu-g-seg", role: "group", "aria-label": "Show the readings as" }, viewLines, viewTable);
  const orderCoast = h("button", { type: "button", class: "tsu-g-segbtn", "data-fk": "gauge-order-coast", "aria-pressed": "true", onclick: () => setOrder("coast") }, "Along the coast");
  const orderName = h("button", { type: "button", class: "tsu-g-segbtn", "data-fk": "gauge-order-name", "aria-pressed": "false", onclick: () => setOrder("name") }, "By name");
  const orderSeg = h("div", { class: "tsu-g-seg", role: "group", "aria-label": "Order the table" }, orderCoast, orderName);
  const orderWrap = h("div", { class: "tsu-g-order", hidden: true }, orderSeg);
  const tools = h("div", { class: "tsu-g-tools" }, viewSeg, orderWrap);

  // sticky bar: the shared time axis and the read-out (words only, nothing to press)
  const axisLab = h("span", { class: "tsu-g-axislab" }, "Time, UTC");
  const axisCur = h("span", { class: "tsu-g-axis-cur" });
  const axisMap = h("span", { class: "tsu-g-axis-map" });
  const axis = h("span", { class: "tsu-g-axis", "aria-hidden": "true" }, axisCur, axisMap, h("span", { class: "tsu-g-axis-q" }));
  const axisRow = h("div", { class: "tsu-g-axisrow" }, axisLab, axis, h("span", { class: "tsu-g-axisend" }));
  const mapNote = h("p", { class: "tsu-g-mapnote", hidden: true });
  const roTime = h("p", { class: "tsu-g-ro-time" });
  const roLine = h("p", { class: "tsu-g-ro-line" });
  const roAge = h("p", { class: "tsu-g-ro-age" });
  const readout = h("div", { class: "tsu-g-readout", "data-rest": "" }, roTime, roLine, roAge);
  const bar = h("div", { class: "tsu-g-bar" }, axisRow, mapNote, readout);

  const kindTide = kindHead("tide_gauge", "Tide gauges");
  const kindDart = kindHead("dart", "Deep-ocean buoys (DART)");
  const list = h("div", { class: "tsu-g-list" });
  // The selected row's facts and its two buttons, in flow right after the row,
  // so Tab from the row reaches "Show ... on the map" and then "Clear".
  const showBtn = h("button", { type: "button", class: "tsu-g-btn tsu-g-show", "data-fk": "gauge-show", onclick: onShow });
  const clearBtn = h("button", { type: "button", class: "tsu-g-btn tsu-g-clear", "data-fk": "gauge-clear", onclick: () => clearAll(true) }, "Clear");
  const detailTitle = h("p", { class: "tsu-g-detail-title" });
  const detailActions = h("div", { class: "tsu-g-detail-actions" }, showBtn, clearBtn);
  const detailFacts = h("ul", { class: "tsu-g-facts" });
  const detail = h("div", { class: "tsu-g-detail", hidden: true, "data-row-slot": "" }, detailTitle, detailActions, detailFacts);
  const lines = h("div", { class: "tsu-g-lines" }, bar, list);

  const caption = h("caption", null);
  const thName = h("th", { scope: "col", class: "tsu-g-th-name", "aria-sort": "none" }, "Instrument");
  const thPlace = h("th", { scope: "col", class: "tsu-g-th-place" }, "Kind and place");
  const thead = h("thead", null, h("tr", null,
    thName,
    thPlace,
    h("th", { scope: "col" }, "Newest reading"),
    h("th", { scope: "col", class: "tsu-num" }, "Residual at the newest reading"),
    h("th", { scope: "col", class: "tsu-num" }, "Readings since the earthquake"),
    h("th", { scope: "col" }, "Status")));
  const table = h("table", { class: "tsu-g-table" }, caption, thead);
  const tableWrap = h("div", { class: "tsu-g-tablewrap", hidden: true }, table);
  const body = h("div", { class: "tsu-g-body", id: id + "-body" }, tools, lines, tableWrap);
  const foot = h("p", { class: "tsu-g-foot" });
  const clockLine = h("p", { class: "tsu-g-foot tsu-g-clockline" });
  const live = h("div", { class: "tsu-g-sr", "aria-live": "polite" });
  const el = h("section", { class: "tsu-g", "aria-labelledby": id + "-t", "data-view": "lines" },
    h("div", { class: "tsu-g-head" }, title, official, force, how, status, gate), body, foot, clockLine, live);

  function kindHead(kind, word) {
    const line = h("p", { class: "tsu-g-meta" });
    const scale = h("p", { class: "tsu-g-meta" });
    const change = h("p", { class: "tsu-g-meta tsu-g-change", hidden: true });
    const caution = h("p", { class: "tsu-g-meta tsu-g-caution", hidden: true });
    const where = kind === "dart" ? h("p", { class: "tsu-g-meta" }, "Their positions are not in this page's data, so the buoys are not on the map.") : null;
    const head = h("div", { class: "tsu-g-kind", "data-kind": kind, hidden: true }, h("h3", null, word), line, scale, change, where, caution);
    return { head, line, scale, change, caution };
  }

  // The time a printed record time is compared with for its date.
  function refMs() {
    return G.dateRef(S.nowMs, S.model);
  }

  // ---- rows ----------------------------------------------------------------------

  function makeRow(tr) {
    const nm = h("span", { class: "tsu-g-nm" });
    const note = h("span", { class: "tsu-g-note", hidden: true });
    const svg = svgEl(doc, "svg", "tsu-g-svg");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const q = svgEl(doc, "line", "tsu-g-q");
    q.setAttribute("x1", "0"); q.setAttribute("x2", "0"); q.setAttribute("y1", "-1000"); q.setAttribute("y2", "1000");
    q.setAttribute("vector-effect", "non-scaling-stroke");
    const pre = svgEl(doc, "path", "tsu-g-pre");
    const post = svgEl(doc, "path", "tsu-g-post");
    for (const p of [pre, post]) { p.setAttribute("vector-effect", "non-scaling-stroke"); p.setAttribute("fill", "none"); }
    svg.appendChild(q); svg.appendChild(pre); svg.appendChild(post);
    const nodata = h("span", { class: "tsu-g-nodata", hidden: true });
    const dot = h("span", { class: "tsu-g-dotwrap" }, h("span", { class: "tsu-g-dot" }));
    const plot = h("span", { class: "tsu-g-plot", "aria-hidden": "true" },
      svg, nodata);
    const mapline = h("span", { class: "tsu-g-mapline" });
    const cur = h("span", { class: "tsu-g-cur" });
    plot.appendChild(mapline);
    plot.appendChild(cur);
    plot.appendChild(dot);
    const val = h("span", { class: "tsu-g-val", "aria-hidden": "true" });
    const btn = h("button", {
      type: "button", class: "tsu-g-row", "data-fk": "gauge-" + tr.id, "data-id": tr.id, "data-row-slot": "",
      "aria-pressed": "false", tabindex: "-1"
    }, h("span", { class: "tsu-g-name" }, nm, note), plot, val);
    return { id: tr.id, btn, nm, note, svg, q, pre, post, nodata, plot, val, dot, cur, mapline, curX: null, mapX: null, sig: null, label: null, vb: null };
  }

  // Redraw a line only when its readings or the window change. The checksum
  // covers every value: a data service may re-fit the tide on a whole record.
  function rowSig(tr) {
    const n = tr.n;
    let sum = 0;
    for (let i = 0; i < n; i++) if (!Number.isNaN(tr.v[i])) sum += tr.v[i] * ((i % 97) + 1) + tr.t[i] * 1e-3;
    return n + "|" + (n ? tr.rowMs[0] + "|" + tr.rowMs[n - 1] + "|" + sum.toFixed(6) + "|" + tr.nullCount : "") + "|" + (S.domain ? S.domain.from + "," + S.domain.to : "");
  }

  function patchRow(r, tr) {
    const sc = scaleFor(tr);
    const ref = refMs();
    const note = G.rowNote(tr, sc, S.domain, ref);
    setText(r.nm, displayName(tr));
    const beside = note.kind === "note" ? note.text : "";
    setText(r.note, beside);
    showEl(r.note, !!beside);
    setText(r.nodata, note.kind === "nodata" ? note.text : "");
    showEl(r.nodata, note.kind === "nodata");
    setAttr(r.btn, "data-nodata", note.kind === "nodata" ? "true" : null);
    setAttr(r.btn, "data-kind", tr.kind);
    const label = G.rowLabel(Object.assign({}, tr, { name: displayName(tr) }), note, sc, ref);
    if (r.label !== label) { r.label = label; r.btn.setAttribute("aria-label", label); }
    const sig = rowSig(tr);
    if (r.sig !== sig) {
      r.sig = sig;
      const p = note.kind === "nodata" ? { pre: "", post: "" } : G.tracePaths(tr, S.domain);
      setAttr(r.pre, "d", p.pre || null);
      setAttr(r.post, "d", p.post || null);
    }
    if (S.domain && sc) {
      const H = sc.half * 1.08;
      const vb = S.domain.from + " " + (-H) + " " + (S.domain.to - S.domain.from) + " " + (2 * H);
      if (r.vb !== vb) { r.vb = vb; r.svg.setAttribute("viewBox", vb); }
    }
    setAttr(r.q, "visibility", S.model && S.model.originKnown ? null : "hidden");
  }

  function displayName(tr) {
    const v = S.viewNames && S.viewNames.get(tr.id);
    return v || tr.name;
  }

  function scaleFor(tr) {
    return tr.kind === "dart" ? S.scale.dart : S.scale.tide;
  }

  function groupParts(g) {
    let p = groupEls.get(g.key);
    if (!p) {
      const head = h("p", { class: "tsu-g-ghead", id: id + "-g-" + g.key });
      const box = h("div", { class: "tsu-g-group", role: "group", "aria-labelledby": id + "-g-" + g.key, "data-key": g.key }, head);
      p = { box, head };
      groupEls.set(g.key, p);
    }
    setText(p.head, g.label);
    return p;
  }

  // ---- data ----------------------------------------------------------------------

  function rebuild(m) {
    const model = G.buildTraces(m.observations, isNum(m.originMs) ? m.originMs : null);
    S.model = model;
    S.build++;
    S.viewNames = new Map();
    for (const v of Array.isArray(m.stations) ? m.stations : []) {
      if (v && v.id !== undefined && v.name) S.viewNames.set(String(v.id), String(v.name));
    }
    S.domain = G.timeDomain(model);
    const tide = model.list.filter((t) => t.kind !== "dart");
    const dart = model.list.filter((t) => t.kind === "dart");
    S.scale = {
      tide: tide.length ? G.rowScale(tide, G.GAUGE_LADDER, S.domain) : null,
      dart: dart.length ? G.rowScale(dart, G.DART_LADDER, S.domain) : null
    };
    for (const k of ["tide", "dart"]) {
      const sc = S.scale[k];
      const prev = S.prevHalf[k];
      S.scaleNote[k] = sc && isNum(prev) && prev !== sc.half
        ? "The scale changed from " + prev + " m to " + sc.half + " m with this copy." : null;
      S.prevHalf[k] = sc ? sc.half : prev;
    }
    S.groups = G.gaugeGroups(model.list);
    S.sharedTide = G.sharedCaution(tide);
    S.sharedDart = G.sharedCaution(dart);
    S.order = [];
    for (const g of S.groups) for (const sid of g.ids) S.order.push(sid);

    // rows keyed by station id
    for (const tr of model.list) {
      let r = rows.get(tr.id);
      if (!r) { r = makeRow(tr); rows.set(tr.id, r); }
      patchRow(r, tr);
    }
    for (const [rid, r] of rows) {
      if (!model.byId.has(rid)) {
        const had = r.btn.contains(doc.activeElement);
        r.btn.remove();
        rows.delete(rid);
        if (had && S.order.length) focusRow(S.order[0], false);
      }
    }
    if (S.pinned && !model.byId.has(S.pinned)) S.pinned = null;
    if (S.active && !model.byId.has(S.active)) S.active = null;
    if (S.hover && !model.byId.has(S.hover)) S.hover = null;

    // groups and their order: tide heads, groups, dart head, dart group
    const top = [];
    let tideHeadPlaced = false;
    for (const g of S.groups) {
      if (g.kind === "dart") top.push(kindDart.head);
      else if (!tideHeadPlaced) { top.push(kindTide.head); tideHeadPlaced = true; }
      const p = groupParts(g);
      top.push(p.box);
      const kids = [p.head];
      for (const sid of g.ids) {
        kids.push(rows.get(sid).btn);
        if (sid === S.pinned) kids.push(detail);
      }
      placeChildren(doc, p.box, kids);
    }
    for (const [k, p] of groupEls) {
      if (!S.groups.some((g) => g.key === k)) { p.box.remove(); groupEls.delete(k); }
    }
    placeChildren(doc, list, top);
    showEl(kindTide.head, tideHeadPlaced);
    showEl(kindDart.head, S.groups.some((g) => g.kind === "dart"));

    // roving tab stop: exactly one row is in the tab order
    if (!S.active || !rows.has(S.active)) S.active = S.pinned || S.order[0] || null;
    for (const [rid, r] of rows) setAttr(r.btn, "tabindex", rid === S.active ? "0" : "-1");

    // the table is built the first time it is shown, then kept up to date
    if (S.tableBuilt) rebuildTable();
    S.plotBox = null;
  }

  function patchHeads() {
    const list = S.model ? S.model.list : [];
    for (const [k, part, kind] of [["tide", kindTide, "tide_gauge"], ["dart", kindDart, "dart"]]) {
      setText(part.line, G.kindLine(list, kind, S.clock, S.nowMs) || "");
      setText(part.scale, G.scaleLine(S.scale[k], kind) || "");
      setText(part.change, S.scaleNote[k] || "");
      showEl(part.change, !!S.scaleNote[k]);
      const c = k === "tide" ? S.sharedTide : S.sharedDart;
      setText(part.caution, c ? "Data service note: " + c : "");
      showEl(part.caution, !!c);
    }
    setText(foot, (S.model && G.sourcesLine(S.model, refMs())) || "");
    showEl(foot, !!(S.model && S.model.list.length));
    setText(clockLine, G.clockWords(S.clock));
    showEl(clockLine, !!(S.model && S.model.list.length));
    patchCaption();
  }

  function haveLines() {
    return !!(S.model && S.model.list.length);
  }
  function gateOpen() {
    return !S.force || S.revealed;
  }

  function patchStatus() {
    let text = "";
    const have = haveLines();
    if (!have && S.loading) text = "Loading the gauge and buoy readings.";
    else if (!have && S.error) text = "The gauge and buoy readings could not be loaded (" + S.error + "). The warning center's words above do not depend on them.";
    else if (have && S.error) text = "The newest gauge and buoy readings could not be loaded (" + S.error + "); the lines below are from the last copy that loaded.";
    else if (S.model && !have) text = "This copy holds no gauge or buoy readings.";
    if (have && S.domain && S.model.originKnown && S.domain.quakeBefore) {
      text += (text ? " " : "") + "The earthquake (" + G.utcClock(S.model.originMs, refMs()) + ") is before these readings; this copy no longer holds the hour before it.";
    } else if (have && S.model && !S.model.originKnown) {
      text += (text ? " " : "") + "The earthquake time is not reported, so the lines have no earthquake mark.";
    }
    setText(status, text);
    showEl(status, !!text);
    showEl(tools, have);
    // how to read the lines: said from the window itself, and only while the lines can be seen
    setText(how, have ? G.howWords(S.model, S.domain) : "");
    showEl(how, have && gateOpen());
  }

  function patchOfficial() {
    const o = G.officialObservations(S.state || null, refMs());
    setText(offText, o.text);
    patchLines(doc, offRows, "li", o.rows);
    showEl(offRows, o.rows.length > 0);
    const was = S.force;
    S.force = G.inForce(S.state || null);
    // A reader already inside the readings keeps them when an alert begins.
    if (S.force && !was && body.contains(doc.activeElement)) S.revealed = true;
    setText(force, S.force ? S.force.text : "");
    setAttr(force, "data-level", S.force ? S.force.level : null);
    showEl(force, !!S.force);
    paintGate();
  }

  function paintGate() {
    const gated = !!S.force;
    showEl(gate, gated);
    const open = gateOpen();
    // closed: the flat-line warning and the reason the lines are behind the button
    setText(gateText, gated && !open
      ? "While an official " + S.force.levelLong + " is in force, the readings stay behind this button: " +
        G.FLAT_LINE.charAt(0).toLowerCase() + G.FLAT_LINE.slice(1)
      : "");
    showEl(gateText, gated && !open);
    setText(gateBtn, S.revealed ? "Hide the readings" : "Show the readings");
    setAttr(gateBtn, "aria-expanded", open ? "true" : "false");
    showEl(body, open);
    showEl(how, haveLines() && open);
  }

  // ---- table ---------------------------------------------------------------------

  function makeTRow() {
    const th = h("th", { scope: "row" });
    const place = h("td", { "data-label": "Kind and place" });
    const time = h("span", { class: "tsu-num" });
    const age = h("span", { class: "tsu-g-age" });
    const when = h("td", { "data-label": "Newest reading" }, time, " ", age);
    const res = h("td", { class: "tsu-num", "data-label": "Residual at the newest reading" });
    const count = h("td", { class: "tsu-num", "data-label": "Readings since the earthquake" });
    const st = h("td", { "data-label": "Status" });
    const tr = h("tr", null, th, place, when, res, count, st);
    return { tr, th, place, time, age, res, count, st };
  }

  function rebuildTable() {
    const rowsData = G.tableRows(S.model, S.scale, S.clock, S.nowMs);
    const byId = new Map(rowsData.map((x) => [x.id, x]));
    for (const x of rowsData) {
      let t = tRows.get(x.id);
      if (!t) { t = makeTRow(); tRows.set(x.id, t); }
      setText(t.th, displayName(S.model.byId.get(x.id)));
      setText(t.place, x.kindPlace);
      setText(t.time, x.newestTime);
      setText(t.age, x.age ? "(" + x.age + ")" : "");
      setText(t.res, x.residual);
      setText(t.count, x.count);
      setText(t.st, x.status);
    }
    for (const [k, t] of tRows) if (!byId.has(k)) { t.tr.remove(); tRows.delete(k); }
    placeTable();
  }

  function placeTable() {
    // tbodies: one per group in coast order, one in name order
    const bodies = [];
    if (S.orderMode === "name") {
      const ids = S.model.list.map((t) => t.id).sort((a, b) =>
        displayName(S.model.byId.get(a)).localeCompare(displayName(S.model.byId.get(b))));
      const tb = tbodyFor("name", null);
      placeChildren(doc, tb.body, ids.map((k) => tRows.get(k).tr));
      bodies.push(tb.body);
    } else {
      for (const g of S.groups) {
        const tb = tbodyFor(g.key, g.label);
        placeChildren(doc, tb.body, [tb.head].concat(g.ids.map((k) => tRows.get(k).tr)));
        bodies.push(tb.body);
      }
    }
    for (const [k, tb] of tbodies) if (bodies.indexOf(tb.body) < 0) { tb.body.remove(); tbodies.delete(k); }
    placeChildren(doc, table, [caption, thead].concat(bodies));
    patchCaption();
    // Only the name order is a sort by a column; the coast order is said in the caption.
    setAttr(thName, "aria-sort", S.orderMode === "name" ? "ascending" : "none");
    setAttr(thPlace, "aria-sort", null);
  }

  function patchCaption() {
    setText(caption, "Newest reading at each instrument. Residual: metres from the predicted tide (tide gauges) or from the slow trend (buoys). " +
      "Times UTC. " + G.clockWords(S.clock) + " " + (S.orderMode === "name" ? "Ordered by name." : "Ordered along the coast, north to south, then the buoys."));
  }

  const tbodies = new Map();
  function tbodyFor(key, label) {
    let tb = tbodies.get(key);
    if (!tb) {
      const th = h("th", { scope: "rowgroup", colspan: "6" });
      const head = h("tr", { class: "tsu-g-tgroup" }, th);
      tb = { body: h("tbody", null), head, th };
      tbodies.set(key, tb);
    }
    if (label !== null) setText(tb.th, label);
    return tb;
  }

  function patchTableAges() {
    if (!S.model || !S.tableBuilt) return;
    for (const x of G.tableRows(S.model, S.scale, S.clock, S.nowMs)) {
      const t = tRows.get(x.id);
      if (t) { setText(t.time, x.newestTime); setText(t.age, x.age ? "(" + x.age + ")" : ""); }
    }
  }

  // ---- views ---------------------------------------------------------------------

  function setView(v) {
    S.view = v === "table" ? "table" : "lines";
    setAttr(el, "data-view", S.view);
    setAttr(viewLines, "aria-pressed", S.view === "lines" ? "true" : "false");
    setAttr(viewTable, "aria-pressed", S.view === "table" ? "true" : "false");
    if (S.view === "table" && !S.tableBuilt && S.model) { S.tableBuilt = true; rebuildTable(); }
    showEl(orderWrap, S.view === "table");
    showEl(tableWrap, S.view === "table");
    showEl(lines, S.view === "lines" && haveLines());
    if (S.view === "table") { S.probe = null; schedulePaint(); }
  }

  // A press on Lines or Table. Where the table's controls stay in view while its rows
  // scroll, going back to the lines leaves the controls far above the window; the
  // pressed button is brought back into view (clear of the pinned bar) so focus
  // never sits out of sight. Only a press does this; update() never scrolls.
  function pressView(v, btn) {
    setView(v);
    if (!btn || !btn.isConnected || typeof btn.getBoundingClientRect !== "function") return;
    const r = btn.getBoundingClientRect();
    const H = (win && win.innerHeight) || 0;
    if (H && (r.top < stickPx() || r.bottom > H) && typeof btn.scrollIntoView === "function") {
      btn.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function setOrder(o) {
    S.orderMode = o === "name" ? "name" : "coast";
    setAttr(orderCoast, "aria-pressed", S.orderMode === "coast" ? "true" : "false");
    setAttr(orderName, "aria-pressed", S.orderMode === "name" ? "true" : "false");
    if (S.model && S.tableBuilt) placeTable();
  }

  // ---- axis ----------------------------------------------------------------------

  const tickPool = [];
  function paintAxis() {
    const d = S.domain;
    const w = S.axisW;
    if (!d || !w || !S.model) return;
    // the text size is read by the resize observer (after layout), so a data build forces no style pass
    const fs = S.axisFs || 12;
    const ticks = G.axisTicks(d, S.model.originKnown ? S.model.originMs : null, w, fs * 0.6, 12);
    for (let i = 0; i < ticks.length; i++) {
      let t = tickPool[i];
      if (!t) { t = h("span", { class: "tsu-g-tick" }); tickPool.push(t); axis.appendChild(t); }
      setText(t, ticks[i].label);
      setAttr(t, "data-kind", ticks[i].kind);
      setAttr(t, "data-align", ticks[i].align);
      const left = (ticks[i].frac * 100).toFixed(3) + "%";
      if (t.style.left !== left) t.style.left = left;
      showEl(t, true);
    }
    for (let i = ticks.length; i < tickPool.length; i++) showEl(tickPool[i], false);
    const q = axis.querySelector(".tsu-g-axis-q");
    if (d && d.quakeInView) {
      q.style.left = ((-d.from) / (d.to - d.from) * 100).toFixed(3) + "%";
      showEl(q, true);
    } else showEl(q, false);
  }

  // ---- cursor, map time, read-out --------------------------------------------------

  function fracOf(min) {
    const d = S.domain;
    if (!d || !isNum(min)) return null;
    return (min - d.from) / (d.to - d.from);
  }

  function minuteAt(clientX) {
    const d = S.domain;
    if (!d) return null;
    if (!S.plotBox) {
      const first = S.order.length ? rows.get(S.order.find((k) => rows.get(k) && !rows.get(k).btn.hasAttribute("data-nodata")) || S.order[0]) : null;
      if (!first) return null;
      const rc = first.plot.getBoundingClientRect();
      if (!(rc.width > 0)) return null;
      S.plotBox = { left: rc.left, width: rc.width };
    }
    const f = Math.max(0, Math.min(1, (clientX - S.plotBox.left) / S.plotBox.width));
    let m = G.snapMinute(d.from + f * (d.to - d.from), S.model.baseMs);
    return Math.max(d.from, Math.min(d.to, m));
  }

  function target() {
    if (S.pinned && rows.has(S.pinned)) return S.pinned;
    if (S.probe !== null && S.hover) return S.hover;
    if (S.active && list.contains(doc.activeElement)) return S.active;
    return null;
  }

  function schedulePaint() {
    if (S.destroyed || S.pending) return;
    S.pending = true;
    const raf = win && win.requestAnimationFrame ? win.requestAnimationFrame.bind(win) : (f) => f();
    S.raf = raf(() => { S.pending = false; S.raf = 0; paintCursor(); });
  }

  function paintCursor() {
    if (S.destroyed || !S.model) return;
    const d = S.domain;
    const t = S.probe !== null ? S.probe : S.cursor;
    const f = fracOf(t);
    const on = f !== null && S.view === "lines";
    setAttr(lines, "data-cursor", on ? "true" : null);
    // one transform per line, on elements inside a contained box: no layout, no SVG restyle
    const tx = on ? "translateX(" + (f * 100).toFixed(3) + "%)" : null;
    if (tx) {
      axisCur.style.transform = tx;
      for (const r of rows.values()) if (r.curX !== tx) { r.curX = tx; r.cur.style.transform = tx; }
    }
    const ref = refMs();
    const ctxW = { originMs: S.model.originKnown ? S.model.originMs : null, baseMs: S.model.baseMs, refMs: ref };
    for (const sid of S.order) {
      const r = rows.get(sid);
      const tr = S.model.byId.get(sid);
      if (!r || !tr) continue;
      if (!on) { setText(r.val, ""); continue; }
      // beyond the scale the value column says "off scale"; the read-out carries the qualified number
      const w = G.cursorWords(tr, t, Object.assign({ half: scaleFor(tr) ? scaleFor(tr).half : null }, ctxW));
      setText(r.val, r.btn.hasAttribute("data-nodata") ? "" : w.short);
    }
    // row states
    const tgt = target();
    for (const [rid, r] of rows) {
      setAttr(r.btn, "aria-pressed", rid === S.pinned ? "true" : "false");
      const hov = rid === S.hover || rid === S.mapHover;
      if (r.btn.classList.contains("is-hover") !== hov) r.btn.classList.toggle("is-hover", hov);
      const isT = rid === tgt && on;
      if (r.btn.classList.contains("is-target") !== isT) r.btn.classList.toggle("is-target", isT);
      if (isT) {
        const tr = S.model.byId.get(rid);
        const sc = scaleFor(tr);
        const rd = G.valueAt(tr, t);
        if (rd.kind === "reading" && sc) {
          const H = sc.half * 1.08;
          const fy = Math.max(0, Math.min(1, (H - rd.value) / (2 * H)));
          const fx = fracOf(rd.min);
          r.dot.style.transform = "translate(" + (fx * 100).toFixed(3) + "%, " + (fy * 100).toFixed(3) + "%)";
          showEl(r.dot, true);
        } else showEl(r.dot, false);
      }
    }
    // the map's time, when it does not follow now
    const mapOn = !S.followNow && isNum(S.mapMinutes) && d;
    const mf = mapOn ? fracOf(S.mapMinutes) : null;
    const mapIn = mf !== null && mf >= 0 && mf <= 1;
    setAttr(lines, "data-map", mapIn ? "true" : null);
    if (mapIn) {
      const mx = "translateX(" + (mf * 100).toFixed(3) + "%)";
      if (axisMap.style.transform !== mx) axisMap.style.transform = mx;
      for (const r of rows.values()) if (r.mapX !== mx) { r.mapX = mx; r.mapline.style.transform = mx; }
    }
    let mapText = "";
    if (mapOn) {
      const words = G.mapTimeWords(S.mapMinutes, S.model.originKnown ? S.model.originMs : null);
      if (mapIn) mapText = "Dashed line: the map's time, " + words + ".";
      else if (mf > 1) mapText = "The map's time, " + words + ", is after the newest reading.";
      else mapText = "The map's time, " + words + ", is before these readings.";
    }
    setText(mapNote, mapText);
    showEl(mapNote, !!mapText);
    paintReadout(t, tgt, ctxW);
    paintDetail(ctxW);
    // a row the reader just selected or moved to is never left under the bar
    if (S.reveal) { const rid = S.reveal; S.reveal = null; revealRow(rid, "nearest"); }
  }

  function paintReadout(t, tgt, ctxW) {
    const active = (t !== null && S.view === "lines") || !!S.pinned;
    // At rest the read-out says how to use it. On a touch screen it is then
    // folded away (CSS), so the bar is only the axis while scrolling.
    setAttr(readout, "data-rest", active ? null : "");
    const tr = tgt ? S.model.byId.get(tgt) : null;
    const sc = tr ? scaleFor(tr) : null;
    if (t !== null) {
      const w = G.cursorWords(tr ? Object.assign({}, tr, { name: displayName(tr) }) : null, t, Object.assign({ half: sc ? sc.half : null }, ctxW));
      setText(roTime, w.timeLine);
      setText(roLine, tr ? w.line : "The reading at this time is beside each line.");
    } else if (tr) {
      setText(roTime, displayName(tr));
      setText(roLine, PIN_HINT);
    } else {
      setText(roTime, REST_TIME);
      setText(roLine, REST_LINE);
    }
    const nw = tr ? G.newestReading(tr) : null;
    setText(roAge, tr ? (nw ? "Newest reading " + G.utcClock(nw.ms, ctxW.refMs) + ", " + G.ageWords(nw.ms, S.clock, S.nowMs) + "." : "No readings in this copy.") : "");
  }

  // The selected row's facts and buttons, in flow under the row.
  function paintDetail(ctxW) {
    const pin = S.pinned && rows.has(S.pinned) ? S.model.byId.get(S.pinned) : null;
    if (!pin) {
      if (detail.contains(doc.activeElement)) focusRow(S.active || S.order[0], false);
      showEl(detail, false);
      return;
    }
    const key = S.pinned + "|" + S.build + "|" + S.nowMs + "|" + (S.clock ? S.clock.kind : "");
    if (key !== S.factsKey) {
      S.factsKey = key;
      setText(detailTitle, displayName(pin));
      const facts = G.stationFacts(Object.assign({}, pin, { name: displayName(pin) }), {
        scale: scaleFor(pin), clock: S.clock, nowMs: S.nowMs, refMs: ctxW.refMs,
        fromMin: S.domain ? S.domain.from : null,
        sharedCaution: pin.kind === "dart" ? S.sharedDart : S.sharedTide
      });
      patchLines(doc, detailFacts, "li", facts);
    }
    const r = rows.get(S.pinned);
    if (detail.previousSibling !== r.btn) {
      const had = detail.contains(doc.activeElement) ? doc.activeElement : null;
      r.btn.after(detail);
      if (had && had.isConnected) had.focus({ preventScroll: true });
    }
    // the one button that moves the map: the selected gauge at the committed cursor
    const canShow = pin.lat !== null && pin.lon !== null;
    if (canShow) {
      const link = G.linkTime(S.cursor, S.mapMax, S.mapStep);
      const name = displayName(pin);
      setText(showBtn, link.minutes === null
        ? "Show " + name + " on the map"
        : "Show " + name + " at " + G.mapTimeWords(link.minutes, ctxW.originMs) + " on the map");
      showBtn._tsuLink = { id: pin.id, minutes: link.minutes };
    } else if (showBtn.contains(doc.activeElement)) {
      clearBtn.focus({ preventScroll: true });
    }
    showEl(showBtn, canShow);
    showEl(detail, true);
  }

  function onShow() {
    const l = showBtn._tsuLink;
    if (l && typeof ctx.onShowOnMap === "function") ctx.onShowOnMap(l.id, l.minutes);
  }

  function clearAll(fromButton) {
    S.cursor = null;
    S.probe = null;
    S.pinned = null;
    if (fromButton) focusRow(S.active || S.order[0], false);
    schedulePaint();
    announce("Cleared.");
  }

  function announce(text) {
    setText(live, text);
  }

  // Roving tab stop: exactly one row button is in the tab order.
  function setActive(rid) {
    const r = rid && rows.get(rid);
    if (!r) return null;
    if (S.active !== rid) {
      const old = S.active && rows.get(S.active);
      if (old) old.btn.setAttribute("tabindex", "-1");
      S.active = rid;
    }
    if (r.btn.getAttribute("tabindex") !== "0") r.btn.setAttribute("tabindex", "0");
    return r;
  }

  // The bar's height, for the rows' scroll margin (0 when it does not stick).
  function writeBarH(px) {
    const v = Math.max(0, Math.ceil(px)) + "px";
    if (S.barH !== v) { S.barH = v; list.style.setProperty("--tsu-g-bar-h", v); }
  }
  // Where the sticky parts stop, in px: the page's pinned status bar
  // (--tsu-g-stick resolves --tsu-pin-h, which the page sets on its root).
  function stickPx() {
    if (!win || typeof win.getComputedStyle !== "function") return 0;
    const v = String(win.getComputedStyle(el).getPropertyValue("--tsu-g-stick") || "").trim();
    const n = parseFloat(v);
    if (!isNum(n)) return 0;
    if (/rem$/.test(v)) return n * (parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16);
    if (/em$/.test(v)) return n * (parseFloat(win.getComputedStyle(el).fontSize) || 16);
    return n;
  }
  // The bar stops sticking when, with the pinned status bar above it, it would
  // cover too much of the window (large text on a phone, a long pinned bar).
  function judgeStick(px) {
    if (!isNum(px)) return;
    const H = (win && win.innerHeight) || 800;
    const tall = px > H / 3 || px + stickPx() > H / 2;
    setAttr(bar, "data-static", tall ? "true" : null);
    writeBarH(tall ? 0 : px);
  }
  function syncBarH() {
    writeBarH(bar.hasAttribute("data-static") || lines.hidden ? 0 : bar.getBoundingClientRect().height);
  }

  // Scroll a row so the sticky bar does not cover it (its scroll margin holds
  // the bar's height, measured now: the read-out may have just opened).
  function revealRow(rid, block) {
    const r = rows.get(rid);
    if (!r || lines.hidden || !r.btn.isConnected || typeof r.btn.scrollIntoView !== "function") return;
    syncBarH();
    r.btn.scrollIntoView({ block: block || "nearest", inline: "nearest" });
  }

  function focusRow(rid, scroll) {
    const r = setActive(rid);
    if (!r) return;
    if (doc.activeElement !== r.btn) r.btn.focus({ preventScroll: true });
    if (scroll) revealRow(rid, "nearest");
  }

  function speakCursor() {
    if (S.cursor === null || !S.model) return;
    const rid = S.pinned || S.active;
    const tr = rid ? S.model.byId.get(rid) : null;
    const sc = tr ? scaleFor(tr) : null;
    const w = G.cursorWords(tr ? Object.assign({}, tr, { name: displayName(tr) }) : null, S.cursor,
      { half: sc ? sc.half : null, originMs: S.model.originKnown ? S.model.originMs : null, baseMs: S.model.baseMs, refMs: refMs() });
    announce(w.timeLine + ". " + (w.line || ""));
  }

  // ---- input ---------------------------------------------------------------------

  function rowOf(node) {
    const b = node && node.closest ? node.closest(".tsu-g-row") : null;
    return b && list.contains(b) ? b.getAttribute("data-id") : null;
  }
  function inPlot(node) {
    return !!(node && node.closest && node.closest(".tsu-g-plot"));
  }

  // Mouse and pen: pointing at a line, or at the time axis above the lines,
  // moves the local cursor. Crossing a gap (row padding, a group head, the
  // facts, the read-out) keeps the last row and time, so nothing blinks or
  // moves while the pointer passes; leaving the lines and their bar clears both.
  lines.addEventListener("pointermove", (ev) => {
    if (!S.model || (ev.pointerType !== "mouse" && ev.pointerType !== "pen")) return;
    const rid = rowOf(ev.target);
    let paint = false;
    if (rid !== null && rid !== S.hover) {
      S.hover = rid;
      if (typeof ctx.onHover === "function") ctx.onHover(rid);
      paint = true;
    }
    if (inPlot(ev.target) || axis.contains(ev.target)) {
      const m = minuteAt(ev.clientX);
      if (m !== S.probe) { S.probe = m; paint = true; }
    }
    if (paint) schedulePaint();
  });
  lines.addEventListener("pointerleave", (ev) => {
    if (ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    const had = S.hover !== null || S.probe !== null;
    S.hover = null;
    S.probe = null;
    if (had && typeof ctx.onHover === "function") ctx.onHover(null);
    if (had) schedulePaint();
  });
  list.addEventListener("pointermove", (ev) => {
    if (!S.model || ev.pointerType === "mouse" || ev.pointerType === "pen") return;
    // touch: a mostly sideways drag on a line selects that row and moves the local cursor
    const dr = S.drag;
    if (!dr || dr.pointerId !== ev.pointerId) return;
    const dx = ev.clientX - dr.x;
    const dy = ev.clientY - dr.y;
    if (!dr.moving && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
      dr.moving = true;
      S.pinned = dr.rid;
      setActive(dr.rid);
    }
    if (dr.moving) {
      const m = minuteAt(ev.clientX);
      if (m !== S.cursor) { S.cursor = m; schedulePaint(); }
    }
  });
  list.addEventListener("pointerdown", (ev) => {
    S.suppressClick = false;
    if (ev.pointerType === "mouse") return;
    const rid = rowOf(ev.target);
    S.drag = rid ? { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, moving: false, inPlot: inPlot(ev.target), rid } : null;
  });
  // A touch tap is handled on pointerup (a browser may drop the click after a
  // drag); the click that may follow it is then ignored.
  const endDrag = (ev) => {
    const dr = S.drag;
    if (!dr || dr.pointerId !== ev.pointerId) return;
    S.drag = null;
    if (dr.moving) {
      S.suppressClick = true;
      S.reveal = dr.rid;
      schedulePaint();
      return;
    }
    const rid = rowOf(ev.target);
    if (!rid) return;
    S.tapAt = win && win.performance ? win.performance.now() : Date.now();
    activate(rid, dr.inPlot && inPlot(ev.target), ev.clientX, true);
  };
  list.addEventListener("pointerup", endDrag);
  list.addEventListener("pointercancel", (ev) => { if (S.drag && S.drag.pointerId === ev.pointerId) S.drag = null; });
  // Select a row: on its line, also put the local cursor there; elsewhere, toggle.
  // A touch tap only moves the row's tab stop: the browser focuses the button
  // itself if it does (as a pointer focus, so no focus ring is drawn). Focusing it
  // from script here, before the browser's own focus, would draw the keyboard ring
  // round a row the reader only tapped.
  function activate(rid, onLine, clientX, byTouch) {
    if (onLine) {
      S.cursor = minuteAt(clientX);
      S.pinned = rid;
    } else {
      S.pinned = S.pinned === rid ? null : rid;
    }
    if (byTouch) setActive(rid);
    else focusRow(rid, false);
    S.reveal = rid;
    schedulePaint();
  }
  list.addEventListener("click", (ev) => {
    const rid = rowOf(ev.target);
    if (!rid) return;
    if (S.suppressClick) { S.suppressClick = false; return; }
    const now = win && win.performance ? win.performance.now() : Date.now();
    if (ev.detail > 0 && S.tapAt && now - S.tapAt < 800) { S.tapAt = 0; return; }
    activate(rid, ev.detail > 0 && inPlot(ev.target), ev.clientX);
  });
  list.addEventListener("focusin", (ev) => {
    const rid = rowOf(ev.target);
    if (!rid) return;
    setActive(rid);
    if (typeof ctx.onHover === "function" && S.hover === null) ctx.onHover(rid);
    schedulePaint();
  });
  list.addEventListener("focusout", (ev) => {
    if (ev.relatedTarget && list.contains(ev.relatedTarget)) return;
    if (typeof ctx.onHover === "function" && S.hover === null) ctx.onHover(null);
    schedulePaint();
  });
  list.addEventListener("keydown", (ev) => {
    const rid = rowOf(ev.target);
    if (!rid || !S.domain) return;
    const i = S.order.indexOf(rid);
    let handled = true;
    if (ev.key === "ArrowDown") focusRow(S.order[Math.min(S.order.length - 1, i + 1)], true);
    else if (ev.key === "ArrowUp") focusRow(S.order[Math.max(0, i - 1)], true);
    else if (ev.key === "Home") focusRow(S.order[0], true);
    else if (ev.key === "End") focusRow(S.order[S.order.length - 1], true);
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "PageUp" || ev.key === "PageDown") {
      const d = S.domain;
      const step = ev.key === "PageUp" || ev.key === "PageDown" ? 60 : ev.shiftKey ? 1 : KEY_STEP;
      const dir = ev.key === "ArrowLeft" || ev.key === "PageUp" ? -1 : 1;
      // Keys move on the map slider's own grid (minutes after the earthquake), so the
      // read-out time and the map time of "Show ... on the map" are the same minute.
      const grid = (m) => Math.round(m / step) * step;
      let next;
      if (S.cursor === null) {
        // first press: start from the map's time when it is set, else the newest reading
        next = !S.followNow && isNum(S.mapMinutes) && S.mapMinutes >= d.from && S.mapMinutes <= d.to ? S.mapMinutes : d.to;
        next = grid(next);
      } else {
        // the next grid minute in the pressed direction (a pointer may have left it between)
        const onGrid = Math.abs(grid(S.cursor) - S.cursor) < 1e-6;
        next = onGrid ? S.cursor + dir * step : (dir > 0 ? Math.ceil(S.cursor / step) : Math.floor(S.cursor / step)) * step;
      }
      while (next > d.to + 1e-6) next -= step;
      while (next < d.from - 1e-6) next += step;
      S.cursor = next;
      S.reveal = rid;
      schedulePaint();
      speakCursor();
    } else if (ev.key === "Escape") {
      if (S.cursor !== null) { S.cursor = null; announce("Time cleared."); schedulePaint(); }
      else if (S.pinned !== null) { S.pinned = null; schedulePaint(); }
      else handled = false;
    } else handled = false;
    if (handled) { ev.preventDefault(); ev.stopPropagation(); }
  });
  // Escape on the selected row's buttons clears the time and the selection and returns to the row.
  detail.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (S.cursor !== null || S.pinned !== null) {
      ev.preventDefault();
      ev.stopPropagation();
      clearAll(true);
    }
  });

  // The axis is re-labelled when its width or its text size changes (its
  // height is in rem); the bar stops sticking when it would cover too much of
  // the window (judgeStick), and its height is kept for the rows' scroll
  // margin. The table's controls' height is kept for its sticky column heads.
  let ro = null;
  if (win && typeof win.ResizeObserver === "function") {
    ro = new win.ResizeObserver((entries) => {
      for (const e of entries) {
        const r = e.contentRect;
        const box = e.borderBoxSize && e.borderBoxSize[0] ? e.borderBoxSize[0].blockSize : e.target.offsetHeight;
        if (e.target === axis) {
          const key = Math.round(r.width) + "x" + Math.round(r.height);
          S.plotBox = null;
          if (key !== S.axisKey) {
            S.axisKey = key;
            S.axisW = Math.round(r.width);
            if (win.getComputedStyle) S.axisFs = parseFloat(win.getComputedStyle(axis).fontSize) || 12;
            paintAxis();
          }
        } else if (e.target === bar) {
          S.barBox = box;
          judgeStick(box);
        } else if (e.target === tools) {
          const v = Math.max(0, Math.ceil(box)) + "px";
          if (S.toolsH !== v) { S.toolsH = v; el.style.setProperty("--tsu-g-tools-h", v); }
        }
      }
    });
    ro.observe(axis);
    // border boxes: the bar's and the controls' padding is part of what they cover
    ro.observe(bar, { box: "border-box" });
    ro.observe(tools, { box: "border-box" });
  }

  // ---- the interface -----------------------------------------------------------

  function update(model) {
    if (S.destroyed) return;
    const m = model || {};
    const originKey = isNum(m.originMs) ? m.originMs : null;
    S.clock = m.clock || S.clock || null;
    if (S.nowMs === null) {
      S.nowMs = isNum(m.nowMs) ? m.nowMs : S.clock && typeof S.clock.now === "function" ? S.clock.now() : null;
    }
    S.loading = !!m.loading;
    S.error = m.error ? String(m.error) : null;
    S.followNow = m.followNow !== false;
    S.mapMinutes = isNum(m.mapMinutes) ? m.mapMinutes : null;
    if (isNum(m.mapStep) && m.mapStep > 0) S.mapStep = m.mapStep;
    S.mapMax = isNum(m.mapMax) ? m.mapMax : null;
    const dataChanged = m.observations !== S.obs || originKey !== S.originKey || m.stations !== S.stationsRef;
    if (dataChanged) {
      S.obs = m.observations;
      S.originKey = originKey;
      S.stationsRef = m.stations;
      if (m.observations) {
        rebuild(m);
        paintAxis();
      } else if (!S.model) {
        S.model = null;
      }
    }
    if (m.state !== S.state) { S.state = m.state; patchOfficial(); }
    if (!S.orderMode) setOrder("coast");
    patchHeads();
    patchStatus();
    setView(S.view);
    schedulePaint();
  }

  function tick(nowMs) {
    if (S.destroyed) return;
    S.nowMs = isNum(nowMs) ? nowMs : S.clock && typeof S.clock.now === "function" ? S.clock.now() : null;
    patchHeads();
    patchTableAges();
    // the pinned status bar shows, hides or grows without resizing the bar: judge again
    if (isNum(S.barBox)) judgeStick(S.barBox);
    if (S.model) schedulePaint();
  }

  function select(stationId, opts) {
    const o = opts || {};
    const rid = stationId === null || stationId === undefined ? null : String(stationId);
    if (!rid || !rows.has(rid)) return false;
    S.pinned = rid;
    if (S.force && !S.revealed) { S.revealed = true; paintGate(); }
    if (S.view !== "lines") setView("lines");
    const r = setActive(rid);
    S.reveal = null;
    paintCursor();
    if (o.scroll) revealRow(rid, "center");
    if (o.focus) r.btn.focus({ preventScroll: true });
    return true;
  }

  function setHover(stationId) {
    const rid = stationId === null || stationId === undefined ? null : String(stationId);
    if (rid === S.mapHover) return;
    S.mapHover = rid;
    schedulePaint();
  }

  function destroy() {
    S.destroyed = true;
    if (ro) ro.disconnect();
    if (S.raf && win && win.cancelAnimationFrame) win.cancelAnimationFrame(S.raf);
  }

  return { el, update, tick, select, setHover, destroy };
}

// ---- the map popup for a gauge --------------------------------------------------

const traceCache = new WeakMap();
function tracesFor(observations, originMs) {
  if (!observations || typeof observations !== "object") return null;
  const hit = traceCache.get(observations);
  if (hit && hit.originKey === originMs) return hit;
  const model = G.buildTraces(observations, isNum(originMs) ? originMs : null);
  const domain = G.timeDomain(model);
  const tide = model.list.filter((t) => t.kind !== "dart");
  const dart = model.list.filter((t) => t.kind === "dart");
  const out = {
    originKey: originMs, model, domain,
    tide: tide.length ? G.rowScale(tide, G.GAUGE_LADDER, domain) : null,
    dart: dart.length ? G.rowScale(dart, G.DART_LADDER, domain) : null,
    sharedTide: G.sharedCaution(tide), sharedDart: G.sharedCaution(dart)
  };
  traceCache.set(observations, out);
  return out;
}

// The popup for a gauge mark, built from the same words as the section: the
// in-force lead first, name, kind and place, the newest reading with its time
// (no age: a popup does not tick; the date when it is from another day), for a
// record that leaves the scale its count and the one neutral sentence (the
// rest of its counted facts stay with its readings in the section, behind
// "See its readings", so the popup fits the map), and no level, no status
// tag, no tide-included or water-column height. station: a station view
// (lib/status.js) or a raw station.
// model: { observations, state, clock, originMs, onSeeReadings? }.
export function gaugePopup(h, station, model) {
  const m = model || {};
  const s = station || {};
  const sid = String(s.station_id !== undefined ? s.station_id : s.id);
  const cache = tracesFor(m.observations, m.originMs);
  let tr = cache ? cache.model.byId.get(sid) : null;
  let raw = null;
  if (!tr) {
    raw = s.station_id !== undefined ? s : null;
    tr = raw ? G.stationTrace(raw, isNum(m.originMs) ? m.originMs : null, isNum(m.originMs) ? m.originMs : null) : null;
  }
  const name = s.name ? String(s.name) : tr ? tr.name : "station " + sid;
  const scale = tr && cache ? (tr.kind === "dart" ? cache.dart : cache.tide) : null;
  const force = G.inForce(m.state || null);
  const clockNow = m.clock && typeof m.clock.now === "function" ? m.clock.now() : null;
  const ref = G.dateRef(clockNow, cache ? cache.model : null);
  const kids = [];
  if (force) kids.push(h("p", { class: "tsu-g-pop-lead" }, G.DO_NOT_WAIT + ": waves can arrive for hours and the first may not be the largest."));
  kids.push(h("p", { class: "tsu-pop-title" }, name));
  if (tr) {
    const facts = G.stationFacts(Object.assign({}, tr, { name }), {
      scale, clock: m.clock || null, nowMs: null, refMs: ref,
      fromMin: cache && cache.domain ? cache.domain.from : null, noAge: true, brief: true
    });
    kids.push(h("p", { class: "tsu-pop-sub" }, facts[0]));
    kids.push(h("ul", { class: "tsu-g-pop-facts" }, facts.slice(1).map((f) => h("li", null, f))));
  } else {
    kids.push(h("p", { class: "tsu-pop-sub" }, "Readings for this station are not in this copy."));
  }
  kids.push(h("p", { class: "tsu-pop-label" }, "Instrument reading, not a model value. " + G.FLAT_LINE));
  if (typeof m.onSeeReadings === "function") {
    kids.push(h("button", { type: "button", class: "tsu-g-btn", "data-fk": "pop-gauge-readings", onclick: () => m.onSeeReadings(sid) }, "See its readings"));
  }
  return h("div", { class: "tsu-pop tsu-g-pop" }, kids);
}
