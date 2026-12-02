// The status stack and its Details panel (A-calm system).
//
//   const status = createStatus(ctx);
//   status.el      the stack: level band, headline, notes (two, then a 44 px
//                  "+n more" control into Details), freshness line (right
//                  under the band while the copy may be out of date), coastal
//                  sentence, and (phones) the red-line sentence; plus two
//                  hidden live regions (polite, and assertive for a rise)
//   status.panel   the Details panel (the conductor places it in the map stage)
//   status.pin     the slim status bar shown past the map (trackPin): level,
//                  flags, how current the copy is, headline
//
// Model fields read besides those in DESIGN_DECISIONS: views (places, for the
// model's method words), partialBuild (payload names of a newer build not
// yet loaded: a note), noMap (no red-line sentence).
//   status.update(model)  status.tick(nowMs, deviceNowMs)
//   status.setOpen(open, focusBack, opener)  status.isOpen()  status.openAt(key)
//   status.trackPin(stageEl)  status.setPinned(on)  status.destroy()
//
// ctx = { doc, win, h, svgIcon, reducedMotion, onOpenTime, onMeasure,
//         onOpenChange?, onVerify?, onShowCoastalOnMap? }
//
// onOpenChange(open) runs every time Details opens or closes, whoever asked
// (its own controls, Escape, the conductor), before focus moves: the
// conductor closes the other panels there and takes the covered map out of
// the tab order (or puts it back), so focus always lands on a usable control.
//
// The DOM is built once and patched: an update with the same words changes
// nothing, so focus, scroll position and what a screen reader hears survive
// every refresh. The words come from web/lib/statusnotes.js, which takes them
// from the page's existing view builders. No markup from strings, no storage,
// no request, no timer.

import { COASTAL_SEPARATE } from "../lib/coastal.js";
import { DETAIL_PARTS, PIN_RATIO, QUIET_LEVELS as QUIET_LIST, chevronLineParts, detailsView, pinWanted, stackView, statusChange } from "../lib/statusnotes.js";

// Official levels shown as a floating button instead of a full-width band.
const QUIET_LEVELS = new Set(QUIET_LIST);

const ICON = {
  chevron: "M6 9l6 6 6-6",
  back: "M15 18l-6-6 6-6",
  close: "M6 6l12 12M18 6L6 18"
};

let instances = 0;

export function createStatus(ctx) {
  const c = ctx || {};
  const doc = c.doc;
  const win = c.win || (doc ? doc.defaultView : null);
  const h = c.h;
  if (!doc || typeof h !== "function" || typeof c.svgIcon !== "function") {
    throw new TypeError("createStatus(ctx): ctx.doc, ctx.h and ctx.svgIcon are required");
  }
  instances += 1;
  const base = "tsu-status-" + instances;
  const panelId = base + "-details";
  const titleId = base + "-title";

  const icon = (name, cls) => {
    const s = c.svgIcon(ICON[name]);
    s.setAttribute("class", cls);
    return s;
  };
  const sr = (text) => h("span", { class: "tsu-sr-only" }, text);
  const glyph = () => h("span", { class: "tsu-glyph", "aria-hidden": "true" });
  // A link that opens a new tab says so to a screen reader.
  const extLink = (href, text, attrs) => {
    const a = Object.assign({ href, rel: "noopener noreferrer", target: "_blank" }, attrs || {});
    if (a["aria-label"]) a["aria-label"] += " (opens in a new tab)";
    return h("a", a, text, a["aria-label"] ? null : sr(" (opens in a new tab)"));
  };

  let lastModel = {};
  let lastView = null;
  let open = false;
  let opener = null;
  let detailsDirty = true;
  const partSigs = new Map();

  // ---- small patch helpers: write only what changed ----------------------
  function setText(el, text) {
    const t = text === null || text === undefined ? "" : String(text);
    if (el.textContent === t) return false;
    el.textContent = t;
    return true;
  }
  function setAttr(el, name, value) {
    if (value === null || value === undefined || value === false) {
      if (!el.hasAttribute(name)) return false;
      el.removeAttribute(name);
      return true;
    }
    const v = value === true ? "" : String(value);
    if (el.getAttribute(name) === v) return false;
    el.setAttribute(name, v);
    return true;
  }
  function setClass(el, cls) {
    if (el.className === cls) return false;
    el.className = cls;
    return true;
  }
  function setHidden(el, hidden) {
    if (el.hidden === !!hidden) return false;
    el.hidden = !!hidden;
    return true;
  }
  function verifyClick(ev) {
    if (typeof c.onVerify === "function") c.onVerify(ev);
  }

  // ---- the stack ------------------------------------------------------------
  const levelEl = h("span", { class: "tsu-band-level" });
  const flagsEl = h("span", { class: "tsu-band-flags" });
  const verifyEl = extLink("https://www.tsunami.gov", "tsunami.gov", {
    class: "tsu-band-verify", "aria-label": "Verify at tsunami.gov", "data-fk": "status-verify", onclick: verifyClick
  });
  const doorBtn = h("button", {
    type: "button", class: "tsu-band-door", "aria-expanded": "false", "aria-controls": panelId, "data-fk": "status-details",
    onclick: () => setOpen(!open, false, doorBtn)
  }, h("span", { class: "tsu-band-door-word" }, "Details"), sr(" about the official status"), icon("chevron", "tsu-band-chev"),
  h("span", { class: "tsu-band-q", "aria-hidden": "true" }, "?"));
  const band = h("div", { class: "tsu-band tsu-lvl-not_reported tsu-band-ink-light" },
    h("span", { class: "tsu-band-lead" }, levelEl, flagsEl), verifyEl, doorBtn);

  // The headline, or at a quiet level the tsunami box: its words in
  // tsunami.gov's own terms and, under them, where they come from.
  const headMain = h("span", { class: "tsu-head-main" });
  const headSub = h("span", { class: "tsu-head-sub", hidden: true });
  const headEl = h("p", { class: "tsu-status-head" }, headMain, headSub);
  const notesEl = h("ul", { class: "tsu-status-notes" });
  const noteEls = new Map();

  // "+n more": a 44 px control at the end of the last note shown, that opens
  // Details at the notes (its box reaches over the lines above and below it,
  // so it adds one line, not a 44 px row). One DOM for every width: the
  // words for a phone and for a wider screen are both here, and the sheet
  // shows the one that applies (or hides the control where nothing is held
  // back).
  const moreNText = h("span", null);
  const moreWText = h("span", null);
  const moreBtn = h("button", {
    type: "button", class: "tsu-status-more", "aria-expanded": "false", "aria-controls": panelId, "data-fk": "status-more", hidden: true,
    onclick: () => openAt("notes", moreBtn)
  }, h("span", { class: "tsu-more-narrow" }, moreNText), h("span", { class: "tsu-more-wide" }, moreWText), sr(" in Details"),
  icon("chevron", "tsu-seg-chev"));

  // How current the copy is. Under the notes while the copy is current;
  // right under the band, larger and ruled in amber, when it may be out of
  // date (the node moves; nothing is rebuilt).
  const freshGlyph = glyph();
  const freshText = h("span", { class: "tsu-fresh-text" });
  const freshEl = h("p", { class: "tsu-status-fresh" }, freshGlyph, freshText);


  // A first line whose last word carries the chevron, so the chevron never
  // sits alone on a line of its own.
  // A magnitude ("M 7.4") is kept on one line the same way (plain ASCII has no
  // no-break space, and the words stay exactly as given): its own nowrap span
  // in the head, or in the last part with the chevron when it ends the line.
  const lineWithChevron = () => {
    const pre = h("span", null);
    const keep = h("span", { class: "tsu-seg-keep" });
    const post = h("span", null);
    const last = h("span", null);
    const el = h("span", { class: "tsu-seg-l1" }, h("span", null, pre, keep, post), h("span", { class: "tsu-seg-last" }, last, icon("chevron", "tsu-seg-chev")));
    return {
      el,
      set(text) {
        const parts = chevronLineParts(text);
        return setText(pre, parts.pre) | setText(keep, parts.keep) | setText(post, parts.post) | setText(last, parts.last);
      }
    };
  };
  // The coastal statuses under the box: one row per NWS product in force
  // (lib/coastal.js coastalStatusRows), most serious first, each a button
  // that opens Details at the coastal alerts. Rows are kept by product and
  // patched in place.
  // On phones (tsunami.css: under 48rem, and the phone-on-its-side rail) the
  // product rows give way to one folded row: line 1 of coastalLine (the most
  // serious group, its regions) and a count of the other products, "+N more".
  // It opens Details, which lists every product. A problem row ("Not
  // checked: ...") never folds and is never counted. Desktop keeps every row.
  const foldSwatch = h("span", { class: "tsu-swatch-coastal", "aria-hidden": "true" });
  const foldL1 = lineWithChevron();
  const foldMoreVis = h("span", { "aria-hidden": "true" });
  const foldMoreSr = sr("");
  const foldMore = h("span", { class: "tsu-fold-more" }, foldMoreVis, foldMoreSr);
  // "+N more" rides with the last word and the chevron, never alone on a line.
  foldL1.el.lastChild.insertBefore(foldMore, foldL1.el.lastChild.lastChild);
  const foldSay = sr("");
  const foldBtn = h("button", {
    type: "button", class: "tsu-status-seg tsu-status-coastal tsu-coastal-fold", "aria-expanded": "false", "aria-controls": panelId,
    "data-fk": "status-coastal-fold", hidden: true, onclick: () => openAt("coastal", foldBtn)
  }, foldSwatch, h("span", { class: "tsu-seg-text" }, foldL1.el), foldSay);
  function patchFold(v) {
    let changed = false;
    const products = (v.coastalRows || []).filter((x) => !x.problem);
    const cl = v.coastal || {};
    const off = products.length === 0 || !cl.show;
    changed = setHidden(foldBtn, off) || changed;
    if (off) return changed;
    // The other products: those line 1 does not name (line 1 names every
    // product of the first, most serious kind).
    const named = products.filter((x) => x.kind === products[0].kind).length;
    const others = products.length - named;
    changed = !!foldL1.set(v.coastal.line1) || changed;
    changed = setText(foldMoreVis, others > 0 ? " +" + others + " more" : "") || changed;
    changed = setText(foldMoreSr, others > 0 ? ", and " + others + " more coastal " + (others === 1 ? "product" : "products") : "") || changed;
    changed = setText(foldSay, ". " + (cl.line2 ? cl.line2 + " " : "") + COASTAL_SEPARATE + " Show details.") || changed;
    changed = setAttr(foldSwatch, "data-cz", products[0].product || null) || changed;
    // A first kind of two products is two colours; one swatch must not stand for both.
    changed = setHidden(foldSwatch, named > 1) || changed;
    return changed;
  }
  const coastalWrap = h("div", { class: "tsu-status-coastals" }, foldBtn);
  const coastalRows = new Map();
  function coastalRow(key) {
    let r = coastalRows.get(key);
    if (r) return r;
    const swatch = h("span", { class: "tsu-swatch-coastal", "aria-hidden": "true" });
    const problem = h("span", { class: "tsu-glyph tsu-glyph-struck tsu-tone-amber", "aria-hidden": "true", hidden: true });
    const l1 = lineWithChevron();
    const l2 = h("span", { class: "tsu-seg-l2" });
    const say = sr("");
    const btn = h("button", {
      type: "button", class: "tsu-status-seg tsu-status-coastal", "aria-expanded": open ? "true" : "false", "aria-controls": panelId,
      "data-fk": "status-coastal-" + key, onclick: () => openAt("coastal", btn)
    }, swatch, problem, h("span", { class: "tsu-seg-text" }, l1.el, l2), say);
    r = { btn, swatch, problem, l1, l2, say };
    coastalRows.set(key, r);
    return r;
  }
  function patchCoastal(rows) {
    let changed = false;
    const keep = new Set(rows.map((x) => x.key));
    for (const [key, r] of coastalRows) {
      if (!keep.has(key)) { r.btn.remove(); coastalRows.delete(key); changed = true; }
    }
    rows.forEach((x, i) => {
      const r = coastalRow(x.key);
      changed = setClass(r.btn, "tsu-status-seg tsu-status-coastal" + (x.problem ? " tsu-coastal-tone-problem" : "")) || changed;
      if (x.product) { if (r.swatch.getAttribute("data-cz") !== x.product) { r.swatch.setAttribute("data-cz", x.product); changed = true; } }
      changed = setHidden(r.swatch, !!x.problem) || changed;
      changed = setHidden(r.problem, !x.problem) || changed;
      changed = !!r.l1.set(x.line1) || changed;
      changed = setText(r.l2, x.line2) || changed;
      changed = setText(r.say, " " + x.sr) || changed;
      // The fold is child 0; the product and problem rows follow it.
      if (coastalWrap.children[i + 1] !== r.btn) { coastalWrap.insertBefore(r.btn, coastalWrap.children[i + 1] || null); changed = true; }
    });
    return changed;
  }

  // The visible stack is not a live region: its links, buttons and the
  // freshness line would be read again on every rebuild and every region
  // change. Two hidden regions speak instead (lib/statusnotes.js
  // statusChange): `sayPolite` when the level, the message's flags or its
  // headline change, and once when the copy turns "May be out of date";
  // `sayAlert` only when the official level rises. The first update sets the
  // baseline and says nothing.
  const live = h("div", { class: "tsu-status-live" }, band, headEl, notesEl, moreBtn, freshEl, coastalWrap);
  const sayPolite = h("p", { class: "tsu-sr-only", role: "status", "aria-atomic": "true" });
  const sayAlert = h("p", { class: "tsu-sr-only", role: "alert", "aria-atomic": "true" });

  // The red-line sentence opens the time bar. Details closes first (without
  // moving focus): on a phone it covers the time bar, so the conductor's
  // onOpenTime can then focus a slider the reader can see and use.
  const waveLine = lineWithChevron();
  const waveBtn = h("button", {
    type: "button", class: "tsu-status-seg tsu-status-wave", "data-fk": "status-wave", hidden: true,
    onclick: () => {
      if (open) setOpen(false, false);
      if (typeof c.onOpenTime === "function") c.onOpenTime();
    }
  }, h("span", { class: "tsu-swatch-wave", "aria-hidden": "true" }), h("span", { class: "tsu-seg-text" }, waveLine.el),
  sr(" Open the wave timeline."));

  const el = h("section", { class: "tsu-status", "aria-label": "Official tsunami status" }, live, waveBtn, sayPolite, sayAlert);

  // A press on the band, the headline or the notes opens Details too (a big
  // target for a thumb). The Details button is the control a keyboard and a
  // screen reader use; links and buttons keep their own press.
  live.addEventListener("click", (ev) => {
    const t = ev.target;
    if (!t || !t.closest || t.closest("a, button")) return;
    if (!t.closest(".tsu-band, .tsu-status-head, .tsu-status-notes")) return;
    const sel = win && win.getSelection ? win.getSelection() : null;
    if (sel && String(sel) !== "") return;
    setOpen(true, false, doorBtn);
  });

  // ---- the slim bar past the map --------------------------------------------
  // The level, the message's flags, how current the copy is (the stack's own
  // words, amber when it may be out of date, in the same place relative to
  // the headline as in the stack) and the headline.
  const pinLevel = h("span", { class: "tsu-band-level" });
  const pinFlags = h("span", { class: "tsu-band-flags" });
  const pinBand = h("span", { class: "tsu-band tsu-lvl-not_reported tsu-band-ink-light" }, h("span", { class: "tsu-band-lead" }, pinLevel, pinFlags));
  const pinHead = h("span", { class: "tsu-pin-head" });
  const pinFreshGlyph = glyph();
  const pinFreshText = h("span", null);
  const pinFresh = h("span", { class: "tsu-pin-fresh" }, pinFreshGlyph, pinFreshText);
  const pinSr = sr(" Back to the official status.");
  const pinBtn = h("button", {
    type: "button", class: "tsu-pin-btn", "data-fk": "status-pin",
    onclick: () => {
      el.scrollIntoView({ block: "start", behavior: c.reducedMotion ? "auto" : "smooth" });
      doorBtn.focus({ preventScroll: true });
    }
  }, pinBand, pinHead, pinFresh, pinSr);
  const pin = h("div", { class: "tsu-pin", hidden: true }, pinBtn);

  // ---- the Details panel -----------------------------------------------------
  const closeBtn = h("button", {
    type: "button", class: "tsu-win-close", "data-fk": "status-close", onclick: () => setOpen(false, true)
  },
  icon("back", "tsu-win-close-back"),
  h("span", { class: "tsu-win-close-narrow" }, "Back to map"),
  icon("close", "tsu-win-close-x"),
  h("span", { class: "tsu-win-close-wide" }, "Close", sr(" details")));
  const titleEl = h("h2", { class: "tsu-win-title", id: titleId }, "Official status");
  const body = h("div", { class: "tsu-win-body", tabindex: "0" });
  const parts = new Map();
  for (const p of DETAIL_PARTS) {
    const headId = base + "-" + p.key;
    const head = h("h3", { class: "tsu-dpart-head", id: headId, tabindex: "-1" }, p.title);
    const partBody = h("div", { class: "tsu-dpart-body" });
    const sec = h("section", { class: "tsu-dpart", "data-part": p.key, "aria-labelledby": headId }, head, partBody);
    parts.set(p.key, { sec, head, body: partBody });
    body.appendChild(sec);
  }
  const standingEl = h("p", { class: "tsu-dpart-standing" });
  body.appendChild(standingEl);
  const panel = h("section", { class: "tsu-win tsu-details", id: panelId, role: "region", "aria-labelledby": titleId, hidden: true },
    h("div", { class: "tsu-win-head" }, closeBtn, titleEl), body);

  // ---- patching the stack ----------------------------------------------------
  function patchFlags(container, flags) {
    const want = flags.join("\n");
    const have = Array.from(container.children).map((x) => x.textContent).join("\n");
    if (want === have) return false;
    while (container.firstChild) container.removeChild(container.firstChild);
    for (const f of flags) container.appendChild(h("span", { class: "tsu-band-flag" }, f));
    return true;
  }

  // One note: its glyph and its sentence. What is held back is counted by
  // the "+n more" control at the end of the last note shown.
  function noteEl(key) {
    let n = noteEls.get(key);
    if (n) return n;
    const g = glyph();
    const text = h("span", { class: "tsu-note-text" });
    const words = h("span", { class: "tsu-note-words" }, text);
    const li = h("li", { class: "tsu-note", "data-key": key }, g, words);
    n = { li, g, text, words };
    noteEls.set(key, n);
    return n;
  }

  // Moves "+n more" to the end of note `key` (or parks it, hidden, right
  // after the list), only when it is somewhere else, keeping keyboard focus
  // on it.
  function placeMore(key) {
    const n = key ? noteEls.get(key) : null;
    if (n ? (moreBtn.parentNode === n.words && n.words.lastChild === moreBtn) : (moreBtn.parentNode === live && notesEl.nextSibling === moreBtn)) return false;
    const had = doc.activeElement === moreBtn;
    if (n) n.words.appendChild(moreBtn);
    else live.insertBefore(moreBtn, notesEl.nextSibling);
    if (had) moreBtn.focus({ preventScroll: true });
    return true;
  }

  function patchNotes(notes, more, row) {
    let changed = false;
    const keys = notes.map((n) => n.key);
    const r = row || {};
    const at = r.at !== null && r.at !== undefined && notes[r.at] ? notes[r.at].key : null;
    // Park the control before a note that holds it can be removed.
    if (moreBtn.parentNode && moreBtn.parentNode !== live) {
      const holder = moreBtn.closest ? moreBtn.closest("li") : null;
      const key = holder ? holder.getAttribute("data-key") : null;
      if (key && keys.indexOf(key) < 0) changed = placeMore(null) || changed;
    }
    for (const [key, n] of noteEls) {
      if (keys.indexOf(key) < 0) { n.li.remove(); noteEls.delete(key); changed = true; }
    }
    notes.forEach((note, i) => {
      const n = noteEl(note.key);
      const m = more[i] || {};
      changed = setClass(n.li, "tsu-note tsu-tone-" + note.tone + (m.narrowShown ? "" : " tsu-note-off-narrow") + (m.wideShown ? "" : " tsu-note-off-wide")) || changed;
      changed = setClass(n.g, "tsu-glyph tsu-glyph-" + note.glyph + " tsu-tone-" + note.tone) || changed;
      changed = setText(n.text, note.text) || changed;
      if (notesEl.children[i] !== n.li) { notesEl.insertBefore(n.li, notesEl.children[i] || null); changed = true; }
    });
    changed = setHidden(moreBtn, !r.narrow && !r.wide) || changed;
    changed = setClass(moreBtn, "tsu-status-more" + (r.narrow ? "" : " tsu-more-none-narrow") + (r.wide ? "" : " tsu-more-none-wide")) || changed;
    changed = setText(moreNText, r.narrow || r.wide || "") || changed;
    changed = setText(moreWText, r.wide || r.narrow || "") || changed;
    changed = placeMore(at) || changed;
    return changed;
  }

  // The freshness line goes right under the band while the copy may be out
  // of date, and back under the notes when it is current (stack and pin).
  function placeFresh(lead) {
    let changed = false;
    const at = lead ? headEl : coastalWrap;
    if (freshEl.nextSibling !== at) { live.insertBefore(freshEl, at); changed = true; }
    const pinAt = lead ? pinHead : pinSr;
    if (pinFresh.nextSibling !== pinAt) pinBtn.insertBefore(pinFresh, pinAt);
    return changed;
  }

  function patchStack(v) {
    let changed = false;
    // A level that asks no action of anyone (information, no threat) is a
    // small floating button, the level word and a "?" that opens Details,
    // and gives its 44 px row back to the map. Watch, advisory, warning and
    // a status that could not be read keep the full band.
    const quiet = QUIET_LEVELS.has(v.band.levelKey);
    const bandCls = "tsu-band tsu-lvl-" + v.band.levelKey + " tsu-band-ink-" + v.band.ink + (quiet ? " tsu-band-quiet" : "");
    changed = setClass(band, bandCls) || changed;
    // The quiet button reads "? INFO"; the full word stays for screen readers in Details.
    changed = setText(levelEl, quiet && v.band.levelKey === "information" ? "INFO" : v.band.levelShort) || changed;
    changed = patchFlags(flagsEl, v.band.flags) || changed;
    const box = quiet && v.box && v.box.show ? v.box : null;
    changed = setClass(headEl, "tsu-status-head" + (box ? " tsu-status-box" + (box.confirmed ? " is-confirmed" : " is-unconfirmed") : "")) || changed;
    changed = setText(headMain, box ? box.title : v.headline) || changed;
    changed = setText(headSub, box ? box.sub : "") || changed;
    changed = setHidden(headSub, !box) || changed;
    changed = patchNotes(v.notes, v.more, v.moreRow) || changed;
    changed = setClass(freshEl, "tsu-status-fresh tsu-tone-" + v.fresh.tone + (v.freshLead ? " is-lead" : "")) || changed;
    changed = setClass(freshGlyph, "tsu-glyph tsu-glyph-" + v.fresh.glyph + " tsu-tone-" + v.fresh.tone) || changed;
    changed = setText(freshText, v.fresh.text) || changed;
    changed = placeFresh(v.freshLead) || changed;

    changed = patchCoastal(v.coastalRows || []) || changed;
    changed = patchFold(v) || changed;

    changed = setHidden(waveBtn, !v.wave.show) || changed;
    if (v.wave.show) changed = !!waveLine.set(v.wave.text) || changed;

    setClass(pinBand, "tsu-band tsu-lvl-" + v.band.levelKey + " tsu-band-ink-" + v.band.ink);
    setText(pinLevel, v.band.levelShort);
    patchFlags(pinFlags, v.band.flags);
    setText(pinHead, box ? box.title : v.headline);
    setClass(pinFresh, "tsu-pin-fresh tsu-tone-" + v.fresh.tone + (v.freshLead ? " is-lead" : ""));
    setClass(pinFreshGlyph, "tsu-glyph tsu-glyph-" + v.fresh.glyph + " tsu-tone-" + v.fresh.tone);
    setText(pinFreshText, v.fresh.text);
    return changed;
  }

  // The hidden live regions: written only when lib/statusnotes.js
  // statusChange says a listener needs to hear something.
  function speak(prev, v) {
    const said = statusChange(prev, v);
    if (!said) return;
    if (said.assertive) setText(sayAlert, said.assertive);
    if (said.polite) setText(sayPolite, said.polite);
  }

  // ---- patching Details: a part is redrawn only when its words change --------
  function keepFocus(container, render) {
    const active = doc.activeElement;
    const key = active && container.contains(active) ? active.getAttribute("data-fk") : null;
    render();
    if (key) {
      const again = container.querySelector("[data-fk=\"" + key.replace(/"/g, "") + "\"]");
      if (again) again.focus({ preventScroll: true });
    }
  }

  function fill(key, view, build) {
    const sig = JSON.stringify(view);
    if (partSigs.get(key) === sig) return;
    partSigs.set(key, sig);
    const p = parts.get(key);
    const top = body.scrollTop;
    keepFocus(p.body, () => {
      while (p.body.firstChild) p.body.removeChild(p.body.firstChild);
      // h() flattens nested lists and skips null; a wrapper-free fragment keeps
      // the part's own layout.
      const frag = doc.createDocumentFragment();
      const add = (list) => {
        for (const k of list) {
          if (k === null || k === undefined || k === false) continue;
          if (Array.isArray(k)) add(k);
          else frag.appendChild(k.nodeType ? k : doc.createTextNode(String(k)));
        }
      };
      add(build(view));
      p.body.appendChild(frag);
    });
    if (body.scrollTop !== top) body.scrollTop = top;
  }

  const badge = (key, text, extra) => h("span", { class: "tsu-badge tsu-lvl-" + key + (extra ? " " + extra : "") }, text);
  const noteLine = (tone, kind, ...kids) => h("div", { class: "tsu-note tsu-tone-" + tone },
    h("span", { class: "tsu-glyph tsu-glyph-" + kind + " tsu-tone-" + tone, "aria-hidden": "true" }), h("div", { class: "tsu-note-words" }, kids));

  function buildStatus(v) {
    return [
      h("p", { class: "tsu-dstatus-level" }, badge(v.levelKey, v.levelShort), " ", h("span", null, v.levelLong + " (official)")),
      h("p", { class: "tsu-dstatus-headline" }, v.headline, v.flags.map((f) => [" ", h("span", { class: "tsu-flag" }, f)])),
      h("p", { class: "tsu-meta" }, v.message),
      h("dl", { class: "tsu-facts" }, v.facts.map(([t, d]) => h("div", null, h("dt", null, t), h("dd", null, d)))),
      v.items.length ? h("ul", { class: "tsu-list" }, v.items.map((t) => h("li", null, t))) : null,
      extLink("https://www.tsunami.gov", "Verify at tsunami.gov", { class: "tsu-btn tsu-btn-wide", "data-fk": "status-verify-wide", onclick: verifyClick }),
      v.sourceUrl ? h("p", { class: "tsu-meta" }, extLink(v.sourceUrl, "Bulletin as fetched", { class: "tsu-dlink", "data-fk": "status-bulletin" })) : null
    ];
  }

  // A model row: the region, its official level, the model band (dashed,
  // never a level face), then the model's wave height as a range with its
  // method, and the label. The official level stands.
  function buildNotes(notes) {
    if (!notes.length) return [h("p", { class: "tsu-para" }, "No notes.")];
    return [h("ul", { class: "tsu-dnotes" }, notes.map((n) => h("li", null, noteLine(n.tone, n.glyph,
      h("p", { class: "tsu-dnote-text" }, n.text),
      n.rows ? h("ul", { class: "tsu-dnote-rows" }, n.rows.map((r) => h("li", null,
        h("p", { class: "tsu-dnote-levels" },
          h("span", { class: "tsu-dnote-region" }, r.regionLabel), " official ", badge(r.officialKey, r.officialShort),
          // The badge already says "Model: middle", so no second "model" before it.
          ", ", r.modelKey ? badge(r.modelKey, "Model: " + String(r.modelText), "tsu-badge-model") : "model " + String(r.modelText),
          " (unofficial)"),
        h("p", { class: "tsu-meta" }, r.rangeText + " The official level stands.")))) : null,
      (n.rows ? n.long.slice(n.rows.length) : n.long).map((t) => h("p", { class: "tsu-meta" }, t)),
      n.label ? h("p", { class: "tsu-unofficial" }, n.label) : null))))];
  }

  function buildCoastal(v) {
    const out = [h("p", { class: "tsu-meta" }, v.intro)];
    if (v.items.length) {
      out.push(h("ul", { class: "tsu-coastal-list" }, v.items.map((a, i) => h("li", { class: "tsu-coastal-item" },
        h("span", { class: "tsu-swatch-coastal", "data-cz": a.product || null, "aria-hidden": "true" }),
        h("div", { class: "tsu-coastal-words" },
          h("p", { class: "tsu-coastal-title" }, a.title),
          h("p", { class: "tsu-meta" }, a.issuer),
          h("p", { class: "tsu-meta" }, a.area),
          a.headline ? h("p", { class: "tsu-para" }, a.headline) : null,
          a.instruction ? h("p", { class: "tsu-para" }, a.instruction) : null,
          a.url ? h("p", { class: "tsu-meta" }, extLink(a.url, a.linkText, { class: "tsu-dlink", "data-fk": "coastal-link-" + i })) : null)))));
    }
    if (v.countText) {
      out.push(h("p", { class: "tsu-para" }, v.countText + " They are marked on the map and in the arrival list."));
      if (typeof c.onShowCoastalOnMap === "function") {
        // Details closes with focus back on the control that opened it (the
        // coastal line or Details), so focus is never lost; the conductor's
        // onShowCoastalOnMap may then move it on (for example to the list).
        out.push(h("button", {
          type: "button", class: "tsu-btn", "data-fk": "coastal-on-map",
          onclick: () => { setOpen(false, true); c.onShowCoastalOnMap(); }
        }, "Show these places on the map"));
      }
    }
    if (v.absence) out.push(h("p", { class: "tsu-para" }, v.absence));
    for (const t of v.problems) out.push(noteLine("amber", "struck", h("p", null, t)));
    // The two sources as links of their own, each a 44 px target.
    out.push(h("p", { class: "tsu-meta" }, (v.checked ? v.checked + " " : "") + "For the latest, check the issuers:"),
      h("p", { class: "tsu-dlinks" },
        extLink("https://www.weather.gov", "weather.gov", { class: "tsu-dlink", "data-fk": "coastal-nws" }),
        extLink("https://weather.gc.ca/warnings/index_e.html?prov=bc", "weather.gc.ca", { class: "tsu-dlink", "data-fk": "coastal-eccc" })));
    return out;
  }

  function buildCopy(v) {
    return [
      noteLine(v.fresh.tone, v.fresh.glyph, h("p", { class: "tsu-dnote-text" }, v.fresh.text)),
      v.lines.map((t) => h("p", { class: "tsu-meta" }, t))
    ];
  }

  function buildModel(v) {
    return [
      h("p", { class: "tsu-para" }, v.text),
      v.sourceUrl ? h("p", { class: "tsu-meta" }, extLink(v.sourceUrl, "USGS earthquake record", { class: "tsu-dlink", "data-fk": "quake-link" })) : null,
      v.error ? noteLine("amber", "struck", h("p", null, v.error)) : null,
      v.about.map((t) => h("p", { class: "tsu-meta" }, t)),
      v.methods.length ? h("ul", { class: "tsu-list tsu-dmethods" }, v.methods.map((t) => h("li", null, t))) : null,
      h("p", { class: "tsu-meta" }, v.official),
      h("p", { class: "tsu-unofficial" }, v.label)
    ];
  }

  function patchDetails() {
    const d = detailsView(lastModel);
    fill("status", d.status, buildStatus);
    fill("notes", d.notes, buildNotes);
    fill("coastal", d.coastal, buildCoastal);
    fill("copy", d.copy, buildCopy);
    fill("model", d.model, buildModel);
    setText(standingEl, d.standing);
    detailsDirty = false;
  }

  // ---- public ------------------------------------------------------------------
  function update(model) {
    lastModel = model || {};
    const v = stackView(lastModel);
    const changed = patchStack(v);
    speak(lastView, v);
    lastView = v;
    if (open) patchDetails();
    else detailsDirty = true;
    if (changed && typeof c.onMeasure === "function") c.onMeasure();
  }

  // The clock moves only the copy's age ("May be out of date" after three
  // missed rebuilds). The device clock is used for that and nothing else.
  function tick(nowMs, deviceNowMs) {
    const next = Object.assign({}, lastModel, { nowMs: nowMs === undefined ? lastModel.nowMs : nowMs });
    next.deviceNowMs = deviceNowMs === undefined ? next.nowMs : deviceNowMs;
    update(next);
  }

  function isOpen() {
    return open;
  }

  function shown(node) {
    return !!(node && node.isConnected && !node.hidden && node.getClientRects().length);
  }

  // `opener` is the control that asked; closing with focusBack returns focus
  // to it, or to the Details button. The conductor hears every change
  // (ctx.onOpenChange) before focus moves, so the panels it closes and the
  // map it takes out of the tab order are settled first.
  function setOpen(want, focusBack, from) {
    const next = !!want;
    if (next && from) opener = from;
    if (next === open) return;
    open = next;
    if (open && detailsDirty) patchDetails();
    panel.hidden = !open;
    setAttr(doorBtn, "aria-expanded", open ? "true" : "false");
    for (const r of coastalRows.values()) setAttr(r.btn, "aria-expanded", open ? "true" : "false");
    setAttr(foldBtn, "aria-expanded", open ? "true" : "false");
    setAttr(moreBtn, "aria-expanded", open ? "true" : "false");
    if (open && !from) opener = doorBtn;
    if (typeof c.onOpenChange === "function") c.onOpenChange(open);
    // The conductor may have reversed it (another panel won); then nothing more to do.
    if (open !== next) return;
    if (open) {
      body.scrollTop = 0;
      closeBtn.focus({ preventScroll: true });
      bringIntoView(panel);
    } else {
      const back = shown(opener) ? opener : doorBtn;
      if (focusBack && shown(back)) back.focus({ preventScroll: true });
    }
  }

  // The panel opens where the reader can see it: when its top is off screen
  // (a phone scrolled down, very large text), the page moves to it.
  function bringIntoView(node) {
    if (!win || !node.getBoundingClientRect) return;
    const r = node.getBoundingClientRect();
    if (r.top < 0 || r.top > win.innerHeight - 88) node.scrollIntoView({ block: "start", behavior: "auto" });
  }

  // Open Details at one of its parts: "status" | "notes" | "coastal" | "copy" | "model".
  function openAt(key, from) {
    const p = parts.get(key) || parts.get("status");
    setOpen(true, false, from || doorBtn);
    const off = p.head.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTop = Math.max(0, body.scrollTop + off - 4);
    p.head.focus({ preventScroll: true });
  }

  // The pin stands in for the stack once the map stage has scrolled up and
  // away (lib/statusnotes.js pinWanted). trackPin(stage) watches the stage
  // and the stack and decides from their live rectangles, so a jump past the
  // stage (which changes none of its own intersections) is seen through the
  // stack. setPinned(on) is the manual form; neither ever shows the pin while
  // any of the stack is on screen, where it would cover the stack's own
  // tsunami.gov link and Details button.
  let pinObserver = null;
  let pinStage = null;

  function view() {
    return { top: 0, bottom: win ? win.innerHeight : 0 };
  }

  function checkPin() {
    if (!pinStage || !pinStage.isConnected || !el.isConnected) { setHidden(pin, true); return; }
    setHidden(pin, !pinWanted(pinStage.getBoundingClientRect(), el.getBoundingClientRect(), view()));
  }

  function trackPin(stage) {
    if (pinObserver) pinObserver.disconnect();
    pinObserver = null;
    pinStage = stage || null;
    if (!pinStage || !win || typeof win.IntersectionObserver !== "function") { setHidden(pin, true); return; }
    pinObserver = new win.IntersectionObserver(checkPin, { threshold: [0, PIN_RATIO] });
    pinObserver.observe(pinStage);
    pinObserver.observe(el);
  }

  function setPinned(on) {
    setHidden(pin, !(on && !stackOnScreen()));
  }

  function stackOnScreen() {
    if (!el.isConnected || !win) return false;
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.bottom > 0 && r.top < win.innerHeight;
  }

  function destroy() {
    if (pinObserver) pinObserver.disconnect();
    pinObserver = null;
    pinStage = null;
    el.remove();
    panel.remove();
    pin.remove();
  }

  return { el, panel, pin, update, tick, setOpen, isOpen, openAt, setPinned, trackPin, destroy };
}
