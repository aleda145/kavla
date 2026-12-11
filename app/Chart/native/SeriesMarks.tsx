import { line } from "d3";
import { memo, useEffect, useId, useMemo, useRef } from "react";
import { groupColor, type GroupColors } from "./appearance";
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
  const runs = useMemo(() => {
    if (data.kind === "bar") return [];
    const groups = new Map<string, Mark[]>();
    for (const mark of data.marks) {
      const key = JSON.stringify([mark.colorValue, mark.run]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(mark);
    }
    const stroke = line<Mark>()
      .x((p) => geometry.fromAnalytical(p).x)
      .y((p) => geometry.fromAnalytical(p).y);
    return [...groups.values()].map((marks) => ({
      marks,
      line: stroke(marks) ?? "",
      color: groupColor(marks[0].group, colors),
    }));
  }, [data, geometry, colors]);
  const symbols = data.marks.length <= 200;
  const lineOpacity = previewing && selected?.size !== data.marks.length ? 0.25 : 1;
  const { frame } = geometry;
  useEffect(() => {
    if (renderer !== "canvas" || !canvas.current) return;
    const ratio = Math.min(4, (window.devicePixelRatio || 1) * Math.max(1, pixelRatio));
    canvas.current.width = Math.ceil(width * ratio);
    canvas.current.height = Math.ceil(height * ratio);
    const ctx = canvas.current.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D is unavailable.");
    ctx.scale(ratio, ratio);
    ctx.beginPath();
    ctx.rect(frame.left, frame.top, frame.width, frame.height);
    ctx.clip();
    if (data.kind === "bar") {
      for (const bar of bars) {
        ctx.globalAlpha = previewing && !selected?.has(bar.mark) ? 0.25 : 1;
        ctx.fillStyle = selected?.has(bar.mark) ? "#fde047" : groupColor(bar.mark.group, colors);
        ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
      }
      return;
    }
    for (const run of runs) {
      ctx.globalAlpha = lineOpacity;
      ctx.strokeStyle = run.color;
      ctx.lineWidth = 3.5;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke(new Path2D(run.line));
      if (!symbols && run.marks.length > 1 && !selected?.size) continue;
      for (const mark of run.marks) {
        if (!symbols && run.marks.length > 1 && !selected?.has(mark)) continue;
        ctx.globalAlpha = previewing && !selected?.has(mark) ? 0.25 : 1;
        const p = geometry.fromAnalytical(mark);
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.5, 0, 2 * Math.PI);
        ctx.fillStyle = selected?.has(mark) ? "#fde047" : run.color;
        ctx.fill();
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
  }, [
    renderer,
    width,
    height,
    pixelRatio,
    geometry,
    frame,
    data,
    colors,
    bars,
    runs,
    symbols,
    selected,
    previewing,
    lineOpacity,
  ]);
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
                fill={selected?.has(bar.mark) ? "#fde047" : groupColor(bar.mark.group, colors)}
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
                    const p = geometry.fromAnalytical(mark);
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
