import {
  Box,
  getArrowInfo,
  pointInPolygon,
  STROKE_SIZES,
  type Editor,
  type Group2d,
  type TLArrowShape,
  type TLShapeId,
  type VecLike,
} from "tldraw";

type Span = { at: number; min: number; max: number; id: TLShapeId; stroke: number; label?: Box; mask?: VecLike[] };
type Step = { left: number; right: number; y: number; height: number };

export type ArrowCrossings = { cuts: Box[]; steps: Step[] };

// All positions are in page space so arrows in different groups can cross.
export function getPageArrowCrossings(editor: Editor) {
  const horizontal: Span[] = [];
  const vertical: Span[] = [];
  const editingId = editor.getEditingShapeId();
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== "arrow" || editor.isShapeHidden(shape)) continue;
    const arrow = shape as TLArrowShape;
    const info = getArrowInfo(editor, arrow);
    if (!info?.isValid || info.type === "arc") continue;
    const points =
      info.type === "elbow"
        ? info.route.points.filter((point) => !info.route.skipPointsWhenDrawing.has(point))
        : [info.start.point, info.end.point];
    const transform = editor.getShapePageTransform(arrow);
    const route = transform.applyToPoints(points);
    const stroke = STROKE_SIZES[arrow.props.size] * arrow.props.scale;
    const label =
      arrow.props.text.trim() || arrow.id === editingId
        ? editor.getShapeGeometry<Group2d>(arrow).children.find((child) => child.isLabel)?.bounds
        : undefined;
    const span = {
      id: arrow.id,
      stroke,
      label: label && Box.FromPoints(transform.applyToPoints(label.corners)),
      mask: editor.getShapeMask(arrow),
    };
    for (let i = 1; i < route.length; i++) {
      const a = route[i - 1];
      const b = route[i];
      if (Math.abs(a.y - b.y) < 0.01) {
        horizontal.push({ ...span, at: a.y, min: Math.min(a.x, b.x), max: Math.max(a.x, b.x) });
      } else if (Math.abs(a.x - b.x) < 0.01) {
        vertical.push({ ...span, at: a.x, min: Math.min(a.y, b.y), max: Math.max(a.y, b.y) });
      }
    }
  }

  const crossings = new Map<TLShapeId, ArrowCrossings>();
  function forArrow(id: TLShapeId) {
    let marks = crossings.get(id);
    if (!marks) {
      marks = { cuts: [], steps: [] };
      crossings.set(id, marks);
    }
    return marks;
  }

  // Sweep from left to right. Only compare a vertical run with horizontal
  // runs that are still open at that x. Nearby wires share a single step.
  const events = [
    ...horizontal.flatMap((span) => [
      { x: span.min, kind: "open" as const, span },
      { x: span.max, kind: "close" as const, span },
    ]),
    ...vertical.map((span) => ({ x: span.at, kind: "cross" as const, span })),
  ].sort((a, b) => a.x - b.x);
  const active = new Set<Span>();
  const lastStep = new Map<Span, Step>();
  for (const { kind, span } of events) {
    if (kind === "open") {
      active.add(span);
      continue;
    }
    if (kind === "close") {
      active.delete(span);
      continue;
    }
    for (const h of active) {
      const x = span.at;
      const y = h.at;
      const height = Math.max(6, 2 * h.stroke);
      const halfWidth = Math.max(8, height, 2 * span.stroke);
      const gap = h.stroke / 2 + Math.max(2, span.stroke / 2);
      if (
        h.id === span.id ||
        x - halfWidth <= h.min + 3 * h.stroke ||
        x + halfWidth >= h.max - 3 * h.stroke ||
        y - height - gap <= span.min + 3 * span.stroke ||
        y >= span.max - 3 * span.stroke
      )
        continue;
      const area = new Box(x - halfWidth, y - height - gap, 2 * halfWidth, height + 2 * gap);
      if (h.label?.collides(area) || span.label?.collides(area)) continue;
      if ((h.mask && !pointInPolygon({ x, y }, h.mask)) || (span.mask && !pointInPolygon({ x, y }, span.mask)))
        continue;

      const previous = lastStep.get(h);
      if (previous && area.minX <= previous.right + h.stroke * 2) {
        previous.left = Math.min(previous.left, area.minX);
        previous.right = Math.max(previous.right, area.maxX);
      } else {
        const step = { left: area.minX, right: area.maxX, y, height };
        forArrow(h.id).steps.push(step);
        lastStep.set(h, step);
      }
      forArrow(span.id).cuts.push(new Box(x - span.stroke * 2, y - height - gap, span.stroke * 4, gap * 2));
    }
  }
  return crossings;
}
