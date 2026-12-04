import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { DAY, FEED, WINDOW, bulletins, magLabel, magnitudeColor, marker, readFeed, usgsUrl, validReferenceRow, withinWindow } from '../catalog.mjs';
import { inRegion } from '../region.mjs';

test('monitoring footprint includes named North American places and offshore Aleutians', () => {
  for (const xy of [[-122,48], [-99,19], [-52,68], [-80,9], [-66,18], [173,52], [-166,53], [-61,10.5],
    [-81.69,12.56], [-70.04,12.52], [-61.46,10.28]])
    assert.equal(inRegion(...xy), true, xy.join(','));
  for (const xy of [[-155,19], [159,54], [-74,4], [0,51], [-21,64], [-23.15,66.08],
    [-75.52,10.40], [-74.80,10.96], [-74.20,11.25], [0,NaN], [181,52]])
    assert.equal(inRegion(...xy), false, xy.join(','));
});
test('monitoring footprint covers western Alaska and its Bering Sea islands', () => {
  const included = [
    ['Gambell', -171.7199, 63.7767],
    ['Savoonga', -170.4833, 63.6797],
    ['Savoonga earthquake ak0224376jww', -170.7366, 63.5851],
    ['St. Matthew Island', -172.7, 60.4],
    ['Little Diomede', -168.9226, 65.7539],
  ];
  const excluded = [
    ['Provideniya', -173.24, 64.42],
    ['Cape Dezhnev', -169.65, 66.08],
    ['Big Diomede', -169.06, 65.78],
  ];
  for (const [name, lon, lat] of included) assert.equal(inRegion(lon, lat), true, name);
  for (const [name, lon, lat] of excluded) assert.equal(inRegion(lon, lat), false, name);
});
const now = Date.UTC(2026, 0, 11);
function event(id, time, mag) {
  return { id, type: 'Feature', properties: { type: 'earthquake', place: 'Sample', time, mag, updated: time },
    geometry: { type: 'Point', coordinates: [-123, 46, null] } };
}
function feed(features) {
  return { type: 'FeatureCollection', metadata: { status: 200, generated: now, count: features.length }, features };
}
test('monthly catalog retains replay history and drops expired, future, non-earthquake and invalid records', () => {
  const blast = event('blast', now, 1);
  blast.properties.type = 'quarry blast';
  const older = event('a', now - 1, 1), revision = event('a', now, 0);
  const rows = readFeed(feed([null, blast, event('expired', now - 30 * DAY - 1, 2),
    event('first-day', now - 30 * DAY + 1, 3), event('future', now + 1, 8),
    older, revision, event('b', now - WINDOW, null)]), now).events;
  assert.deepEqual(rows.map(e => [e.id, e.mag, e.depth]), [['a', 0, null], ['b', null, null], ['first-day', 3, null]]);
  assert.throws(() => readFeed({ ...feed([]), features: [revision] }, now));
});
test('symbol grows with magnitude, fades by origin time and reaches zero at ten days', () => {
  assert.ok(marker(6,now,now).radius > marker(2,now,now).radius);
  assert.deepEqual([0, 0.5, 1].map(age => marker(4, now - WINDOW*age, now).opacity), [1, 0.5, 0]);
});
test('historical markers appear at origin and expire exactly ten days later in replay time', () => {
  const origin = now - 24 * DAY;
  assert.equal(withinWindow(origin, origin - 1), false);
  assert.equal(withinWindow(origin, origin), true);
  assert.equal(marker(4, origin, origin + 5 * DAY).opacity, 0.5);
  assert.equal(withinWindow(origin, origin + WINDOW - 1), true);
  assert.equal(withinWindow(origin, origin + WINDOW), false);
});
test('marker color interpolates continuously through the yellow, orange and red magnitude stops', () => {
  for (const [mag, color] of [[null, '#b5bdc3'], [-1, '#ffdf38'], [2, '#ffdf38'], [3, '#ffba2c'],
    [4, '#ff941f'], [4.7, '#fb7427'], [5, '#fa662b'], [5.2, '#f85d2d'], [6, '#f43836'], [8, '#f43836']]) {
    assert.equal(magnitudeColor(mag), color);
    assert.equal(marker(mag, now, now).color, color);
  }
});
test('magnitude labels keep reported precision when rounding would misstate legend stops', () => {
  for (const [mag, label] of [[null, '—'], [NaN, '—'], [0, '0.0'], [1.99, '2.0'], [2, '2.0'],
    [2.01, '2.01'], [3.99, '3.99'], [4, '4.0'], [4.01, '4.01'], [5.999, '5.999'], [6, '6.0'],
    [6.01, '6.0'], [7.99, '7.99'], [8, '8.0'], [8.01, '8.0'], [4.73, '4.7']]) {
    assert.equal(magLabel(mag), label, String(mag));
  }
});
test('ComCat IDs accept an official alias migration and reject a partial or unrelated detail ID', async () => {
  const oldId = 'aka2026xysdxv', preferredId = 'us6000ufjc';
  const original = event(oldId, now, 4);
  original.properties.detail = FEED;
  original.properties.ids = ', aka2026xysdxv, ak026example, ak026example, ';
  const [selected] = readFeed(feed([original]), now).events;
  assert.deepEqual(selected.ids, [oldId, 'ak026example']);
  const signal = new AbortController().signal;
  const detail = { id: preferredId, properties: { ids: ',us6000ufjc,aka2026xysdxv,', products: {} } };
  assert.deepEqual(await bulletins(selected, signal, async () => detail), []);
  for (const ids of [',us6000ufjc,aka2026xysdxvx,', ',us6000ufjc,unrelated,', null]) {
    detail.properties.ids = ids;
    await assert.rejects(bulletins(selected, signal, async () => detail), /Invalid event detail/);
  }
});
test('only approved HTTPS source links are accepted', () => {
  for (const url of ['https://earthquake.usgs.gov.example.org/a','http://earthquake.usgs.gov/a','javascript:alert(1)',
    'https://user@earthquake.usgs.gov/a']) assert.equal(usgsUrl(url), '');
  assert.equal(usgsUrl(FEED), FEED);
});
test('event detail preserves agency text, respects suppression and distinguishes failed product text', async () => {
  const event = { id: 'test', detail: FEED, url:'https://earthquake.usgs.gov/earthquakes/eventpage/test' };
  const pub = path => 'https://earthquake.usgs.gov/pdl/' + path;
  const pager = { source:'us', status:'UPDATE', updateTime:now, contents:{'json/comments.json':{url:pub('pager')}} };
  const shake = { source:'ew', status:'CONFIRMED', updateTime:now, contents:{'summary.json':{url:pub('shake')}} };
  const payload = { id:'test', properties:{products:{'shake-alert':[shake], losspager:[pager]}} };
  const signal = new AbortController().signal;
  const fetchProduct = async url => {
    if (url === FEED) return payload;
    if (url === pub('shake')) return {properties:{announcement:'Reviewed agency statement.'}};
    throw Error('Unavailable');
  };
  const both = await bulletins(event, signal, fetchProduct);
  assert.equal(both[0].lines[0], 'Reviewed agency statement.');
  assert.match(both[1].lines[0], /unavailable/);
  shake.status = 'DELETE';
  pager.source = 'unknown';
  assert.deepEqual(await bulletins(event, signal, fetchProduct), []);
  payload.id = 'different-event';
  await assert.rejects(bulletins(event, signal, fetchProduct));
});
test('event detail preserves PAGER through ShakeAlert timeout or malformed metadata and honors cancellation', async () => {
  const event = { id: 'test', detail: FEED };
  const shakeUrl = 'https://earthquake.usgs.gov/pdl/shake';
  const pagerUrl = 'https://earthquake.usgs.gov/pdl/pager';
  const products = {
    'shake-alert': [{ source: 'ew', status: 'CONFIRMED', contents: { 'summary.json': { url: shakeUrl } } }],
    losspager: [{ source: 'us', status: 'UPDATE', contents: { 'json/comments.json': { url: pagerUrl } } }]
  };
  const request = async (url, signal) => {
    if (url === FEED) return { id: event.id, properties: { products } };
    if (url === pagerUrl) return { impact1: 'Completed PAGER assessment.' };
    assert.equal(url, shakeUrl);
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const deadline = new AbortController();
  const pending = bulletins(event, deadline.signal, request);
  await new Promise(resolve => setImmediate(resolve));
  deadline.abort(new DOMException('Time expired', 'TimeoutError'));
  const timedOut = await pending;
  assert.match(timedOut[0].title, /ShakeAlert/);
  assert.match(timedOut[0].lines[0], /unavailable/);
  assert.deepEqual(timedOut[1].lines, ['Completed PAGER assessment.']);

  const selection = new AbortController();
  const cancelled = bulletins(event, selection.signal, request);
  await new Promise(resolve => setImmediate(resolve));
  selection.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });

  const signal = new AbortController().signal;
  products['shake-alert'] = null;
  const malformed = await bulletins(event, signal, request);
  assert.match(malformed[0].lines[0], /unavailable/);
  assert.deepEqual(malformed[1].lines, timedOut[1].lines);
  delete products['shake-alert'];
  assert.deepEqual(await bulletins(event, signal, request), [timedOut[1]]);
  await assert.rejects(bulletins(event, signal, async () => { throw Error('Detail request failed'); }), /Detail request failed/);
});
test('bundled station inventory and offline gazetteer are nonempty, finite and scoped', async () => {
  const data = JSON.parse(await readFile(new URL('../assets/reference.json', import.meta.url)));
  for (const [kind, rows] of [['place', data.places], ['station', data.stations]]) {
    assert.ok(rows.length > 100);
    for (const row of rows) assert.ok(validReferenceRow(row, kind), JSON.stringify(row));
  }
  assert.equal(new Set(data.stations.map(s => s[0])).size, data.stations.length);
});
