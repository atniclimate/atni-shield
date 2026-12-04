import * as gl from '../tsunami-module/web/vendor/maplibre-gl/maplibre-gl.mjs';
import { projectionSpec, skyOff } from '../tsunami-module/web/lib/globeview.js';
import { marker } from './catalog.mjs';

const collection = features => ({ type: 'FeatureCollection', features });
const point = (coordinates, properties) => ({ type: 'Feature', geometry: { type: 'Point', coordinates }, properties });
const home = [-104, 44];
function grid() {
  const lines = [];
  const line = coordinates => lines.push({ type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: {} });
  for (let lat = -75; lat <= 75; lat += 15) line(Array.from({ length: 181 }, (_, i) => [-180 + 2 * i, lat]));
  for (let lon = -180; lon < 180; lon += 15) line(Array.from({ length: 85 }, (_, i) => [lon, -84 + 2 * i]));
  return collection(lines);
}

export function globe({ selectEvent, selectStation, mapNotice }) {
  const container = document.querySelector('#globe');
  const detail = document.querySelector('#detail');
  const overviewZoom = () => Math.max(-0.8, Math.min(2.3, Math.log2(Math.min(container.clientWidth, container.clientHeight) / 260)));
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const map = new gl.Map({
    container, center: home, zoom: overviewZoom(), minZoom: -1, maxZoom: 8,
    pitchWithRotate: false, dragRotate: false, attributionControl: false,
    canvasContextAttributes: { antialias: true }, renderWorldCopies: true,
    style: {
      version: 8, projection: projectionSpec(), sky: skyOff(),
      sources: {
        terrain: { type: 'raster-dem', tiles: [new URL('assets/terrain/', document.baseURI).href + '{z}/{x}/{y}.png'],
          tileSize: 256, minzoom: 0, maxzoom: 3, encoding: 'terrarium' },
        land: { type: 'geojson', data: 'assets/land.geojson' },
        grid: { type: 'geojson', data: grid() },
        events: { type: 'geojson', data: collection([]) },
        stations: { type: 'geojson', data: collection([]) },
        focus: { type: 'geojson', data: collection([]) }
      },
      layers: [
        { id: 'water', type: 'background', paint: { 'background-color': '#143544' } },
        { id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': '#708e80' } },
        { id: 'elevation', type: 'color-relief', source: 'terrain', paint: {
          'color-relief-color': ['interpolate', ['linear'], ['elevation'], 0, 'rgba(102,140,124,0)', 15, '#749487',
            350, '#839986', 1100, '#a2a68e', 2100, '#b3ab90', 3500, '#d2c8b1', 5400, '#e9e5d9'] } },
        { id: 'hills', type: 'hillshade', source: 'terrain', paint: { 'hillshade-exaggeration': 0.95,
          'hillshade-shadow-color': '#273e43', 'hillshade-highlight-color': '#faf1d7', 'hillshade-illumination-direction': 315 } },
        { id: 'shore', type: 'line', source: 'land', paint: { 'line-color': '#a3bca8', 'line-width': 0.6, 'line-opacity': 0.65 } },
        { id: 'grid', type: 'line', source: 'grid', paint: { 'line-color': '#c5d8d7', 'line-width': 0.65, 'line-opacity': 0.18 } },
        { id: 'stations', type: 'circle', source: 'stations', paint: { 'circle-radius': 3.4, 'circle-opacity': 0.95,
          'circle-color': '#153b43', 'circle-stroke-width': 1.5, 'circle-stroke-color': '#91f3e5' } },
        { id: 'major-pulse', type: 'circle', source: 'events', filter: ['==', ['get', 'major'], true], paint: {
          'circle-radius': ['+', ['get', 'radius'], 4], 'circle-opacity': 0,
          'circle-stroke-color': ['get', 'color'], 'circle-stroke-opacity': ['*', 0.8, ['get', 'opacity']],
          'circle-stroke-width': 3, 'circle-stroke-width-transition': { duration: 750, delay: 0 } } },
        { id: 'events', type: 'circle', source: 'events', layout: { 'circle-sort-key': ['get', 'time'] }, paint: {
          'circle-radius': ['get', 'radius'], 'circle-color': ['get', 'color'], 'circle-stroke-color': '#4e2425',
          'circle-stroke-width': 0.9, 'circle-opacity': ['get', 'opacity'], 'circle-stroke-opacity': ['get', 'opacity'] } },
        { id: 'focus', type: 'circle', source: 'focus', paint: { 'circle-radius': ['get', 'radius'],
          'circle-opacity': 0, 'circle-stroke-color': '#fff3d9', 'circle-stroke-width': 2 } }
      ]
    }
  });
  let data = collection([]), stations = collection([]), focus = collection([]), showSites = true;
  let ready = false, pendingCamera, contextLost = false, startupFault = false;
  let majorEvents = [], pulseTimer;
  const sourceFaults = new Set();
  const terrainFaults = new Set();
  function notice() {
    if (contextLost) mapNotice('Globe rendering interrupted. The catalog and search are available.');
    else if (startupFault) mapNotice('Globe initialization interrupted. The catalog and search are available.');
    else if (sourceFaults.has('land')) mapNotice('The globe’s land outlines are unavailable.');
    else if (sourceFaults.has('terrain') || terrainFaults.size) mapNotice('Some terrain shading is unavailable.');
    else mapNotice();
  }
  function moveTo(coords) {
    const bounds = container.getBoundingClientRect();
    const panel = detail.getBoundingClientRect();
    const offset = !detail.hidden && panel.top < bounds.bottom ? [(panel.left - bounds.right) / 2, 0] : [0, 0];
    map.flyTo({ center: coords, zoom: 5.3, offset, duration: reducedMotion.matches ? 0 : 900 });
  }
  function updatePulse() {
    const animate = ready && !contextLost && !document.hidden && !reducedMotion.matches && majorEvents.some(event => {
      const { x, y } = map.project(event.coords);
      return x >= 0 && y >= 0 && x <= container.clientWidth && y <= container.clientHeight &&
        map.queryRenderedFeatures([x, y], { layers: ['major-pulse'] }).length > 0;
    });
    if (animate && !pulseTimer) {
      let wide = false;
      const beat = () => {
        wide = !wide;
        map.setPaintProperty('major-pulse', 'circle-stroke-width', wide ? 8 : 1.5);
      };
      beat();
      pulseTimer = setInterval(beat, 950);
    } else if (!animate && pulseTimer) {
      clearInterval(pulseTimer);
      pulseTimer = undefined;
      if (!contextLost) map.setPaintProperty('major-pulse', 'circle-stroke-width', 3);
    }
  }
  function sync() {
    if (!ready) return;
    map.getSource('events').setData(data);
    map.getSource('stations').setData(stations);
    map.getSource('focus').setData(focus);
    map.setLayoutProperty('stations', 'visibility', showSites ? 'visible' : 'none');
  }
  map.on('load', () => {
    ready = true;
    startupFault = false;
    notice();
    sync();
    if (pendingCamera) moveTo(pendingCamera);
    pendingCamera = null;
  });
  map.on('error', ({ sourceId, tile }) => {
    if (sourceId === 'terrain' && tile?.tileID) terrainFaults.add(tile.tileID.key);
    else if (sourceId === 'land' || sourceId === 'terrain') sourceFaults.add(sourceId);
    else if (!ready && !sourceId) startupFault = true;
    notice();
  });
  map.on('sourcedata', ({ sourceId, sourceDataType, coord }) => {
    if (majorEvents.length && sourceId === 'events' && sourceDataType === 'content') updatePulse();
    if (sourceId === 'terrain' && coord && terrainFaults.delete(coord.key)) notice();
    else if (sourceDataType === 'content' && sourceFaults.delete(sourceId)) notice();
  });
  map.on('idle', () => {
    updatePulse();
    if (!terrainFaults.size) return;
    // The vendored tile manager tracks the tiles required by the current view.
    const manager = map.style.tileManagers.terrain;
    for (const key of terrainFaults) if (!manager.getTileByID(key)) terrainFaults.delete(key);
    notice();
  });
  map.on('moveend', updatePulse);
  map.on('webglcontextlost', () => { contextLost = true; updatePulse(); notice(); });
  map.on('webglcontextrestored', () => { contextLost = false; updatePulse(); notice(); });
  reducedMotion.addEventListener('change', updatePulse);
  document.addEventListener('visibilitychange', updatePulse);
  map.addControl(new gl.NavigationControl({ showCompass: false }), 'top-right');
  map.on('click', e => {
    if (!ready) return;
    const { x, y } = e.point;
    const reach = 14;
    const options = { layers: ['events', 'major-pulse', 'stations'] };
    let [hit] = map.queryRenderedFeatures(e.point, options);
    if (!hit) {
      let nearest = reach;
      for (const feature of map.queryRenderedFeatures([[x - reach, y - reach], [x + reach, y + reach]], options)) {
        const center = map.project(feature.geometry.coordinates);
        const distance = Math.hypot(center.x - x, center.y - y);
        if (distance < nearest) {
          hit = feature;
          nearest = distance;
        }
      }
    }
    if (hit?.layer.id === 'stations') selectStation(hit.properties.id);
    else if (hit) selectEvent(hit.properties.id);
  });
  for (const layer of ['events', 'major-pulse', 'stations']) {
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }
  const resize = new ResizeObserver(() => map.resize());
  resize.observe(container);
  return {
    events(rows, now) {
      majorEvents = rows.filter(e => e.mag >= 8);
      data = collection(rows.map(e => point(e.coords, { id: e.id, time: e.time, major: e.mag >= 8,
        ...marker(e.mag, e.time, now) })));
      if (ready) map.getSource('events').setData(data);
      if (!majorEvents.length) updatePulse();
    },
    stations(rows) {
      stations = collection(rows.map(([id, , lon, lat]) => point([lon, lat], { id })));
      if (ready) map.getSource('stations').setData(stations);
    },
    toggle(value) {
      showSites = value;
      if (ready) map.setLayoutProperty('stations', 'visibility', value ? 'visible' : 'none');
    },
    focus(coords, radius = 9, recenter = true) {
      focus = coords ? collection([point(coords, { radius })]) : collection([]);
      if (ready) map.getSource('focus').setData(focus);
      if (!coords) pendingCamera = null;
      else if (ready && recenter) moveTo(coords);
      else if (recenter || pendingCamera) pendingCamera = coords;
    },
    home() {
      this.focus(null);
      map.flyTo({ center: home, zoom: overviewZoom(), duration: reducedMotion.matches ? 0 : 850 });
    }
  };
}
