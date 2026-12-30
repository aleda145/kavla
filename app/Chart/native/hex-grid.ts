import type { ChartData } from "./chart-data";

// Match deck.gl's Web Mercator distance scale at the center latitude of the data.
export const metersPerDegree = 40.03e6 / 360;
export const mercatorLimit = 85.05112878;
export const maxHexRadiusMeters = 10_000_000;
export type HexWindow = { west: number; east: number; south: number; north: number };
const rad = Math.PI / 180;
const corners = Array.from({ length: 6 }, (_, index) => {
  const angle = ((index + 0.5) * Math.PI) / 3;
  return [Math.cos(angle), Math.sin(angle)];
});

// Keep a margin around the last settled view so small pans can reuse the same bins.
export function hexWindow(view: HexWindow, previous: HexWindow | null): HexWindow {
  const { west, east, south, north } = view;
  if (previous && west >= previous.west && east <= previous.east && south >= previous.south && north <= previous.north)
    return previous;
  const dx = (east - west) / 2;
  const dy = (north - south) / 2;
  return { west: west - dx, east: east + dx, south: south - dy, north: north + dy };
}

export function hexDimensions(data: ChartData) {
  const [west, east] = data.x.domain;
  const [south, north] = data.y.domain;
  const latitude = Math.max(-mercatorLimit, Math.min(mercatorLimit, (south + north) / 2));
  const scale = metersPerDegree * Math.cos(latitude * rad);
  if (data.hexRadiusMeters !== undefined) {
    return { radius: data.hexRadiusMeters / scale, meters: data.hexRadiusMeters, projected: true };
  }
  const radius = (east - west) / (Math.sqrt(3) * data.plan.columns);
  return { radius, meters: radius * scale, projected: false };
}

// A snapshot includes about 164 Arrow bytes per cell. Leave headroom under
// the 20 MiB chart limit and avoid building offscreen deck.gl polygons.
export const hexCellBudget = 65_536;
export function needsHexWindow(data: ChartData, meters: number) {
  if (data.valid <= hexCellBudget) return false;
  const [west, east] = data.x.domain;
  const [south, north] = data.y.domain;
  const mercator = (latitude: number) =>
    Math.asinh(Math.tan(Math.max(-mercatorLimit, Math.min(mercatorLimit, latitude)) * rad)) / rad;
  const { radius } = hexDimensions({ ...data, hexRadiusMeters: meters });
  const columns = (east - west) / (Math.sqrt(3) * radius) + 2;
  const rows = (mercator(north) - mercator(south)) / (1.5 * radius) + 2;
  return columns * rows > hexCellBudget;
}

export function hexFootprint(
  lon: number,
  lat: number,
  grid: ReturnType<typeof hexDimensions>,
  coverage: number
): [number, number][] {
  const radius = grid.radius * coverage;
  const y = grid.projected ? Math.asinh(Math.tan(lat * rad)) / rad : lat;
  return corners.map(([dx, dy]) => {
    const cornerY = y + dy * radius;
    return [lon + dx * radius, grid.projected ? Math.atan(Math.sinh(cornerY * rad)) / rad : cornerY];
  });
}
