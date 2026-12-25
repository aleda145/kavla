import type { ChartData } from "./chart-data";

// Match deck.gl's Web Mercator distance scale at the center latitude of the data.
export const metersPerDegree = 40.03e6 / 360;
export const mercatorLimit = 85.05112878;
export const maxHexRadiusMeters = 10_000_000;
const rad = Math.PI / 180;
const corners = Array.from({ length: 6 }, (_, index) => {
  const angle = ((index + 0.5) * Math.PI) / 3;
  return [Math.cos(angle), Math.sin(angle)];
});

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
