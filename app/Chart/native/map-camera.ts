export type MapCamera = { longitude: number; latitude: number; zoom: number; bearing: number; pitch: number };
export function readMapCamera(value: unknown, key: string): MapCamera | null {
  if (typeof value !== "string") return null;
  try {
    const saved = JSON.parse(value);
    if (saved?.key !== key) return null;
    const { longitude, latitude, zoom, bearing, pitch } = saved;
    if (![longitude, latitude, zoom, bearing, pitch].every(Number.isFinite)) return null;
    if (Math.abs(latitude) > 85.052 || zoom < -2 || zoom > 22 || pitch < 0 || pitch > 65) return null;
    return { longitude, latitude, zoom, bearing, pitch };
  } catch {
    return null;
  }
}
