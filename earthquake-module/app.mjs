import { FEED, HISTORY, WINDOW, bulletins, fold, jsonAt, magLabel, magnitudeColor, magnitudePalette, marker, readFeed, sameEvent, utc, validReferenceRow, withinWindow } from './catalog.mjs';
import { clampMinutes } from '../tsunami-module/web/lib/wavefront.js';
import { DEVICE_CLOCK_SLACK_MS, fmtUtc, makeClock } from '../tsunami-module/web/lib/time.js';

const $ = id => document.getElementById(id);
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function link(text, href) {
  const a = el('a', text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function mapNotice(text = '') {
  const note = $('map-note');
  if (note.textContent === text) return;
  note.textContent = text;
  note.hidden = !text;
}
let catalog = [], generated = 0, catalogStart = 0, feedFailed = false, ref, map, selection, opener, openerEvent;
let issueClock;
const monotonicNow = () => performance.now();
// The feed's issue time is a lower bound on the current UTC time.
const liveNow = (wall = Date.now()) => Math.max(wall, issueClock?.now() ?? wall);
let visible = 20, detailRequest, catalogRequest, interval, lastAttempt = 0;
let refFailed = false, refLoading = false;
let searchContents;
let searchOpenerEvent;
const local = n => n.toLocaleString('en-US');
const placeTitle = e => 'M ' + magLabel(e.mag) + ' · ' + e.place;
for (const [name, color] of Object.entries(magnitudePalette)) {
  document.documentElement.style.setProperty('--quake-' + name, color);
}

const MINUTE = 60_000, historyMinutes = HISTORY / MINUTE;
let replay = null, playTimer = null, frameTime = Date.now(), frameRows = [];
const slider = $('replay-range');
slider.max = String(historyMinutes);

function syncTimeControls() {
  const playing = playTimer !== null;
  const mode = !replay ? 'Live' : playing ? 'Playing' : 'Replay paused';
  if ($('replay-mode').textContent !== mode) $('replay-mode').textContent = mode;
  $('replay-play').textContent = playing ? 'Pause' : 'Play';
  $('replay-play').disabled = slider.disabled = $('replay-live').disabled = !generated;
  $('replay-live').setAttribute('aria-pressed', String(!replay));
  slider.value = String(replay?.minute ?? historyMinutes);
  const label = fmtUtc(frameTime);
  slider.setAttribute('aria-valuetext', label);
  $('replay-time').textContent = label;
  $('replay-time').dateTime = new Date(frameTime).toISOString();
}

function stopTimer() {
  clearInterval(playTimer);
  playTimer = null;
}
function goLive() {
  stopTimer();
  replay = null;
  refreshView();
}
function seek(minute) {
  minute = clampMinutes(minute, historyMinutes, 1);
  if (minute === historyMinutes) { goLive(); return; }
  if (!replay) {
    const start = liveNow() - HISTORY;
    // Keep a paused frame reproducible while the live feed refreshes in the background.
    replay = { start, generated, catalogStart, events: catalog.filter(e => e.time >= start), minute };
  }
  replay.minute = minute;
  refreshView();
}
$('replay-play').onclick = () => {
  if (playTimer !== null) {
    stopTimer();
    syncTimeControls();
    return;
  }
  playTimer = setInterval(() => seek(replay.minute + 360), 350);
  if (replay) syncTimeControls();
  else seek(0);
};
slider.oninput = () => {
  stopTimer();
  seek(Number(slider.value));
};
$('replay-live').onclick = goLive;

function showRows(rows) {
  const focusedId = document.activeElement?.dataset.event;
  const buttons = rows.slice(0, visible).map(e => {
    const b = el('button', undefined, 'event-row');
    b.dataset.event = e.id;
    b.style.setProperty('--event-color', magnitudeColor(e.mag));
    if (selection?.kind === 'event' && selection.id === e.id) b.setAttribute('aria-current', 'true');
    const description = el('span');
    description.append(el('strong', e.place), el('span', utc(e.time).slice(5, 16) + ' UTC', 'meta'));
    b.append(el('span', 'M ' + magLabel(e.mag), 'mag'), description);
    return b;
  });
  $('rows').replaceChildren(...buttons);
  if (openerEvent) {
    const event = rows.find(e => e.id === openerEvent.id) ?? rows.find(e => sameEvent(e, openerEvent));
    if (event) openerEvent = event;
    opener = buttons.find(b => b.dataset.event === event?.id);
  }
  if (focusedId) buttons.find(b => b.dataset.event === focusedId)?.focus({ preventScroll: true });
  $('more').hidden = rows.length <= visible;
}

function search() {
  const query = $('search').value, q = fold(query), eventIdQuery = query.trim().toLowerCase(), box = $('matches');
  const results = [];
  if (q) {
    const rank = (a, b) => b.rank - a.rank;
    const places = (ref?.places ?? []).filter(([name, region]) => fold(name + ' ' + region).includes(q))
      .map(p => ({ key: JSON.stringify(p), label: p[0], meta: p[1], rank: Number(fold(p[0]) === q), activate: () => selectPlace(p) }));
    const events = frameRows.filter(e => fold(e.place).includes(q) || e.ids.some(id => id.toLowerCase().includes(eventIdQuery)))
      .map(e => ({ key: 'event:' + e.id, label: placeTitle(e), meta: utc(e.time),
        rank: e.ids.some(id => id.toLowerCase() === eventIdQuery) ? 3 : 0, activate: () => selectEvent(e.id) }));
    const stations = (ref?.stations ?? []).filter(([id, name]) => fold(id + ' ' + name).includes(q))
      .map(([id, name]) => ({ key: 'station:' + id, label: name || id, meta: 'Seismic station · ' + id,
        rank: fold(id) === q ? 3 : fold(id.split('.')[1]) === q ? 2 : 0, activate: () => selectStation(id) }));
    for (const group of [places, events, stations]) results.push(...group.sort(rank).slice(0, 5));
    results.sort(rank);
  }
  const message = !ref && !refFailed ? 'Loading places and stations…' :
    refFailed || !generated ? 'No matches in the available data.' : 'No matching places, earthquakes or stations.';
  if (searchOpenerEvent) {
    const event = frameRows.find(e => e.id === searchOpenerEvent.id) ?? frameRows.find(e => sameEvent(e, searchOpenerEvent));
    if (event) searchOpenerEvent = event;
  }
  const contents = JSON.stringify([q, results.length ? results : message]);
  if (contents === searchContents) return;
  searchContents = contents;
  const focused = box.contains(document.activeElement) ? document.activeElement : null;
  const openerKey = box.contains(opener) ? opener.dataset.result : null;
  const buttons = results.map(({ key, label, meta, activate }) => {
    const button = el('button', label);
    button.dataset.result = key;
    button.append(el('small', meta));
    button.addEventListener('click', activate);
    return button;
  });
  box.hidden = !q;
  box.replaceChildren(...(buttons.length ? buttons : q ? [el('p', message)] : []));
  if (focused) (buttons.find(b => b.dataset.result === focused.dataset.result) ?? $('search')).focus({ preventScroll: true });
  if (openerKey) {
    const key = searchOpenerEvent ? 'event:' + searchOpenerEvent.id : openerKey;
    opener = buttons.find(b => b.dataset.result === key) ?? $('search');
    if (opener === $('search')) searchOpenerEvent = null;
  }
}

function refreshView() {
  const wall = Date.now(), now = liveNow(wall);
  const clockBehind = now - wall > DEVICE_CLOCK_SLACK_MS;
  frameTime = replay ? replay.start + replay.minute * MINUTE : now;
  frameRows = (replay?.events ?? catalog).filter(e => withinWindow(e.time, frameTime));
  const rows = frameRows;
  syncTimeControls();
  const health = $('health');
  const recent = generated && !feedFailed && now - generated <= 15 * MINUTE;
  const current = recent && !clockBehind;
  health.dataset.state = current ? 'current' : 'waiting';
  const status = current ? 'USGS feed current' : recent ? 'USGS feed age uncertain' :
    generated ? 'USGS feed delayed' : feedFailed ? 'USGS unavailable' : 'Connecting';
  if (health.textContent !== status) health.textContent = status;
  const issued = replay?.generated ?? generated;
  const earlyReplay = replay && frameTime - replay.start < WINDOW;
  const windowStart = earlyReplay ? replay.start : frameTime - WINDOW;
  const complete = windowStart >= (replay?.catalogStart ?? catalogStart) &&
    (replay ? frameTime <= issued : current);
  const totalLabel = earlyReplay ? 'Events since replay start' : 'Events at this time';
  $('total').textContent = complete || rows.length ? local(rows.length) : '—';
  $('total-label').textContent = complete || !issued && !feedFailed ? totalLabel :
    rows.length ? 'Events shown · incomplete' : 'Event count unknown';
  const coverageEnd = $('coverage-end');
  coverageEnd.hidden = !issued || complete;
  if (!coverageEnd.hidden) {
    coverageEnd.dateTime = new Date(issued).toISOString();
    coverageEnd.textContent = 'Last covered ' + utc(issued);
  }
  const mags = rows.map(e => e.mag).filter(Number.isFinite);
  $('largest').textContent = mags.length ? 'M ' + magLabel(Math.max(...mags)) : '—';
  const notes = [];
  if (issued) {
    if (complete) notes.push((replay ? 'Replay catalog issued ' : 'Feed issued ') + utc(issued));
    else notes.push('Catalog coverage is incomplete for this time.');
    if (clockBehind) notes.push('Device clock is behind. Live time uses the USGS issue time plus elapsed time.');
    if (complete && !rows.length) notes.push(earlyReplay ? 'No events since replay start.' : 'No events in this window.');
  } else notes.push(feedFailed ? 'Catalog unavailable. Retry with Refresh.' : 'Connecting to the USGS catalog…');
  $('feed-note').textContent = notes.join(' · ');
  map?.events(rows, frameTime);
  showRows(rows);
  search();
  if (selection?.kind === 'event') {
    const e = rows.find(e => e.id === selection.id) ?? rows.find(e => sameEvent(e, selection));
    if (!e) closeDetail($('detail').contains(document.activeElement));
    else if (e.id !== selection.id || e.updated !== selection.updated) selectEvent(e.id, false);
    else selection.ids = e.ids;
  }
}

async function refresh() {
  if (catalogRequest) return;
  const controller = new AbortController();
  catalogRequest = controller;
  lastAttempt = monotonicNow();
  $('refresh').disabled = true;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
    const json = await jsonAt(FEED, signal);
    const receivedAt = liveNow();
    const next = readFeed(json, receivedAt);
    if (controller.signal.aborted) return;
    if (next.generated < generated) throw Error('Older catalog revision');
    if (next.generated > (issueClock?.now() ?? 0)) {
      issueClock = makeClock({ isStatic: false, serverTime: next.generated, receivedAtMonotonicMs: monotonicNow(), monotonicNow });
    }
    catalogStart = Math.max(receivedAt, next.generated) - HISTORY;
    catalog = next.events; generated = next.generated; feedFailed = false;
  } catch {
    if (!controller.signal.aborted) feedFailed = true;
  } finally {
    if (catalogRequest === controller) {
      catalogRequest = null; $('refresh').disabled = false; refreshView();
    }
  }
}

function closeDetail(restore = true) {
  detailRequest?.abort();
  selection = null;
  $('detail').hidden = true;
  map?.focus(null);
  $('rows').querySelector('[aria-current]')?.removeAttribute('aria-current');
  if (restore) {
    const openerIndex = openerEvent && !opener ? frameRows.findIndex(e => e.id === openerEvent.id) : -1;
    const revealOpener = openerIndex >= visible;
    if (revealOpener) {
      visible = openerIndex + 1;
      showRows(frameRows);
    }
    (opener?.isConnected ? opener : $('search')).focus({ preventScroll: !revealOpener });
  }
  opener = openerEvent = searchOpenerEvent = null;
}
function openDetail(kind, id, title, recenter) {
  detailRequest?.abort();
  if (recenter && !$('detail').contains(document.activeElement)) {
    opener = document.activeElement;
    openerEvent = frameRows.find(e => e.id === opener?.dataset.event);
    const searchKey = opener?.dataset.result;
    searchOpenerEvent = searchKey?.startsWith('event:') ? frameRows.find(e => e.id === searchKey.slice(6)) : null;
  }
  selection = { kind, id };
  $('detail-title').textContent = title;
  $('detail-body').replaceChildren();
  $('detail').hidden = false;
  if (recenter) {
    $('detail-title').focus({ preventScroll: true });
    if (matchMedia('(max-width:760px)').matches) $('globe').scrollIntoView({ block: 'start' });
  }
}
function focusSelection(coords, radius, recenter = true) {
  selection.coords = coords;
  selection.radius = radius;
  map?.focus(coords, radius, recenter);
}
function facts(pairs) {
  const dl = el('dl');
  for (const [name, value] of pairs) dl.append(el('dt', name), el('dd', value));
  $('detail-body').append(dl);
}
const location = ([lon, lat]) => Math.abs(lat).toFixed(2) + '°' + (lat < 0 ? 'S' : 'N') +
  ' · ' + Math.abs(lon).toFixed(2) + '°' + (lon < 0 ? 'W' : 'E');

async function selectEvent(id, recenter = true) {
  const event = frameRows.find(e => e.id === id);
  if (!event) return;
  if (playTimer !== null && recenter) { stopTimer(); syncTimeControls(); }
  openDetail('event', id, placeTitle(event), recenter);
  selection.ids = event.ids;
  selection.updated = event.updated;
  focusSelection(event.coords, marker(event.mag, event.time, frameTime).radius + 5, recenter);
  showRows(frameRows);
  facts([['Origin', utc(event.time)], ['Epicenter', location(event.coords)],
    ['Depth', event.depth === null ? 'Not reported' : event.depth.toFixed(1) + ' km'],
    ['Magnitude type', event.magType || 'Not reported'], ['Catalog status', event.status || 'Not reported']]);
  if (event.url) $('detail-body').append(link('USGS event record ↗', event.url));
  const messages = el('div');
  messages.append(el('p', 'Checking USGS products…'));
  $('detail-body').append(el('h3', 'Latest official event messages'), messages);
  const controller = new AbortController();
  detailRequest = controller;
  try {
    const reports = await bulletins(event, AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]));
    if (controller.signal.aborted) return;
    messages.replaceChildren();
    if (!reports.length) messages.append(el('p', 'USGS lists no ShakeAlert report or PAGER assessment for this event.'));
    for (const report of reports) {
      const a = el('article');
      a.append(el('strong', report.title), el('small', utc(report.time)));
      for (const line of report.lines) a.append(el('p', line));
      if (report.url) a.append(link('Open official report ↗', report.url));
      messages.append(a);
    }
  } catch {
    if (!controller.signal.aborted) messages.replaceChildren(el('p', 'USGS product lookup unavailable. Check the event record for updates.'));
  }
}
function selectStation(id, recenter = true) {
  const s = ref?.stations.find(row => row[0] === id);
  if (!s) return false;
  const linkFocused = !recenter && $('detail-body').contains(document.activeElement);
  openDetail('station', id, s[1] || id, recenter);
  const coords = s.slice(2);
  facts([['Station', id], ['Location', location(coords)], ['Inventory date', ref.date]]);
  $('detail-body').append(el('p', 'EarthScope snapshot for networks IU, II, US and CN. Operating status is unverified.'));
  const [net, code] = id.split('.');
  const record = link('EarthScope station record ↗', 'https://ds.iris.edu/mda/' + encodeURIComponent(net) + '/' + encodeURIComponent(code) + '/');
  $('detail-body').append(record);
  if (linkFocused) record.focus({ preventScroll: true });
  focusSelection(coords, undefined, recenter);
  return true;
}
function selectPlace(p) {
  openDetail('place', JSON.stringify(p), p[0], true);
  facts([['Region', p[1]], ['Location', location(p.slice(2))]]);
  focusSelection(p.slice(2));
}
$('rows').addEventListener('click', e => { const b = e.target.closest('[data-event]'); if (b) selectEvent(b.dataset.event); });
$('more').onclick = () => { const first = visible; visible += 25; showRows(frameRows); $('rows').children[first]?.focus(); };
$('refresh').onclick = () => {
  refresh();
  if (!ref || refFailed) loadReference();
};
$('search').oninput = search;
$('search-form').onsubmit = e => { e.preventDefault(); $('matches').querySelector('button')?.click(); };
$('close').onclick = () => closeDetail();
$('home').onclick = () => { closeDetail(false); map?.home(); };
$('sites').onchange = e => {
  map?.toggle(e.target.checked);
  if (!e.target.checked && selection?.kind === 'station') closeDetail(false);
};
document.addEventListener('keydown', e => { if (e.key === 'Escape' && selection) closeDetail(); });

async function loadReference() {
  if (refLoading) return;
  refLoading = true;
  const previous = ref;
  let warning = '';
  try {
    const data = await jsonAt('assets/reference.json', AbortSignal.timeout(15_000));
    const placeRows = Array.isArray(data?.places) ? data.places : [];
    const stationRows = Array.isArray(data?.stations) ? data.stations : [];
    const places = placeRows.filter(row => validReferenceRow(row, 'place'));
    const stationIds = new Set();
    const stations = stationRows.filter(row => {
      if (!validReferenceRow(row, 'station') || stationIds.has(row[0])) return false;
      stationIds.add(row[0]);
      return true;
    });
    if (!places.length && !stations.length) throw Error('Empty reference index');
    const date = typeof data.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.date) ? data.date : 'Not reported';
    ref = { date, places, stations };
    if (!places.length) warning = 'Place reference data are unavailable.';
    else if (!stations.length) warning = 'Station reference data are unavailable.';
    else if (places.length !== placeRows.length || stations.length !== stationRows.length) {
      warning = 'Some place or station reference entries are unavailable.';
    }
  } catch {
    warning = ref ? 'Could not reload place and station reference data. Showing the last available entries.' :
      'Place and station reference data are unavailable.';
  } finally {
    refLoading = false;
  }
  refFailed = Boolean(warning);
  const note = $('reference-note');
  note.textContent = warning ? warning + ' Retry with Refresh.' : '';
  note.hidden = !warning;
  search();
  if (ref === previous) return;
  map?.stations(ref.stations);
  if ((selection?.kind === 'station' && !selectStation(selection.id, false)) ||
      (selection?.kind === 'place' && !ref.places.some(row => JSON.stringify(row) === selection.id))) {
    closeDetail($('detail').contains(document.activeElement));
  }
}
function start() {
  clearInterval(interval);
  refresh();
  interval = setInterval(() => {
    if (document.hidden) return;
    refreshView();
    if (monotonicNow() - lastAttempt >= 5 * MINUTE) refresh();
  }, 30_000);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stopTimer(); syncTimeControls(); return; }
  refreshView();
  if (monotonicNow() - lastAttempt >= 5 * MINUTE) refresh();
});
window.addEventListener('pagehide', () => { stopTimer(); clearInterval(interval); catalogRequest?.abort(); detailRequest?.abort(); });
window.addEventListener('pageshow', e => { if (e.persisted) { start(); if (selection?.kind === 'event') selectEvent(selection.id, false); } });
loadReference();
start();
try {
  const { globe } = await import('./globe.mjs');
  map = globe({ selectEvent, selectStation, mapNotice });
  map.events(frameRows, frameTime);
  if (ref) map.stations(ref.stations);
  map.toggle($('sites').checked);
  if (selection) map.focus(selection.coords, selection.radius);
} catch {
  mapNotice('Globe unavailable. Use the earthquake list and search.');
}
