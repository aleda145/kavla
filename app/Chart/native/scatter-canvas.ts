import {
  densityScale,
  densityOpacity,
  pointStyle,
  groupColor,
  groupOpacity,
  selectionTint,
  type GroupColors,
  type LegendHighlight,
} from "./appearance.ts";
import { clipCanvas } from "./canvas.ts";
import type { chartGeometry } from "./geometry";
import type { ScatterPlan } from "./planner";
import type { Mark } from "./ScatterMarks";

type ScatterContext = Pick<
  CanvasRenderingContext2D,
  | "globalAlpha"
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "fillRect"
  | "beginPath"
  | "arc"
  | "fill"
  | "stroke"
  | "clearRect"
  | "rect"
  | "clip"
>;
type Changes = { previous: Uint8Array; current: Uint8Array };
type ScatterPainter = (
  ctx: ScatterContext,
  highlighted: ReadonlySet<Mark> | Uint8Array | null,
  previewing: boolean,
  changes?: Changes,
  legendHighlight?: LegendHighlight
) => void;

export function createScatterPainter(
  marks: Mark[],
  geometry: ReturnType<typeof chartGeometry>,
  plan: ScatterPlan,
  maximum: number,
  colors: GroupColors | undefined,
  dpr: number,
  solidSelection = false
): ScatterPainter {
  const { plot } = geometry;
  const tint = selectionTint(solidSelection ? undefined : colors);
  const point = pointStyle(marks.length);
  const padding = point.radius + (plan.mode === "points" ? point.stroke / 2 : 0);
  function clipPlot(ctx: ScatterContext) {
    clipCanvas(ctx, plot.left - padding, plot.top - padding, plot.width + 2 * padding, plot.height + 2 * padding);
  }
  if (plan.mode === "points") {
    const points = new Float64Array(marks.length * 2);
    const fills = colors?.size ? marks.map((mark) => groupColor(mark.group, colors)) : null;
    const defaultFill = groupColor(undefined);
    for (let i = 0; i < marks.length; i++) {
      const { x, y } = geometry.fromAnalytical(marks[i]);
      points[2 * i] = x;
      points[2 * i + 1] = y;
    }
    return (ctx, highlighted, _previewing, changes, legendHighlight) => {
      // Repaint overlapping points in source order within the changed region.
      const pad = padding + 1 / dpr;
      let left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity;
      if (changes) {
        for (let i = 0; i < marks.length; i++) {
          if (changes.current[i] === changes.previous[i]) continue;
          const x = points[2 * i],
            y = points[2 * i + 1];
          left = Math.min(left, x);
          right = Math.max(right, x);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
        if (left > right) return;
        left = Math.floor((left - pad) * dpr) / dpr;
        right = Math.ceil((right + pad) * dpr) / dpr;
        top = Math.floor((top - pad) * dpr) / dpr;
        bottom = Math.ceil((bottom + pad) * dpr) / dpr;
        ctx.clearRect(left, top, right - left, bottom - top);
        clipCanvas(ctx, left, top, right - left, bottom - top);
      }
      clipPlot(ctx);
      ctx.strokeStyle = "#000";
      ctx.lineWidth = point.stroke;
      for (let i = 0; i < marks.length; i++) {
        const x = points[2 * i],
          y = points[2 * i + 1];
        if (changes && (x + pad < left || x - pad > right || y + pad < top || y - pad > bottom)) continue;
        const selected =
          changes?.current[i] ?? (highlighted instanceof Uint8Array ? highlighted[i] : highlighted?.has(marks[i]));
        const fill = fills?.[i] ?? defaultFill;
        if (legendHighlight) ctx.globalAlpha = groupOpacity(marks[i].group, legendHighlight);
        ctx.fillStyle = selected ? tint(fill) : fill;
        ctx.beginPath();
        ctx.arc(x, y, point.radius, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
      }
    };
  }

  const halfWidth = geometry.plot.width / plan.columns / 2;
  const halfHeight = geometry.plot.height / plan.rows / 2;
  const snap = (value: number) => Math.round(value * dpr) / dpr;
  // At a half-pixel tie, rounding the two sides of a shared edge independently
  // can produce a one-pixel overlap. Preserve the full draw order on those grids.
  function overlaps(count: number, center: (i: number) => number, half: number) {
    for (let i = 1; i < count; i++) {
      if (snap(center(i - 1) + half) > snap(center(i) - half)) return true;
    }
    return false;
  }
  const overlapping =
    overlaps(plan.columns, (i) => plot.left + ((i + 0.5) / plan.columns) * plot.width, halfWidth) ||
    overlaps(plan.rows, (i) => plot.top + (1 - (plan.rows - i - 0.5) / plan.rows) * plot.height, halfHeight);
  const color = densityScale(maximum);
  const selectedColor = densityScale(maximum, true);
  const palette = new Map<number, { fill: string; selected: string }>();
  // Keep the snapped rectangle for each occupied cell across highlight changes.
  const rects = new Float64Array(marks.length * 4);
  const stripeEnds: number[] = [];
  const stripeFills: string[] = [];
  const styles = marks.map((mark, i) => {
    const { x, y } = geometry.fromAnalytical(mark);
    const left = snap(x - halfWidth);
    const top = snap(y - halfHeight);
    rects[4 * i] = left;
    rects[4 * i + 1] = top;
    rects[4 * i + 2] = snap(x + halfWidth) - left;
    rects[4 * i + 3] = snap(y + halfHeight) - top;
    if (colors?.size && mark.groups) {
      const from = stripeEnds.length;
      let end = left;
      for (const group of mark.groups) {
        end += (rects[4 * i + 2] * group.count) / mark.count;
        stripeEnds.push(end);
        stripeFills.push(groupColor(group.key, colors));
      }
      return { opacity: densityOpacity(mark.count, maximum), from, groups: mark.groups };
    }
    let style = palette.get(mark.count);
    if (!style) {
      style = { fill: color(mark.count), selected: selectedColor(mark.count) };
      palette.set(mark.count, style);
    }
    return style;
  });

  return (ctx, highlighted, previewing, changes, legendHighlight) => {
    if (changes && overlapping) {
      ctx.clearRect(plot.left - 1, plot.top - 1, plot.width + 2, plot.height + 2);
      changes = undefined;
    }
    clipPlot(ctx);
    for (let i = 0; i < marks.length; i++) {
      if (changes && changes.current[i] === changes.previous[i]) continue;
      const selected =
        changes?.current[i] ?? (highlighted instanceof Uint8Array ? highlighted[i] : highlighted?.has(marks[i]));
      const alpha = previewing && !selected ? 0.25 : 1;
      const left = rects[4 * i];
      const top = rects[4 * i + 1];
      const width = rects[4 * i + 2];
      const height = rects[4 * i + 3];
      const style = styles[i];
      if ("opacity" in style) {
        if (changes) ctx.clearRect(left, top, width, height);
        const opacity = alpha * style.opacity;
        if (!legendHighlight) ctx.globalAlpha = opacity;
        let start = left;
        for (let j = 0; j < style.groups.length; j++) {
          const stripe = style.from + j;
          if (legendHighlight) ctx.globalAlpha = opacity * groupOpacity(style.groups[j].key, legendHighlight);
          const end = stripeEnds[stripe];
          ctx.fillStyle = selected ? tint(stripeFills[stripe]) : stripeFills[stripe];
          ctx.fillRect(start, top, end - start, height);
          start = end;
        }
      } else {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = selected ? style.selected : style.fill;
        ctx.fillRect(left, top, width, height);
      }
    }
  };
}
