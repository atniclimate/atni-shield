import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { DAY, FEED } from '../catalog.mjs';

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
async function redPixel(page) {
  // Locate a real GPU-rendered epicenter in a composited screenshot, then click
  // its centroid. This also catches a black globe, a broken shader or a lost worker.
  const image = await page.locator('#globe').screenshot();
  return page.evaluate(async base64 => {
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
      if (r > 230 && g > 65 && g < 115 && b > 55 && b < 108 && py < c.height * .82) {
        count++; x += px; y += py;
      }
    }
    return { x:x/count, y:y/count, count, land };
  }, image.toString('base64'));
}

test('globe renders terrain and selectable events, handles search, expiry, refresh failure and mobile detail', async t => {
  const url = await serve(t), browser = await startBrowser(t);
  const page = await browser.newPage({ viewport:{width:1280,height:840}, reducedMotion:'reduce' });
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
  let feedOkay = true, fixtures = [event, old];
  await page.route('https://earthquake.usgs.gov/**', async route => {
    const request = route.request().url();
    let json;
    if (request === FEED) {
      if (!feedOkay) return route.fulfill({status:503,body:'Unavailable'});
      json = {type:'FeatureCollection',metadata:{status:200,count:fixtures.length,generated:Date.now()},features:fixtures};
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
  await page.clock.setFixedTime(new Date(now + 10 * DAY));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => document.querySelector('#total').textContent === '0');
  await page.clock.setFixedTime(new Date(now + 60_000));
  feedOkay = true; fixtures = [old];
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.querySelector('#total').textContent === '0');
  assert.equal(await page.locator('.event-row').count(),0);
  assert.deepEqual(errors,[]);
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
    const {readFeed} = await import('../catalog.mjs');
    const inWindow = new Set(readFeed(json,Date.now()).events.map(e => e.id));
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
