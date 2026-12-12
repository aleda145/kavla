import { line } from "d3";
import { memo, useEffect, useId, useMemo, useRef } from "react";
import { groupColor, type GroupColors } from "./appearance";
import { canvasRatio, drawCanvas } from "./canvas";
import type { Point } from "./selection";
import { barRectangles, type chartGeometry } from "./geometry";
import type { ChartData } from "./chart-data";
import type { Mark } from "./ScatterMarks";

export const SeriesMarks = memo(function SeriesMarks({
  data,
  colors,
  geometry,
  width,
  height,
  renderer,
  pixelRatio = 1,
  highlighted: selected,
  previewing = false,
}: {
  data: ChartData;
  colors: GroupColors;
  geometry: ReturnType<typeof chartGeometry>;
  width: number;
  height: number;
  renderer: "svg" | "canvas";
  pixelRatio?: number;
  highlighted: ReadonlySet<Mark> | null;
  previewing?: boolean;
}) {
  const id = useId(),
    canvas = useRef<HTMLCanvasElement>(null);
  const bars = useMemo(() => barRectangles(data, geometry), [data, geometry]);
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
      let path: Path2D | undefined;
      return {
        marks,
        points,
        line,
        canvasPath: () => (path ??= new Path2D(line)),
        color: groupColor(marks[0].group, colors),
      };
    });
  }, [data, geometry, colors]);
  const symbols = data.marks.length <= 200;
  const lineOpacity = previewing && selected?.size !== data.marks.length ? 0.25 : 1;
  const { frame } = geometry;
  const ratio = renderer === "canvas" ? canvasRatio(pixelRatio) : 1;
  useEffect(() => {
    if (renderer !== "canvas" || !canvas.current) return;
    drawCanvas(canvas.current, width, height, ratio, (ctx) => {
      ctx.beginPath();
      ctx.rect(frame.left, frame.top, frame.width, frame.height);
      ctx.clip();
      for (let i = 0; i < bars.length; i++) {
        const bar = bars[i];
        const active = selected?.has(bar.mark);
        ctx.globalAlpha = previewing && !active ? 0.25 : 1;
        ctx.fillStyle = active ? "#fde047" : barFills[i];
        ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
      }
      for (const run of runs) {
        ctx.globalAlpha = lineOpacity;
        ctx.strokeStyle = run.color;
        ctx.lineWidth = 3.5;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.stroke(run.canvasPath());
        const showAll = symbols || run.marks.length === 1;
        if (!showAll && !selected?.size) continue;
        for (let i = 0; i < run.marks.length; i++) {
          const active = selected?.has(run.marks[i]);
          if (!showAll && !active) continue;
          ctx.globalAlpha = previewing && !active ? 0.25 : 1;
          const p = run.points[i];
          ctx.beginPath();
          ctx.arc(p.x, p.y, 3.5, 0, 2 * Math.PI);
          ctx.fillStyle = active ? "#fde047" : run.color;
          ctx.fill();
          ctx.strokeStyle = "#000";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    });
  }, [renderer, width, height, ratio, frame, bars, barFills, runs, symbols, selected, previewing, lineOpacity]);
  if (renderer === "canvas")
    return <canvas ref={canvas} style={{ position: "absolute", inset: 0, width, height, pointerEvents: "none" }} />;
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
                opacity={previewing && !selected?.has(bar.mark) ? 0.25 : 1}
                fill={selected?.has(bar.mark) ? "#fde047" : barFills[i]}
              />
            ))
          : runs.map((run, i) => (
              <g key={i}>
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
                        fill={selected?.has(mark) ? "#fde047" : run.color}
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
