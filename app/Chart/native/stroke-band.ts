import ClipperLib from "clipper-lib";
import { limitLassoVertices } from "./lasso-loop.ts";
import { hasSelectableArea, validatePolygon, type Point, type StrokeBand } from "./selection.ts";

export function createStrokeBand(points: Point[], toAnalytical: (p: Point) => Point): StrokeBand {
  return {
    path: limitLassoVertices(points),
    width: 16,
    frame: [toAnalytical({ x: 0, y: 0 }), toAnalytical({ x: 1, y: 0 }), toAnalytical({ x: 0, y: 1 })],
  };
}

export function strokeBandRegion(band: StrokeBand) {
  // Offset in the pen's original pixel space. Unioning the rounded joins keeps retraced strokes filled.
  const precision = 256;
  const offset = new ClipperLib.ClipperOffset(2, precision / 4);
  const path = band.path.map(({ x, y }) => ({ X: Math.round(x * precision), Y: Math.round(y * precision) }));
  offset.AddPath(path, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etOpenRound);
  const result = new ClipperLib.PolyTree();
  offset.Execute(result, (band.width / 2) * precision);
  const outer = result.GetFirst();
  if (!outer) throw new Error("Draw a longer stroke to select along it.");
  const [o, x, y] = band.frame;
  const ring = (node: ClipperLib.PolyNode) =>
    limitLassoVertices(
      node.Contour().map(({ X, Y }) => ({
        x: o.x + (X * (x.x - o.x) + Y * (y.x - o.x)) / precision,
        y: o.y + (X * (x.y - o.y) + Y * (y.y - o.y)) / precision,
      }))
    );
  const holes = outer.Childs().map(ring).filter(hasSelectableArea).map(validatePolygon);
  return { polygon: validatePolygon(ring(outer)), holes: holes.length ? holes : undefined, strokeBand: band };
}
