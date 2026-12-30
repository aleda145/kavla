import { maxHexRadiusMeters } from "./hex-grid.ts";

export type MapCamera = { longitude: number; latitude: number; zoom: number; bearing: number; pitch: number };
type MapView = MapCamera & { hexAnchor?: { zoom: number; meters: number } };

export function readMapCamera(value: unknown, key: string): MapView | null {
  if (typeof value !== "string") return null;
  try {
    const saved = JSON.parse(value);
    if (saved?.key !== key) return null;
    const { longitude, latitude, zoom, bearing, pitch, hexAnchor } = saved;
    if (![longitude, latitude, zoom, bearing, pitch].every(Number.isFinite)) return null;
    if (Math.abs(latitude) > 85.052 || zoom < -2 || zoom > 22 || pitch < 0 || pitch > 65) return null;
    const view: MapView = { longitude, latitude, zoom, bearing, pitch };
    if (
      Number.isFinite(hexAnchor?.zoom) &&
      hexAnchor.zoom >= -2 &&
      hexAnchor.zoom <= 22 &&
      Number.isFinite(hexAnchor.meters) &&
      hexAnchor.meters >= 1 &&
      hexAnchor.meters <= maxHexRadiusMeters
    ) {
      view.hexAnchor = { zoom: hexAnchor.zoom, meters: hexAnchor.meters };
    }
    return view;
  } catch {
    return null;
  }
}

// Scale from one fixed reference, so fractional zooms and the radius limits never introduce drift.
export function zoomedHexRadius(view: MapView | null, baseRadius?: number) {
  const anchor = view?.hexAnchor;
  if (!anchor || Math.abs(view.zoom - anchor.zoom) <= 1e-6) return baseRadius;
  const meters = anchor.meters * 2 ** (anchor.zoom - view.zoom);
  return Math.max(1, Math.min(maxHexRadiusMeters, Math.round(meters * 100) / 100));
}
