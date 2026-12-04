import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { FEED, WINDOW, bulletins, marker, readFeed, usgsUrl } from '../catalog.mjs';
import { inRegion } from '../region.mjs';

test('monitoring footprint includes named North American places and offshore Aleutians', () => {
  for (const xy of [[-122,48], [-99,19], [-52,68], [-80,9], [-66,18], [173,52], [-166,53], [-61,10.5],
    [-81.69,12.56], [-70.04,12.52], [-61.46,10.28]])
    assert.equal(inRegion(...xy), true, xy.join(','));
  for (const xy of [[-155,19], [159,54], [-74,4], [0,51], [-21,64], [-23.15,66.08],
    [-75.52,10.40], [-74.80,10.96], [-74.20,11.25], [0,NaN], [181,52]])
    assert.equal(inRegion(...xy), false, xy.join(','));
});
const now = Date.UTC(2026, 0, 11);
function event(id, time, mag) {
  return { id, type: 'Feature', properties: { type: 'earthquake', place: 'Sample', time, mag, updated: time },
    geometry: { type: 'Point', coordinates: [-123, 46, null] } };
}
function feed(features) {
  return { type: 'FeatureCollection', metadata: { status: 200, generated: now, count: features.length }, features };
}
test('catalog drops expired, future, non-earthquake and invalid records, keeps unknown measurements', () => {
  const blast = event('blast', now, 1);
  blast.properties.type = 'quarry blast';
  const older = event('a', now - 1, 1), revision = event('a', now, 0);
  const rows = readFeed(feed([null, blast, event('old', now - WINDOW, 2), event('future', now + 1, 8),
    older, revision, event('b', now - WINDOW + 1, null)]), now).events;
  assert.deepEqual(rows.map(e => [e.id, e.mag, e.depth]), [['a', 0, null], ['b', null, null]]);
  assert.throws(() => readFeed({ ...feed([]), features: [revision] }, now));
});
test('symbol grows with magnitude, fades by origin time and reaches zero at ten days', () => {
  assert.ok(marker(6,now,now).radius > marker(2,now,now).radius);
  assert.deepEqual([0, 0.5, 1].map(age => marker(4, now - WINDOW*age, now).opacity), [1, 0.5, 0]);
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
test('bundled station inventory and offline gazetteer are nonempty, finite and scoped', async () => {
  const data = JSON.parse(await readFile(new URL('../assets/reference.json', import.meta.url)));
  for (const rows of [data.places, data.stations]) {
    assert.ok(rows.length > 100);
    for (const [name, , lon, lat] of rows) assert.ok(name && inRegion(lon, lat));
  }
  assert.equal(new Set(data.stations.map(s => s[0])).size, data.stations.length);
});
