import { FEED, WINDOW, bulletins, fold, jsonAt, magLabel, marker, readFeed, utc } from './catalog.mjs';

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
let catalog = [], generated = 0, feedFailed = false, ref, map, selection, opener;
let visible = 20, detailRequest, catalogRequest, interval, lastAttempt = 0;
let refFailed = false;
let searchContents;
const local = n => n.toLocaleString('en-US');
const placeTitle = e => 'M ' + magLabel(e.mag) + ' · ' + e.place;
const recent = () => catalog.filter(e => Date.now() - e.time < WINDOW);

function showRows(rows) {
  const focusedId = document.activeElement?.dataset.event;
  const buttons = rows.slice(0, visible).map(e => {
    const b = el('button', undefined, 'event-row');
    b.dataset.event = e.id;
    if (selection?.kind === 'event' && selection.id === e.id) b.setAttribute('aria-current', 'true');
    const description = el('span');
    description.append(el('strong', e.place), el('span', utc(e.time).slice(5, 16) + ' UTC', 'meta'));
    b.append(el('span', 'M ' + magLabel(e.mag), 'mag'), description);
    return b;
  });
  $('rows').replaceChildren(...buttons);
  if (focusedId) buttons.find(b => b.dataset.event === focusedId)?.focus({ preventScroll: true });
  $('more').hidden = rows.length <= visible;
}

function search() {
  const q = fold($('search').value), box = $('matches');
  const results = [];
  if (q) {
    const rank = (a, b) => b.rank - a.rank;
    const places = (ref?.places ?? []).filter(([name, region]) => fold(name + ' ' + region).includes(q))
      .map(p => ({ key: JSON.stringify(p), label: p[0], meta: p[1], rank: Number(fold(p[0]) === q), activate: () => selectPlace(p) }));
    const events = recent().filter(e => fold(e.place + ' ' + e.id).includes(q))
      .map(e => ({ key: 'event:' + e.id, label: placeTitle(e), meta: utc(e.time), rank: fold(e.id) === q ? 3 : 0, activate: () => selectEvent(e.id) }));
    const stations = (ref?.stations ?? []).filter(([id, name]) => fold(id + ' ' + name).includes(q))
      .map(([id, name]) => ({ key: 'station:' + id, label: name || id, meta: 'Seismic station · ' + id,
        rank: fold(id) === q ? 3 : fold(id.split('.')[1]) === q ? 2 : 0, activate: () => selectStation(id) }));
    for (const group of [places, events, stations]) results.push(...group.sort(rank).slice(0, 5));
    results.sort(rank);
  }
  const message = !ref && !refFailed ? 'Loading places and stations…' :
    refFailed || !generated ? 'No matches in the available data.' : 'No matching places, earthquakes or stations.';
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
  if (openerKey) opener = buttons.find(b => b.dataset.result === openerKey) ?? $('search');
}

function refreshView() {
  const now = Date.now();
  const rows = recent();
  const health = $('health');
  const current = generated && !feedFailed && now - generated <= 15 * 60_000;
  health.dataset.state = current ? 'current' : 'waiting';
  health.textContent = current ? 'USGS feed current' : generated ? 'USGS feed delayed' : feedFailed ? 'USGS unavailable' : 'Connecting';
  if (generated) {
    $('total').textContent = local(rows.length);
    const mags = rows.map(e => e.mag).filter(Number.isFinite);
    $('largest').textContent = mags.length ? 'M ' + magLabel(Math.max(...mags)) : '—';
  }
  $('feed-note').textContent = generated ? (current ? 'Feed issued ' : 'Last available feed ') + utc(generated) +
    (rows.length ? '' : ' · No events in this window.') :
    feedFailed ? 'Catalog unavailable. Retry with Refresh.' : 'Connecting to the USGS catalog…';
  map?.events(rows, now);
  showRows(rows);
  search();
  if (selection?.kind === 'event') {
    const e = rows.find(e => e.id === selection.id);
    if (!e) closeDetail($('detail').contains(document.activeElement));
    else if (e.updated !== selection.updated) selectEvent(e.id, false);
  }
}

async function refresh() {
  if (catalogRequest) return;
  const controller = new AbortController();
  catalogRequest = controller;
  lastAttempt = Date.now();
  $('refresh').disabled = true;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
    const next = readFeed(await jsonAt(FEED, signal), Date.now());
    if (controller.signal.aborted) return;
    if (next.generated < generated) throw Error('Older catalog revision');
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
  if (restore) (opener?.isConnected ? opener : $('search')).focus({ preventScroll: true });
}
function openDetail(kind, id, title, recenter) {
  detailRequest?.abort();
  if (recenter && !$('detail').contains(document.activeElement)) opener = document.activeElement;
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
  const event = recent().find(e => e.id === id);
  if (!event) return;
  openDetail('event', id, placeTitle(event), recenter);
  selection.updated = event.updated;
  focusSelection(event.coords, marker(event.mag, event.time, Date.now()).radius + 5, recenter);
  showRows(recent());
  facts([['Origin', utc(event.time)], ['Epicenter', location(event.coords)],
    ['Depth', event.depth === null ? 'Not reported' : event.depth.toFixed(1) + ' km'],
    ['Magnitude type', event.magType || 'Not reported'], ['Catalog status', event.status || 'Not reported']]);
  if (event.url) $('detail-body').append(link('USGS event record ↗', event.url));
  const messages = el('div');
  messages.append(el('p', 'Checking USGS products…'));
  $('detail-body').append(el('h3', 'Official event messages'), messages);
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
function selectStation(id) {
  const s = ref?.stations.find(row => row[0] === id);
  if (!s) return;
  openDetail('station', id, s[1] || id, true);
  const coords = s.slice(2);
  facts([['Station', id], ['Location', location(coords)], ['Inventory date', ref.date]]);
  $('detail-body').append(el('p', 'EarthScope snapshot for networks IU, II, US and CN. Operating status is unverified.'));
  const [net, code] = id.split('.');
  $('detail-body').append(link('EarthScope station record ↗', 'https://ds.iris.edu/mda/' + encodeURIComponent(net) + '/' + encodeURIComponent(code) + '/'));
  focusSelection(coords);
}
function selectPlace(p) {
  openDetail('place', p[0], p[0], true);
  facts([['Region', p[1]], ['Location', location(p.slice(2))]]);
  focusSelection(p.slice(2));
}
$('rows').addEventListener('click', e => { const b = e.target.closest('[data-event]'); if (b) selectEvent(b.dataset.event); });
$('more').onclick = () => { const first = visible; visible += 25; showRows(recent()); $('rows').children[first]?.focus(); };
$('refresh').onclick = refresh;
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
  try {
    const data = await jsonAt('assets/reference.json', AbortSignal.timeout(15_000));
    if (!Array.isArray(data.places) || !Array.isArray(data.stations)) throw Error('Invalid reference index');
    ref = data; map?.stations(ref.stations);
  } catch {
    refFailed = true;
    $('reference-note').hidden = false;
  }
  search();
}
function start() {
  clearInterval(interval);
  refresh();
  interval = setInterval(() => {
    if (document.hidden) return;
    refreshView();
    if (Date.now() - lastAttempt >= 5 * 60_000) refresh();
  }, 30_000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { refreshView(); if (Date.now() - lastAttempt >= 5 * 60_000) refresh(); }
});
window.addEventListener('pagehide', () => { clearInterval(interval); catalogRequest?.abort(); detailRequest?.abort(); });
window.addEventListener('pageshow', e => { if (e.persisted) { start(); if (selection?.kind === 'event') selectEvent(selection.id, false); } });
loadReference();
start();
try {
  const { globe } = await import('./globe.mjs');
  map = globe({ selectEvent, selectStation, mapNotice });
  map.events(recent(), Date.now());
  if (ref) map.stations(ref.stations);
  map.toggle($('sites').checked);
  if (selection) map.focus(selection.coords, selection.radius);
} catch {
  mapNotice('Globe unavailable. Use the earthquake list and search.');
}
