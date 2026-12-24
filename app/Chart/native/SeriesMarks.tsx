import { line } from "d3";
import { memo, useEffect, useId, useMemo, useRef } from "react";
import { groupColor, groupOpacity, selectionTint, type GroupColors, type LegendHighlight } from "./appearance";
import { canvasRatio, clipCanvas, drawCanvas } from "./canvas";
import type { Point } from "./selection";
import { barRectangles, type chartGeometry } from "./geometry";
import type { ChartData } from "./chart-data";
import type { Mark } from "./ScatterMarks";

function drawSymbols(
  ctx: CanvasRenderingContext2D,
  run: { marks: Mark[]; points: Point[]; color: string; selectedColor: string },
  selected: ReadonlySet<Mark> | null,
  showAll: boolean,
  previewing: boolean,
  opacity: number
) {
  if (!showAll && !selected?.size) return;
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 1.5;
  for (let i = 0; i < run.marks.length; i++) {
    const active = selected?.has(run.marks[i]);
    if (!showAll && !active) continue;
    ctx.globalAlpha = opacity * (previewing && !active ? 0.25 : 1);
    const p = run.points[i];
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3.5, 0, 2 * Math.PI);
    ctx.fillStyle = active ? run.selectedColor : run.color;
    ctx.fill();
    ctx.stroke();
  }
}

export const SeriesMarks = memo(function SeriesMarks({
  data,
  colors,
  legendHighlight,
  geometry,
  width,
  height,
  renderer,
  pixelRatio = 1,
  highlighted: selected,
  previewing = false,
  solidSelection = false,
}: {
  data: ChartData;
  colors: GroupColors;
  legendHighlight?: LegendHighlight;
  geometry: ReturnType<typeof chartGeometry>;
  width: number;
  height: number;
  renderer: "svg" | "canvas";
  pixelRatio?: number;
  highlighted: ReadonlySet<Mark> | null;
  previewing?: boolean;
  solidSelection?: boolean;
}) {
  const id = useId(),
    canvas = useRef<HTMLCanvasElement>(null);
  const bars = useMemo(() => barRectangles(data, geometry), [data, geometry]);
  const tint = useMemo(() => selectionTint(solidSelection ? undefined : colors), [colors, solidSelection]);
  const barFills = useMemo(() => bars.map((bar) => groupColor(bar.mark.group, colors)), [bars, colors]);
  const runs = useMemo(() => {
    if (data.kind === "bar") return [];
    const groups = new Map<string, Mark[]>();
    for (const mark of data.marks) {
      const key = JSON.stringify([mark.colorValue, mark.run]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(mark);
    }
    const stroke = line<Point>()
      .x((p) => p.x)
      .y((p) => p.y);
    return [...groups.values()].map((marks) => {
      const points = marks.map(geometry.fromAnalytical);
      const line = stroke(points) ?? "";
      const color = groupColor(marks[0].group, colors);
      let path: Path2D | undefined;
      return {
        marks,
        points,
        line,
        canvasPath: () => (path ??= new Path2D(line)),
        color,
        selectedColor: tint(color),
      };
    });
  }, [data, geometry, colors, tint]);
  const symbols = data.marks.length <= 200;
  const lineOpacity = previewing && selected?.size !== data.marks.length ? 0.25 : 1;
  const { frame } = geometry;
  const ratio = renderer === "canvas" ? canvasRatio(pixelRatio) : 1;
  // A single continuous line always sits below its selected symbols. Multiple
  // runs need their original interleaving of strokes and symbols.
  const overlay = useRef<HTMLCanvasElement>(null);
  const separateSymbols = !symbols && runs.length === 1;
  const baseSelection = separateSymbols ? null : selected;
  const lastBars = useRef<{ fills: string[]; ratio: number; mask: Uint8Array } | null>(null);
  useEffect(() => {
    if (renderer !== "canvas" || !canvas.current) {
      lastBars.current = null;
      return;
    }
    const previous = lastBars.current;
    const cacheBars = bars.length && baseSelection && !previewing && !legendHighlight;
    const retain = !!cacheBars && previous?.fills === barFills && previous.ratio === ratio;
    const mask = retain ? previous.mask : new Uint8Array(bars.length);
    drawCanvas(
      canvas.current,
      width,
      height,
      ratio,
      (ctx, retained) => {
        let left = -Infinity,
          right = Infinity;
        if (retained && baseSelection) {
          // Adjacent subpixel bars and stacked segments can share pixels.
          left = Infinity;
          right = -Infinity;
          for (let i = 0; i < bars.length; i++) {
            const bar = bars[i];
            const active = Number(baseSelection.has(bar.mark));
            if (mask[i] === active) continue;
            mask[i] = active;
            left = Math.min(left, bar.x);
            right = Math.max(right, bar.x + bar.width);
          }
          if (left > right) return;
          left = Math.floor(left * ratio) / ratio;
          right = Math.ceil(right * ratio) / ratio;
          ctx.clearRect(left, 0, right - left, height);
          clipCanvas(ctx, left, 0, right - left, height);
        }
        clipCanvas(ctx, frame.left, frame.top, frame.width, frame.height);
        for (let i = 0; i < bars.length; i++) {
          const bar = bars[i];
          if (bar.x + bar.width < left || bar.x > right) continue;
          if (!retained) mask[i] = Number(baseSelection?.has(bar.mark) ?? false);
          const active = mask[i];
          ctx.globalAlpha = groupOpacity(bar.mark.group, legendHighlight) * (previewing && !active ? 0.25 : 1);
          ctx.fillStyle = active ? tint(barFills[i]) : barFills[i];
          ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
        }
        for (const run of runs) {
          const opacity = groupOpacity(run.marks[0].group, legendHighlight);
          ctx.globalAlpha = lineOpacity * opacity;
          ctx.strokeStyle = run.color;
          ctx.lineWidth = 3.5;
          ctx.lineJoin = "round";
          ctx.lineCap = "round";
          ctx.stroke(run.canvasPath());
          drawSymbols(ctx, run, baseSelection, symbols || run.marks.length === 1, previewing, opacity);
        }
      },
      retain
    );
    lastBars.current = cacheBars ? { fills: barFills, ratio, mask } : null;
  }, [
    renderer,
    width,
    height,
    ratio,
    frame,
    bars,
    barFills,
    tint,
    runs,
    symbols,
    baseSelection,
    previewing,
    lineOpacity,
    legendHighlight,
  ]);
  useEffect(() => {
    if (!overlay.current || !selected?.size) return;
    drawCanvas(overlay.current, width, height, ratio, (ctx) => {
      clipCanvas(ctx, frame.left, frame.top, frame.width, frame.height);
      drawSymbols(ctx, runs[0], selected, false, previewing, groupOpacity(runs[0].marks[0].group, legendHighlight));
    });
  }, [renderer, width, height, ratio, frame, runs, selected, previewing, legendHighlight]);
  if (renderer === "canvas") {
    const style = { position: "absolute", inset: 0, width, height, pointerEvents: "none" } as const;
    return (
      <>
        <canvas ref={canvas} style={style} />
        {separateSymbols && Boolean(selected?.size) && <canvas ref={overlay} style={style} />}
      </>
    );
  }
  return (
    <svg width={width} height={height} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      <defs>
        <clipPath id={id}>
          <rect x={frame.left} y={frame.top} width={frame.width} height={frame.height} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${id})`}>
        {data.kind === "bar"
          ? bars.map((bar, i) => (
              <rect
                key={i}
                x={bar.x}
                y={bar.y}
                width={bar.width}
                height={bar.height}
                opacity={
                  groupOpacity(bar.mark.group, legendHighlight) * (previewing && !selected?.has(bar.mark) ? 0.25 : 1)
                }
                fill={selected?.has(bar.mark) ? tint(barFills[i]) : barFills[i]}
              />
            ))
          : runs.map((run, i) => (
              <g key={i} opacity={groupOpacity(run.marks[0].group, legendHighlight)}>
                <path
                  d={run.line}
                  fill="none"
                  stroke={run.color}
                  opacity={lineOpacity}
                  strokeWidth={3.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {(symbols || run.marks.length === 1 || Boolean(selected?.size)) &&
                  run.marks.map((mark, j) => {
                    if (!symbols && run.marks.length > 1 && !selected?.has(mark)) return null;
                    const p = run.points[j];
                    return (
                      <circle
                        key={j}
                        opacity={previewing && !selected?.has(mark) ? 0.25 : 1}
                        cx={p.x}
                        cy={p.y}
                        r={3.5}
                        fill={selected?.has(mark) ? run.selectedColor : run.color}
                        stroke="#000"
                        strokeWidth={1.5}
                      />
                    );
                  })}
              </g>
            ))}
      </g>
    </svg>
  );
});
