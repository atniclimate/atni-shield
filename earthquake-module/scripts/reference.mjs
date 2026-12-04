// Refresh the public place and station index. No network calls at search time.
import { writeFile } from 'node:fs/promises';
import { inRegion } from '../region.mjs';

const placesUrl = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_populated_places_simple.geojson';
const stationsUrl = 'https://service.earthscope.org/fdsnws/station/1/query?net=IU,II,US,CN&level=station&format=text&minlatitude=5&maxlatitude=85';
const now = new Date();
async function read(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw Error('Reference request failed (' + response.status + ')');
  return response;
}
const [placeData, stationText] = await Promise.all([
  read(placesUrl).then(r => r.json()), read(stationsUrl).then(r => r.text())
]);
const places = placeData.features.map(f => f.properties)
  .filter(p => inRegion(p.longitude, p.latitude))
  .sort((a, b) => b.pop_max - a.pop_max)
  .map(p => [p.name, [p.adm1name, p.adm0name].filter(Boolean).join(', '), p.longitude, p.latitude]);
const sites = new Map();
for (const line of stationText.trim().split(/\r?\n/)) {
  if (line.startsWith('#')) continue;
  const [net, code, lat, lon, , name, start, end] = line.split('|').map(s => s.trim());
  if (!lat || !lon || !inRegion(Number(lon), Number(lat))) continue;
  if (Date.parse(start + 'Z') > +now || (end && Date.parse(end + 'Z') <= +now)) continue;
  const key = net + '.' + code;
  if (!sites.has(key) || start > sites.get(key).start) sites.set(key, { start, row: [key, name, +lon, +lat] });
}
const stations = [...sites.values()].map(v => v.row);
if (!places.length || !stations.length) throw Error('Empty reference index');
await writeFile(new URL('../assets/reference.json', import.meta.url), JSON.stringify({
  date: now.toISOString().slice(0, 10), placesUrl, stationsUrl, places, stations
}) + '\n');
console.log(places.length, 'places,', stations.length, 'stations');
