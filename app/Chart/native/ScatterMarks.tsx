import { memo, useEffect, useId, useMemo, useRef } from "react";
import { canvasRatio, drawCanvas } from "./canvas";
import { createScatterPainter } from "./scatter-canvas";
import type { Point, ScatterBounds } from "./selection";
import type { chartGeometry } from "./geometry";
import type { ScatterPlan } from "./planner";
import type { ColorGroup } from "./chart-data";
import {
  densityScale,
  densityOpacity,
  pointStyle,
  groupColor,
  groupOpacity,
  selectionTint,
  type GroupColors,
  type LegendHighlight,
} from "./appearance";

export type Mark = Point & {
  count: number;
  bounds?: ScatterBounds;
  xValue?: string | null;
  yValue?: string;
  group?: string | null;
  colorValue?: string | null;
  run?: number;
  y0?: number;
  groups?: { key: ColorGroup; count: number }[];
};
export const ScatterMarks = memo(function ScatterMarks({
  marks,
  geometry,
  plan,
  highlighted,
  mask,
  previewing = false,
  solidSelection = false,
  width,
  height,
  renderer,
  pixelRatio = 1,
  opacity,
  colors,
  legendHighlight,
}: {
  marks: Mark[];
  geometry: ReturnType<typeof chartGeometry>;
  plan: ScatterPlan;
  highlighted: ReadonlySet<Mark> | null;
  mask?: Uint8Array;
  previewing?: boolean;
  solidSelection?: boolean;
  width: number;
  height: number;
  renderer: "svg" | "canvas";
  pixelRatio?: number;
  opacity?: number;
  colors?: GroupColors;
  legendHighlight?: LegendHighlight;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const clipId = useId();
  const maximum = useMemo(() => marks.reduce((max, mark) => Math.max(max, mark.count), 1), [marks]);
  const point = pointStyle(marks.length);
  const clipPadding = point.radius + (plan.mode === "points" ? point.stroke / 2 : 0);
  const ratio = renderer === "canvas" ? canvasRatio(pixelRatio) : 1;
  const paint = useMemo(
    () =>
      renderer === "canvas"
        ? createScatterPainter(marks, geometry, plan, maximum, colors, ratio, solidSelection)
        : null,
    [renderer, marks, geometry, plan, maximum, colors, ratio, solidSelection]
  );
  const last = useRef<{ canvas: HTMLCanvasElement; paint: typeof paint; mask: Uint8Array } | null>(null);
  useEffect(() => {
    if (!paint || !canvas.current) {
      last.current = null;
      return;
    }
    const node = canvas.current;
    const previous = last.current;
    // An empty mask lets us repaint only the affected marks when a selection is added or cleared.
    const current =
      previewing || legendHighlight ? undefined : (mask ?? (highlighted ? undefined : new Uint8Array(marks.length)));
    const changes =
      current && previous?.canvas === node && previous.paint === paint
        ? { previous: previous.mask, current }
        : undefined;
    drawCanvas(
      node,
      width,
      height,
      ratio,
      (ctx, retained) => {
        paint(ctx, mask ?? highlighted, previewing, retained ? changes : undefined, legendHighlight);
      },
      Boolean(changes)
    );
    last.current = current ? { canvas: node, paint, mask: current } : null;
  }, [paint, marks, highlighted, mask, previewing, width, height, ratio, legendHighlight]);
  const svgColors = useMemo(
    () =>
      renderer === "svg" && plan.mode === "density"
        ? { normal: densityScale(maximum), selected: densityScale(maximum, true) }
        : null,
    [renderer, plan.mode, maximum]
  );
  if (renderer === "canvas")
    return (
      <canvas ref={canvas} style={{ position: "absolute", inset: 0, width, height, opacity, pointerEvents: "none" }} />
    );
  const tint = selectionTint(solidSelection ? undefined : colors);
  return (
    <svg width={width} height={height} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      <defs>
        <clipPath id={clipId}>
          <rect
            x={geometry.plot.left - clipPadding}
            y={geometry.plot.top - clipPadding}
            width={geometry.plot.width + clipPadding * 2}
            height={geometry.plot.height + clipPadding * 2}
          />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`} opacity={opacity}>
        {marks.map((mark, i) => {
          const p = geometry.fromAnalytical(mark);
          const selected = mask ? mask[i] : highlighted?.has(mark);
          if (plan.mode === "density" && colors?.size && mark.groups) {
            let start = p.x - geometry.plot.width / plan.columns / 2;
            return (
              <g key={i} opacity={densityOpacity(mark.count, maximum) * (previewing && !selected ? 0.25 : 1)}>
                {mark.groups.map((group, j) => {
                  const cellWidth = ((geometry.plot.width / plan.columns) * Number(group.count)) / mark.count;
                  const left = start;
                  const color = groupColor(group.key, colors);
                  start += cellWidth;
                  return (
                    <rect
                      key={j}
                      x={left}
                      y={p.y - geometry.plot.height / plan.rows / 2}
                      width={cellWidth}
                      height={geometry.plot.height / plan.rows}
                      opacity={groupOpacity(group.key, legendHighlight)}
                      fill={selected ? tint(color) : color}
                    />
                  );
                })}
              </g>
            );
          }
          const color = groupColor(mark.group, colors);
          return svgColors ? (
            <rect
              key={i}
              shapeRendering="crispEdges"
              opacity={previewing && !selected ? 0.25 : 1}
              x={p.x - geometry.plot.width / plan.columns / 2}
              y={p.y - geometry.plot.height / plan.rows / 2}
              width={geometry.plot.width / plan.columns}
              height={geometry.plot.height / plan.rows}
              fill={(selected ? svgColors.selected : svgColors.normal)(mark.count)}
            />
          ) : (
            <circle
              key={i}
              cx={p.x}
              cy={p.y}
              r={point.radius}
              opacity={groupOpacity(mark.group, legendHighlight)}
              fill={selected ? tint(color) : color}
              stroke="#000"
              strokeWidth={point.stroke}
            />
          );
        })}
      </g>
    </svg>
  );
});
