// Monitoring footprint including the Aleutians, Greenland, Central America and
// the Caribbean. Vertices follow offshore margins, not political boundaries.
export const footprint = [
  [-191, 49], [-191, 54.5], [-174, 60], [-173, 63.6], [-170.8, 64.85],
  [-168.99, 65.8], [-168, 67],
  [-169, 72], [-145, 76], [-100, 84.5], [-32, 84.5], [-10, 82],
  [-16, 78], [-18, 73], [-20.5, 70], [-26, 66.5], [-29, 60],
  [-44, 57], [-49, 47], [-56, 41], [-61, 32], [-58, 20], [-59, 12],
  [-60.4, 9.8], [-62.01, 10.02], [-61.87, 10.65], [-61.95, 10.89],
  [-63.25, 10.88], [-63.85, 10.74], [-64.35, 10.85], [-66.7, 11.21],
  [-69.1, 11.92], [-69.75, 12.31], [-70.22, 12.32], [-71.25, 12.66],
  [-71.75, 12.64], [-72.3, 12.39], [-74, 11.6], [-74.9, 11.35],
  [-75.9, 10.7], [-76.4, 10.45], [-77.14, 8.83], [-77.14, 8.53],
  [-77.35, 7.9], [-77.9, 7], [-83, 5], [-100, 12],
  [-111, 17], [-122, 30], [-132, 39], [-143, 51], [-157, 51], [-172, 48]
];

export function inRegion(lon, lat) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180) return false;
  const x = lon > 0 ? lon - 360 : lon;
  let inside = false;
  for (let i = 0, j = footprint.length - 1; i < footprint.length; j = i++) {
    const [a, b] = footprint[i], [c, d] = footprint[j];
    if ((b > lat) !== (d > lat) && x < (c - a) * (lat - b) / (d - b) + a) inside = !inside;
  }
  return inside;
}
