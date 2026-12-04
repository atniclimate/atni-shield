import { inRegion } from './region.mjs';

export const FEED = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_month.geojson';
export const DAY = 86_400_000;
export const WINDOW = 10 * DAY;
export const HISTORY = 30 * DAY;
const finite = Number.isFinite;
const clean = v => typeof v === 'string' ? v.trim() : '';

function eventIds(id, aliases) {
  return [...new Set([id, ...clean(aliases).split(',').map(clean)].filter(Boolean))];
}

export function sameEvent(a, b) {
  return (a.ids ?? [a.id]).some(id => (b.ids ?? [b.id]).includes(id));
}

export function usgsUrl(value) {
  try {
    const u = new URL(value);
    return u.origin === 'https://earthquake.usgs.gov' && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}

export function withinWindow(time, now) {
  return finite(time) && time <= now && now - time < WINDOW;
}

export const magnitudePalette = {
  yellow: '#ffdf38', orange: '#ff941f', red: '#f43836', unknown: '#b5bdc3'
};
const colorStops = [magnitudePalette.yellow, magnitudePalette.orange, magnitudePalette.red]
  .map(hex => hex.slice(1).match(/../g).map(channel => parseInt(channel, 16)));

export function magnitudeColor(mag) {
  if (!finite(mag)) return magnitudePalette.unknown;
  if (mag <= 2) return magnitudePalette.yellow;
  if (mag >= 6) return magnitudePalette.red;
  const start = mag < 4 ? 0 : 1;
  const fraction = (mag - (2 + start * 2)) / 2;
  return '#' + colorStops[start].map((channel, i) =>
    Math.round(channel + fraction * (colorStops[start + 1][i] - channel)).toString(16).padStart(2, '0')
  ).join('');
}

export function marker(magnitude, time, now) {
  return {
    color: magnitudeColor(magnitude),
    radius: finite(magnitude) ? Math.max(2.5, Math.min(24, 3.5 + magnitude * 1.8)) : 2.5,
    opacity: Math.max(0, Math.min(1, 1 - (now - time) / WINDOW))
  };
}

export function readFeed(json, now) {
  const generated = json?.metadata?.generated;
  if (json?.type !== 'FeatureCollection' || !Array.isArray(json.features) ||
      !finite(generated) || generated <= 0 || !finite(new Date(generated).getTime()) || json.metadata.status !== 200 ||
      json.metadata.count !== json.features.length) throw Error('Incomplete USGS catalog');
  now = Math.max(now, generated);
  const events = new Map();
  for (const f of json.features) {
    const p = f?.properties, coords = f?.geometry?.coordinates;
    if (!clean(f?.id) || p?.type !== 'earthquake' || f.geometry?.type !== 'Point' ||
        !Array.isArray(coords) || !inRegion(coords[0], coords[1]) || !finite(p.time) ||
        p.time > generated || now - p.time > HISTORY) continue;
    if (events.has(f.id) && events.get(f.id).updated >= p.updated) continue;
    events.set(f.id, {
      id: f.id, ids: eventIds(f.id, p.ids), place: clean(p.place) || 'Location not reported', coords: coords.slice(0, 2),
      mag: finite(p.mag) ? p.mag : null, depth: finite(coords[2]) ? coords[2] : null,
      time: p.time, updated: p.updated, magType: clean(p.magType), status: clean(p.status),
      url: usgsUrl(p.url), detail: usgsUrl(p.detail)
    });
  }
  return { generated, events: [...events.values()].sort((a, b) => b.time - a.time) };
}

export async function jsonAt(url, signal) {
  const response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
  if (!response.ok) throw Error('Source returned HTTP ' + response.status);
  return response.json();
}

export function validReferenceRow(row, kind) {
  if (!Array.isArray(row) || row.length !== 4) return false;
  const [id, label, lon, lat] = row;
  return Boolean(clean(id)) && typeof label === 'string' && inRegion(lon, lat) &&
    (kind !== 'station' || /^[a-z0-9]+\.[a-z0-9]+$/i.test(id));
}

const products = [
  { key: 'shake-alert', source: 'ew', title: 'USGS ShakeAlert · Post-alert summary',
    statuses: ['CONFIRMED', 'MISSED', 'UPDATE'],
    path: 'summary.json', page: 'shake-alert', lines: j => [j?.properties?.announcement, j?.properties?.wea_report] },
  { key: 'losspager', source: 'us', title: 'USGS PAGER · Estimated impact', statuses: ['UPDATE'],
    path: 'json/comments.json', page: 'pager', lines: j => [j?.impact1, j?.impact2] }
];

export async function bulletins(event, signal, request = jsonAt) {
  if (!event.detail) throw Error('Missing detail URL');
  const detail = await request(event.detail, signal);
  signal.throwIfAborted();
  if (!clean(detail?.id) || !sameEvent(event, { ids: eventIds(detail.id, detail.properties?.ids) }) ||
      !detail.properties?.products || typeof detail.properties.products !== 'object' ||
      Array.isArray(detail.properties.products)) throw Error('Invalid event detail');
  const result = await Promise.all(products.map(async spec => {
    const entries = detail.properties.products[spec.key];
    if (entries === undefined) return null;
    const url = event.url ? event.url.replace(/\/$/, '') + '/' + spec.page : '';
    if (!Array.isArray(entries) || entries.some(p => typeof p?.source !== 'string' || typeof p.status !== 'string')) {
      return { title: spec.title, url, lines: ['USGS product information is unavailable. Check the event record for updates.'] };
    }
    const deletions = entries.filter(p => p?.source === spec.source && p.status === 'DELETE' && p.code);
    const p = entries.filter(p => p?.source === spec.source && spec.statuses.includes(p.status) &&
      !deletions.some(d => d.code === p.code && d.updateTime >= p.updateTime))
      .sort((a, b) => b.preferredWeight - a.preferredWeight || b.updateTime - a.updateTime)[0];
    if (!p) return null;
    const item = { title: spec.title, time: p.updateTime, url };
    if (p.status === 'MISSED') return { ...item, title: 'USGS ShakeAlert · Missed event',
      lines: ['USGS records this earthquake as a missed event. No ShakeAlert Message was issued.'] };
    const contentUrl = usgsUrl(p.contents?.[spec.path]?.url);
    try {
      if (!contentUrl) throw Error('Missing product text');
      const product = await request(contentUrl, signal);
      signal.throwIfAborted();
      const lines = spec.lines(product).map(clean).filter(Boolean);
      if (!lines.length) throw Error('Missing message');
      return { ...item, lines };
    } catch {
      // A deadline can expire for one product after its sibling has finished.
      if (signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
      return { ...item, lines: ['Published product text is unavailable. See the USGS report.'] };
    }
  }));
  return result.filter(Boolean);
}

export function magLabel(m) {
  if (!finite(m)) return '—';
  const rounded = m.toFixed(1);
  // Keep the reported value if rounding would misstate a legend stop.
  if ((rounded === '2.0' && m > 2) || (rounded === '4.0' && m !== 4) ||
      (rounded === '6.0' && m < 6) || (rounded === '8.0' && m < 8)) return String(m);
  return rounded;
}
export function utc(time) {
  return finite(time) && !Number.isNaN(new Date(time).valueOf())
    ? new Date(time).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : 'Not reported';
}
export const fold = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
