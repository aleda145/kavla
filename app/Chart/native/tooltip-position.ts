import type { Point } from "./selection";

type Size = { width: number; height: number };
type Bounds = { left: number; right: number; top: number; bottom: number };

// All coordinates are viewport CSS pixels, including when the canvas is zoomed or rotated.
export function tooltipPosition(anchor: Point, card: Size, viewport: Size, avoid?: Bounds) {
  const gap = 12;
  const margin = 8;
  const mark = { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const beside = (box: Bounds) => [
    { x: box.right + gap, y: anchor.y - card.height / 2 },
    { x: box.left - gap - card.width, y: anchor.y - card.height / 2 },
    { x: anchor.x - card.width / 2, y: box.bottom + gap },
    { x: anchor.x - card.width / 2, y: box.top - gap - card.height },
  ];
  const overlap = (x: number, y: number, box: Bounds) =>
    Math.max(0, Math.min(x + card.width, box.right + margin) - Math.max(x, box.left - margin)) *
    Math.max(0, Math.min(y + card.height, box.bottom + margin) - Math.max(y, box.top - margin));

  const candidates = beside(mark);
  if (avoid) {
    candidates.push(...beside(avoid));
    // When the selection fills most of the window, a viewport corner can cover less of it.
    for (const x of [margin, viewport.width - margin - card.width]) {
      for (const y of [margin, viewport.height - margin - card.height]) candidates.push({ x, y });
    }
  }

  const ranked = candidates.map((p) => {
    const left = Math.max(margin, Math.min(p.x, viewport.width - card.width - margin));
    const top = Math.max(margin, Math.min(p.y, viewport.height - card.height - margin));
    const distance = Math.hypot(
      Math.max(left - anchor.x, anchor.x - left - card.width, 0),
      Math.max(top - anchor.y, anchor.y - top - card.height, 0)
    );
    return {
      position: { left, top },
      selectionOverlap: avoid ? overlap(left, top, avoid) : 0,
      markOverlap: overlap(left, top, mark),
      distance,
    };
  });
  ranked.sort(
    (a, b) => a.selectionOverlap - b.selectionOverlap || a.markOverlap - b.markOverlap || a.distance - b.distance
  );
  return ranked[0].position;
}
