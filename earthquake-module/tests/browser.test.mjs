import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { DAY, FEED, readFeed, withinWindow } from '../catalog.mjs';

const root = new URL('../../', import.meta.url);
const types = { html:'text/html', css:'text/css', mjs:'text/javascript', js:'text/javascript',
  png:'image/png', woff2:'font/woff2', json:'application/json', geojson:'application/geo+json' };
async function serve(t) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = new URL('.' + path, root);
    if (!file.href.startsWith(root.href) || !/^\/(earthquake-module|tsunami-module\/web)\//.test(path)) {
      res.writeHead(404).end(); return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type':types[path.split('.').pop()] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port + '/earthquake-module/index.html';
}
async function startBrowser(t) {
  const browser = await chromium.launch({ args:['--enable-unsafe-swiftshader'] });
  t.after(() => browser.close());
  return browser;
}
async function redPixel(page, bounds = [234,258,58,82,39,63]) {
  // Locate a real GPU-rendered epicenter in a composited screenshot, then click
  // its centroid. This also catches a black globe, a broken shader or a lost worker.
  const image = await page.locator('#globe').screenshot();
  return page.evaluate(async ({base64, bounds}) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + base64;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d'); ctx.drawImage(img,0,0);
    const {data} = ctx.getImageData(0,0,c.width,c.height);
    let x = 0, y = 0, count = 0, land = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r,g,b] = data.subarray(i,i+3);
      const px = i / 4 % c.width, py = Math.floor(i / 4 / c.width);
      if (g > 95 && g < 180 && r > 85 && r < 190 && g >= r && b < g && py < c.height * .85) land++;
      // M5.7 is near the red end of the orange-to-red ramp (246, 70, 51).
      if (r > bounds[0] && r < bounds[1] && g > bounds[2] && g < bounds[3] &&
          b > bounds[4] && b < bounds[5] && py < c.height * .82) {
        count++; x += px; y += py;
      }
    }
    return { x:x/count, y:y/count, count, land };
  }, {base64:image.toString('base64'), bounds});
}

test('globe renders terrain and selectable events on wide startup, handles search, expiry, refresh failure and mobile detail', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage({ viewport:{width:1920,height:840}, reducedMotion:'reduce' });
  page.setDefaultTimeout(15_000);
  const errors = [], assets = new Set();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) errors.push(msg.text()); });
  page.on('response', r => { if (r.ok()) assets.add(new URL(r.url()).pathname); });
  const now = Date.now(), id = 'test001', place = 'Vancouver Island, Canada';
  const event = { type:'Feature', id, properties:{ place,type:'earthquake',mag:5.7,time:now-10000,updated:now,
    url:'https://earthquake.usgs.gov/earthquakes/eventpage/test001',
    detail:'https://earthquake.usgs.gov/earthquakes/feed/v1.0/detail/test001.geojson' },
    geometry:{type:'Point',coordinates:[-125.25,49.5,12.3]} };
  const old = { ...event, id:'old', properties:{...event.properties, time:now-10*DAY} };
  let feedOkay = true, fixtures = [event, old], issued;
  await page.route('https://earthquake.usgs.gov/**', async route => {
    const request = route.request().url();
    let json;
    if (request === FEED) {
      if (!feedOkay) return route.fulfill({status:503,body:'Unavailable'});
      issued = Date.now();
      json = {type:'FeatureCollection',metadata:{status:200,count:fixtures.length,generated:issued},features:fixtures};
    } else if (request === event.properties.detail) {
      json = {id,properties:{products:{'shake-alert':[{source:'ew',status:'CONFIRMED',updateTime:now,
        contents:{'summary.json':{url:'https://earthquake.usgs.gov/pdl/test-summary.json'}}}]}}};
    } else if (request.endsWith('/test-summary.json')) {
      json = {properties:{announcement:'Fixture agency message.',wea_report:'Fixture delivery report.'}};
    } else return route.abort();
    return route.fulfill({ json });
  });
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#total').textContent === '1');
  const coverageEnd = page.locator('#coverage-end');
  await page.waitForFunction(() => performance.getEntriesByType('resource').some(r => r.name.includes('/terrain/') && r.duration > 0));
  let pixel;
  for (let i = 0; i < 12; i++) {
    pixel = await redPixel(page);
    if (pixel.count > 120 && pixel.land > 8000) break;
    await page.waitForTimeout(250);
  }
  assert.ok(pixel.count > 120 && pixel.land > 8000, 'Expected a red epicenter and shaded land: ' + JSON.stringify({pixel,errors}));
  assert.ok([...assets].some(p => p.endsWith('maplibre-gl-worker.mjs')));
  const bounds = await page.locator('#globe').boundingBox();
  await page.mouse.click(bounds.x + pixel.x, bounds.y + pixel.y);
  assert.match(await page.locator('#detail-title').textContent(), /Vancouver Island/,
    'A click on the visible red epicenter should pick its event. Pixel ' + JSON.stringify(pixel));
  await page.getByText('Fixture agency message.',{exact:true}).waitFor();
  assert.match(await page.locator('#detail-body').innerText(), /12.3 km/);
  await page.keyboard.press('Escape');
  await page.locator('#search').fill('seattle');
  await page.locator('#matches button').first().click();
  assert.equal(await page.locator('#detail-title').innerText(), 'Seattle');
  await page.locator('#search').fill('CN.A11');
  await page.locator('#search').press('Enter');
  assert.match(await page.locator('#detail-body').innerText(), /CN\.A11/);
  await page.locator('#home').click();
  await page.locator('#sites').uncheck();
  await page.setViewportSize({width:390,height:844});
  await page.locator('#search').fill('');
  await page.locator('.event-row').click();
  await page.getByText('Fixture agency message.',{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
  await page.locator('#close').click();
  feedOkay = false;
  await page.locator('#refresh').click();
  await page.getByText('USGS feed delayed').waitFor();
  assert.equal(await page.locator('#total').innerText(),'1');
  assert.equal(await page.locator('#total-label').innerText(), 'Events shown · incomplete');
  assert.equal(await coverageEnd.isVisible(), true);
  assert.equal(await coverageEnd.getAttribute('datetime'), new Date(issued).toISOString());
  await page.clock.setFixedTime(new Date(now + 10 * DAY));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByText('Event count unknown', {exact:true}).waitFor();
  assert.equal(await page.locator('#total').innerText(), '—');
  assert.equal(await page.locator('.event-row').count(), 0);
  assert.match(await page.locator('#feed-note').innerText(), /coverage is incomplete/);
  await page.clock.setFixedTime(new Date(now + 60_000));
  feedOkay = true; fixtures = [old];
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.querySelector('#total').textContent === '0');
  assert.equal(await coverageEnd.isVisible(), false);
  assert.match(await page.locator('#feed-note').innerText(), /No events in this window/);
  assert.equal(await page.locator('.event-row').count(),0);
  assert.deepEqual(errors,[]);
});

test('30-day replay keeps the globe, search and list on one clock and returns to the latest catalog', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage();
  const now = Date.UTC(2026, 0, 31, 12), start = now - 30 * DAY;
  await page.clock.install({time:new Date(now - 60_000)});
  await page.clock.pauseAt(new Date(now));
  const quake = (id, time) => ({
    type:'Feature', id, properties:{type:'earthquake', mag:3, place:id, time, updated:time},
    geometry:{type:'Point', coordinates:[-120, 46, 10]}
  });
  let feedOkay = true;
  let features = [quake('replay-early', start + 3 * 3_600_000), quake('recent', now - DAY)];
  await page.route(FEED, route => feedOkay ? route.fulfill({json:{type:'FeatureCollection',
    metadata:{status:200, generated:now, count:features.length}, features}}) : route.fulfill({status:503}));
  // Capture what the console sends the renderer. The terrain test exercises the real WebGL path.
  await page.route('**/earthquake-module/globe.mjs', route => route.fulfill({contentType:'text/javascript',
    body:'export function globe() { return { events(rows, time) { window.frame = { ids:rows.map(e => e.id), time }; }, stations() {}, toggle() {}, focus() {}, home() {} }; }'}));
  await page.goto(url);
  const play = page.locator('#replay-play'), range = page.locator('#replay-range'), mode = page.locator('#replay-mode');
  const frame = () => page.evaluate(() => window.frame);
  const seek = minutes => range.evaluate((input, value) => {
    input.value = String(value);
    input.dispatchEvent(new Event('input', {bubbles:true}));
  }, minutes);
  await page.locator('[data-event=recent]').waitFor();
  assert.equal(await mode.innerText(), 'Live');
  await play.click();
  assert.equal(await mode.innerText(), 'Playing');
  assert.deepEqual(await frame(), {ids:[], time:start});
  assert.equal(await page.locator('#total-label').innerText(), 'Events since replay start');
  await page.clock.runFor(350);
  await play.click();
  assert.equal(await mode.innerText(), 'Replay paused');
  const paused = await frame();
  assert.deepEqual(paused, {ids:['replay-early'], time:start + 6 * 3_600_000});
  await page.clock.runFor(1_000);
  assert.deepEqual(await frame(), paused);
  await page.locator('#search').fill('replay-early');
  assert.equal(await page.locator('#matches button').count(), 1);

  feedOkay = false;
  await page.locator('#refresh').click();
  await page.getByText('USGS feed delayed', {exact:true}).waitFor();
  assert.equal(await page.locator('#total').innerText(), '1');
  assert.equal(await page.locator('#coverage-end').isVisible(), false);
  await seek(11 * 1440);
  assert.equal(await page.locator('#total').innerText(), '0');
  assert.match(await page.locator('#feed-note').innerText(), /No events in this window/);

  feedOkay = true;
  await seek(360);
  features = [quake('revision', now - 3 * DAY)];
  await page.locator('#refresh').click();
  await page.locator('#refresh:enabled').waitFor({state:'attached'});
  assert.deepEqual(await frame(), paused);
  await seek(11 * 1440);
  assert.deepEqual(await frame(), {ids:[], time:start + 11 * DAY});
  assert.equal(await page.locator('#matches button').count(), 0);
  assert.equal(await page.locator('#total').innerText(), '0');

  await seek(30 * 1440 - 360);
  await play.click();
  await page.clock.runFor(350);
  assert.equal(await mode.innerText(), 'Live');
  assert.deepEqual((await frame()).ids, ['revision']);
  assert.equal(await range.inputValue(), '43200');
  await play.click();
  await page.locator('#replay-live').click();
  assert.equal(await mode.innerText(), 'Live');
  await page.clock.runFor(700);
  assert.deepEqual((await frame()).ids, ['revision']);
});

test('a slow device clock keeps recent USGS events and ages repeated catalog revisions', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage();
  const issued = Date.UTC(2026, 0, 31, 12), minute = 60_000;
  const device = issued - 5 * minute;
  await page.clock.install({time:new Date(device - minute)});
  await page.clock.pauseAt(new Date(device));
  const quake = (id, time) => ({
    type:'Feature', id, properties:{type:'earthquake', mag:3, place:id, time, updated:time},
    geometry:{type:'Point', coordinates:[-120, 46, 10]}
  });
  let generated = issued, attempts = 0;
  let features = [quake('very-recent', issued - 2 * minute), quake('soon-expired', issued - 10 * DAY + 7 * minute),
    quake('future', issued + minute)];
  await page.route('**/earthquake-module/globe.mjs', route => route.abort());
  await page.route(FEED, route => {
    attempts++;
    return route.fulfill({json:{type:'FeatureCollection', metadata:{status:200, generated, count:features.length}, features}});
  });
  const refresh = page.locator('#refresh');
  const shown = () => page.locator('.event-row').evaluateAll(rows => rows.map(row => row.dataset.event));
  await page.goto(url);
  await page.getByText('USGS feed age uncertain', {exact:true}).waitFor();
  assert.match(await page.locator('#feed-note').textContent(), /Device clock is behind/);
  assert.deepEqual(await shown(), ['very-recent', 'soon-expired']);
  await page.locator('#replay-range').evaluate(input => {
    input.value = String(Number(input.max) - 1);
    input.dispatchEvent(new Event('input', {bubbles:true}));
  });
  const replayTime = page.locator('#replay-time');
  const paused = await replayTime.getAttribute('datetime');
  assert.equal(paused, new Date(issued - minute).toISOString());
  assert.deepEqual(await shown(), ['very-recent', 'soon-expired']);

  const refreshed = page.waitForResponse(FEED);
  await page.clock.runFor(5 * minute);
  await refreshed;
  await page.locator('#refresh:enabled').waitFor({state:'attached'});
  assert.equal(attempts, 2);
  await page.clock.runFor(11 * minute);
  await page.getByText('USGS feed delayed', {exact:true}).waitFor();
  assert.equal(await replayTime.getAttribute('datetime'), paused);
  await page.locator('#replay-live').click();
  assert.deepEqual(await shown(), ['very-recent']);

  generated = issued + 16 * minute;
  features = [quake('recovered', generated - minute)];
  await page.clock.setSystemTime(new Date(generated));
  await refresh.click();
  await page.getByText('USGS feed current', {exact:true}).waitFor();
  assert.doesNotMatch(await page.locator('#feed-note').textContent(), /Device clock is behind/);
  assert.deepEqual(await shown(), ['recovered']);
});

if (process.env.SHIELD_LIVE_VERIFY === '1') {
  test('live USGS catalog and selected event detail work in the normal browser entry point', async t => {
    const homepage = process.env.SHIELD_PAGES_URL;
    const url = homepage || await serve(t), browser = await startBrowser(t);
    const page = await browser.newPage({viewport:{width:1440,height:960}});
    page.setDefaultTimeout(20_000);
    if (homepage) {
      await page.goto(homepage);
      const tsunami = page.getByRole('link', {name:'Open the tsunami map'});
      assert.ok((await page.request.get(await tsunami.evaluate(a => a.href))).ok());
    }
    const navigate = () => homepage ? page.getByRole('link', {name:'Open the earthquake map'}).click() : page.goto(url);
    const [feedResponse] = await Promise.all([
      page.waitForResponse(r => r.url() === FEED && r.ok(), {timeout:35_000}),
      page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/maplibre-gl-worker.mjs') && r.ok()),
      page.waitForResponse(r => new URL(r.url()).pathname.includes('/assets/terrain/') && r.ok()),
      navigate()
    ]);
    await page.locator('.event-row').first().waitFor({timeout:35_000});
    await page.locator('.event-row').first().click();
    await page.waitForFunction(() => !document.querySelector('#detail-body').innerText.includes('Checking USGS'));
    assert.doesNotMatch(await page.locator('#detail-body').innerText(),/lookup unavailable/);
    console.log('Live browser:', await page.locator('#total').innerText(), 'events.',
      await page.locator('#feed-note').innerText(), await page.locator('#detail-title').innerText());
    const json = await feedResponse.json();
    // A catalog window can legitimately contain neither product type.
    const currentTime = Date.now();
    const inWindow = new Set(readFeed(json,currentTime).events.filter(e => withinWindow(e.time,currentTime)).map(e => e.id));
    for (const [type, label] of [['shake-alert','ShakeAlert'],['losspager','PAGER']]) {
      const withProduct = json.features.find(e => inWindow.has(e.id) && e.properties.types?.split(',').includes(type));
      if (!withProduct) { console.log('No current regional event with', label); continue; }
      await page.locator('#search').fill(withProduct.id);
      await page.locator('#search').press('Enter');
      await page.locator('#detail-body article').filter({hasText:label}).waitFor();
      const report = await page.locator('#detail-body article').filter({hasText:label}).innerText();
      assert.doesNotMatch(report,/product text is unavailable/);
      console.log('Verified official',label,'text on',withProduct.id);
    }
  });
}

test('keyboard focus returns to the current earthquake row after detail closes', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage();
  const now = Date.now();
  let currentId = 'origin', includeOrigin = true, newEvents = [];
  const event = (id, index) => ({ type:'Feature', id,
    geometry:{type:'Point',coordinates:[-123,46,10]},
    properties:{type:'earthquake',time:now-index*1000,updated:now,mag:4,place:id,
      ids:id === 'revised' ? ',origin,revised,' : ',' + id + ','} });
  await page.route('**/earthquake-module/globe.mjs', route => route.abort());
  await page.route(FEED, route => {
    const features = Array.from({length:23}, (_, i) => event('fixture' + i, i));
    if (includeOrigin) features.splice(20, 0, event(currentId, 20));
    features.push(...newEvents);
    return route.fulfill({json:{type:'FeatureCollection',
      metadata:{status:200,count:features.length,generated:now}, features}});
  });
  await page.goto(url);
  const more = page.locator('#more');
  await more.waitFor();
  await more.press('Enter');
  const origin = page.locator('[data-event="origin"]');
  await origin.press('Enter');
  await page.waitForFunction(() => document.activeElement.id === 'detail-title');
  await page.keyboard.press('Escape');
  assert.equal(await origin.evaluate(row => row === document.activeElement), true);

  await page.keyboard.press('Enter');
  currentId = 'revised';
  newEvents = Array.from({length:30}, (_, i) => event('new' + i, 1));
  await page.locator('#refresh').click();
  await page.locator('[data-event="new0"]').waitFor();
  const revised = page.locator('[data-event="revised"]');
  assert.equal(await revised.count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await revised.evaluate(row => row === document.activeElement), true);

  await page.keyboard.press('Enter');
  includeOrigin = false;
  await page.locator('#refresh').evaluate(button => button.click());
  await page.locator('#detail').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(() => document.activeElement.id), 'search');
});

test('ComCat aliases remain searchable and selected when the preferred ID changes', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage();
  const now = Date.now(), oldId = 'aka2026xysdxv', newId = 'us6000ufjc';
  const ids = ',' + oldId + ',' + newId + ',';
  let currentId = oldId;
  await page.route('**/earthquake-module/globe.mjs', route => route.abort());
  await page.route(FEED, route => route.fulfill({json:{type:'FeatureCollection',
    metadata:{status:200,count:1,generated:now}, features:[{type:'Feature', id:currentId,
      geometry:{type:'Point',coordinates:[-123,46,10]}, properties:{type:'earthquake',
        time:now, updated:now, mag:4, place:'Alias fixture', ids:currentId === oldId ? ',' + oldId + ',' : ids,
        detail:'https://earthquake.usgs.gov/detail/' + currentId}}]}}));
  await page.route('https://earthquake.usgs.gov/detail/*', route => route.fulfill({json:{
    id:newId, properties:{ids, products:{}}}}));
  await page.goto(url);
  const oldRow = page.locator(`[data-event="${oldId}"]`);
  const newRow = page.locator(`[data-event="${newId}"]`);
  await oldRow.waitFor();
  const search = page.locator('#search');
  await search.fill(oldId);
  await page.locator('#matches button').press('Enter');
  const messages = page.getByText('USGS lists no ShakeAlert report or PAGER assessment for this event.');
  await messages.waitFor();
  currentId = newId;
  await page.locator('#refresh').click();
  await page.locator(`[data-event="${newId}"][aria-current="true"]`).waitFor();
  assert.equal(await oldRow.count(), 0);
  await messages.waitFor();
  const revisedResult = page.locator(`[data-result="event:${newId}"]`);
  await page.keyboard.press('Escape');
  assert.equal(await revisedResult.evaluate(button => button === document.activeElement), true);

  await search.press('Enter');
  await page.waitForFunction(() => document.activeElement.id === 'detail-title');
  await page.keyboard.press('Escape');
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  for (const id of [oldId, newId]) {
    await search.fill(id);
    const result = page.locator('#matches button');
    assert.equal(await result.getAttribute('data-result'), 'event:' + newId);
    await result.click();
    assert.equal(await newRow.getAttribute('aria-current'), 'true');
  }
  await search.fill(oldId.slice(0, -1));
  assert.equal(await page.locator('#matches button').getAttribute('data-result'), 'event:' + newId);
  await page.locator('#matches button').press('Enter');
  await search.evaluate(input => {
    input.value = '';
    input.dispatchEvent(new Event('input'));
  });
  await page.keyboard.press('Escape');
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
});

test('console remains usable without WebGL and late event messages cannot replace the current selection', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
      return kind.startsWith('webgl') ? null : get.call(this,kind,...args);
    };
  });
  const now = Date.now();
  const make = id => ({ id, type:'Feature', geometry:{type:'Point',coordinates:[-120,46,10]},
    properties:{type:'earthquake',mag:2,place:id,time:now-6000,updated:now,
      detail:'https://earthquake.usgs.gov/detail/' + id} });
  await page.route(FEED, route => route.fulfill({json:{type:'FeatureCollection',metadata:{status:200,count:2,generated:now},
    features:[make('first'),make('second')]}}));
  let releaseFirst, firstFinished;
  const delay = new Promise(resolve => { releaseFirst = resolve; });
  const completed = new Promise(resolve => { firstFinished = resolve; });
  await page.route('https://earthquake.usgs.gov/detail/*', async route => {
    const id = route.request().url().split('/').pop();
    if (id === 'first') {
      await delay;
      try { await route.fulfill({status:503,body:'Unavailable'}); }
      finally { firstFinished(); }
      return;
    }
    await route.fulfill({json:{id,properties:{products:{}}}});
  });
  try {
    await page.goto(url);
    await page.getByText('Globe unavailable.',{exact:false}).waitFor();
    const requested = page.waitForRequest('https://earthquake.usgs.gov/detail/first');
    await page.locator('[data-event=first]').click();
    await requested;
    await page.locator('[data-event=second]').click();
    await page.getByText('USGS lists no ShakeAlert report',{exact:false}).waitFor();
    releaseFirst();
    await completed;
    assert.match(await page.locator('#detail-title').innerText(),/second/);
    assert.match(await page.locator('#detail-body').innerText(),/USGS lists no ShakeAlert report/);
    assert.equal(await page.locator('#total').innerText(),'2');
  } finally { releaseFirst(); }
});

test('manual Refresh recovers reference search and station markers while live search stays available', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/earthquake-module/globe.mjs', route => route.fulfill({contentType:'text/javascript',
    body:'export function globe() { return { events() {}, stations(rows) { window.stationRows = rows; }, toggle() {}, focus(coords, radius, recenter) { window.referenceFocus = { coords, recenter }; } }; }'}));
  await page.route(FEED, route => {
    const now = Date.now();
    return route.fulfill({json:{type:'FeatureCollection',metadata:{status:200,count:1,generated:now},
      features:[{id:'live',type:'Feature',geometry:{type:'Point',coordinates:[-123,46,10]},
        properties:{type:'earthquake',mag:2,place:'Live event',time:now-6000,updated:now}}]}});
  });
  const referenceUrl = '**/earthquake-module/assets/reference.json';
  let calls = 0, release, finish;
  const recovered = new Promise(resolve => { release = resolve; });
  const complete = new Promise(resolve => { finish = resolve; });
  const place = ['Fixture Place', 'Test Region', -123, 46];
  const replacement = ['Replacement Place', 'Test Region', -123, 46];
  const station = ['US.FIX', 'Fixture Station', -123, 46];
  const corrected = ['US.FIX', 'Corrected Station', -122, 47];
  await page.route(referenceUrl, async route => {
    const attempt = ++calls;
    if (attempt === 1 || attempt === 3) return route.abort('timedout');
    await recovered;
    const date = '2026-01-01';
    if (attempt === 2) return route.fulfill({json:{date, places:[place], stations:[null]}});
    if (attempt === 4) return route.fulfill({json:{date,
      places:[null, ['Invalid Place', 'Test Region', '123', 46], replacement],
      stations:[null, ['INVALID', 'Invalid Station', -123, 46], station, ['US.FIX', 'Duplicate Station', -121, 46]]}});
    await complete;
    return route.fulfill({json:{date:'2026-01-02', places:[replacement], stations:[corrected]}});
  });
  try {
    const note = page.locator('#reference-note');
    const refresh = page.locator('#refresh');
    const search = page.locator('#search');
    const matches = page.locator('#matches');
    await page.goto(url);
    await note.waitFor();
    await search.fill('live');
    await matches.locator('[data-result="event:live"]').waitFor();

    const retry = page.waitForRequest(referenceUrl);
    await refresh.click();
    await retry;
    await page.locator('#refresh:enabled').waitFor();
    await refresh.click();
    await page.locator('#refresh:enabled').waitFor();
    await search.fill('fixture');
    release();

    await note.filter({hasText:'Station reference data are unavailable.'}).waitFor();
    await matches.getByRole('button', {name:/Fixture Place/}).click();
    assert.deepEqual(await page.evaluate(() => window.stationRows), []);
    assert.equal(calls, 2);

    await refresh.click();
    await note.filter({hasText:'Showing the last available entries.'}).waitFor();
    assert.equal(await page.locator('#detail-title').innerText(), 'Fixture Place');
    assert.deepEqual(await page.evaluate(() => window.referenceFocus.coords), [-123, 46]);
    await refresh.click();
    await note.filter({hasText:'Some place or station reference entries are unavailable.'}).waitFor();
    await page.locator('#detail').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(() => window.referenceFocus.coords), null);
    await matches.getByRole('button', {name:/Fixture Station/}).click();
    assert.deepEqual(await page.evaluate(() => window.stationRows), [station]);
    await search.fill('invalid');
    assert.equal(await matches.locator('button').count(), 0);

    const finalRequest = page.waitForRequest(referenceUrl);
    await refresh.click();
    await finalRequest;
    const record = page.getByRole('link', {name:/EarthScope station record/});
    await record.focus();
    finish();
    await note.waitFor({state:'hidden'});
    assert.equal(calls, 5);
    assert.equal(await page.locator('#detail-title').innerText(), 'Corrected Station');
    assert.match(await page.locator('#detail-body').innerText(), /2026-01-02/);
    assert.equal(await record.evaluate(node => node === document.activeElement), true);
    assert.deepEqual(await page.evaluate(() => window.referenceFocus), {coords:[-122, 47], recenter:false});
    assert.deepEqual(await page.evaluate(() => window.stationRows), [corrected]);
    await search.fill('live');
    await matches.locator('[data-result="event:live"]').waitFor();
    assert.deepEqual(errors, []);
  } finally { release(); finish(); }
});

test('magnitude 8 pulses on the globe and retains a static ring with reduced motion', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage({ viewport:{width:1100,height:760} });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  let mag = 8;
  await page.route(FEED, route => {
    const now = Date.now();
    return route.fulfill({json:{type:'FeatureCollection',metadata:{status:200,generated:now,count:1},
      features:[{id:'major',geometry:{type:'Point',coordinates:[-104,44,10]},
        properties:{type:'earthquake',time:now,updated:now,mag,place:'Pulse fixture'}}]}});
  });
  await page.goto(url);
  await page.locator('[data-event=major]').waitFor();
  const redArea = async () => (await redPixel(page, [185,256,-1,105,-1,105])).count;
  const areas = [];
  for (let i = 0; i < 24; i++) {
    const count = await redArea();
    if (count > 650) areas.push(count);
    if (Math.max(...areas) - Math.min(...areas) > 200) break;
    await page.waitForTimeout(180);
  }
  assert.ok(Math.max(...areas) - Math.min(...areas) > 200, 'Expected a pulsing red ring: ' +
    JSON.stringify({areas, errors, mapNote:await page.locator('#map-note').innerText()}));
  await page.emulateMedia({ reducedMotion:'reduce' });
  await page.waitForTimeout(1100);
  const fixed = await redArea();
  await page.waitForTimeout(600);
  assert.ok(Math.abs(fixed - await redArea()) < 10, 'Reduced motion should hold the ring still');
  mag = 7.9;
  await page.locator('#refresh').click();
  await page.locator('#largest').filter({hasText:'M 7.9'}).waitFor();
  let smaller = fixed;
  for (let i = 0; i < 12 && fixed - smaller < 140; i++) {
    await page.waitForTimeout(120);
    smaller = await redArea();
  }
  assert.ok(smaller > 650 && fixed - smaller >= 140, 'Only magnitude 8 and above should have the outer ring');
});
