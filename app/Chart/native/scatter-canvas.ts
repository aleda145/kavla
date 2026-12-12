import { densityScale, densityOpacity, pointStyle, groupColor, type GroupColors } from "./appearance.ts";
import type { chartGeometry } from "./geometry";
import type { ScatterPlan } from "./planner";
import type { Mark } from "./ScatterMarks";

type ScatterContext = Pick<
  CanvasRenderingContext2D,
  "globalAlpha" | "fillStyle" | "strokeStyle" | "lineWidth" | "fillRect" | "beginPath" | "arc" | "fill" | "stroke"
>;
type ScatterPainter = (ctx: ScatterContext, highlighted: ReadonlySet<Mark> | null, previewing: boolean) => void;

export function createScatterPainter(
  marks: Mark[],
  geometry: ReturnType<typeof chartGeometry>,
  plan: ScatterPlan,
  maximum: number,
  colors: GroupColors | undefined,
  dpr: number
): ScatterPainter {
  if (plan.mode === "points") {
    const point = pointStyle(marks.length);
    const points = new Float64Array(marks.length * 2);
    const fills = colors?.size ? marks.map((mark) => groupColor(mark.group, colors)) : null;
    const defaultFill = groupColor(undefined);
    for (let i = 0; i < marks.length; i++) {
      const { x, y } = geometry.fromAnalytical(marks[i]);
      points[2 * i] = x;
      points[2 * i + 1] = y;
    }
    return (ctx, highlighted) => {
      ctx.strokeStyle = "#000";
      ctx.lineWidth = point.stroke;
      for (let i = 0; i < marks.length; i++) {
        const selected = highlighted?.has(marks[i]);
        ctx.fillStyle = selected ? "#fde047" : (fills?.[i] ?? defaultFill);
        ctx.globalAlpha = highlighted && !selected ? 0.3 : 1;
        ctx.beginPath();
        ctx.arc(points[2 * i], points[2 * i + 1], point.radius, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
      }
    };
  }

  const halfWidth = geometry.plot.width / plan.columns / 2;
  const halfHeight = geometry.plot.height / plan.rows / 2;
  const snap = (value: number) => Math.round(value * dpr) / dpr;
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
      let end = left;
      for (const group of mark.groups) {
        end += (rects[4 * i + 2] * group.count) / mark.count;
        stripeEnds.push(end);
        stripeFills.push(groupColor(group.key, colors));
      }
      return { opacity: densityOpacity(mark.count, maximum), until: stripeEnds.length };
    }
    let style = palette.get(mark.count);
    if (!style) {
      style = { fill: color(mark.count), selected: selectedColor(mark.count) };
      palette.set(mark.count, style);
    }
    return style;
  });

  return (ctx, highlighted, previewing) => {
    let stripe = 0;
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i];
      const selected = highlighted?.has(mark);
      const alpha = previewing && !selected ? 0.25 : 1;
      const left = rects[4 * i];
      const top = rects[4 * i + 1];
      const width = rects[4 * i + 2];
      const height = rects[4 * i + 3];
      const style = styles[i];
      if ("opacity" in style) {
        ctx.globalAlpha = alpha * style.opacity;
        let start = left;
        for (; stripe < style.until; stripe++) {
          const end = stripeEnds[stripe];
          ctx.fillStyle = selected ? "#fde047" : stripeFills[stripe];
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
