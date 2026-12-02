import {
  cornerHandles,
  drawingLabelCenter,
  edgeHandles,
  selectionBounds,
  type chartGeometry,
  type SelectionHandle,
} from "./geometry";
import type { ChartSelection, Point, ScatterBounds } from "./selection";
import { memo, useId, type SVGAttributes } from "react";
import { scaleUtc } from "d3";
import type { XKind } from "./chart-data";

type DrawingHandlers = (
  selection: ChartSelection,
  index: number,
  handle?: SelectionHandle
) => SVGAttributes<SVGGraphicsElement>;

export const ScatterAxes = memo(function ScatterAxes({
  geometry,
  width,
  height,
  xLabel,
  yLabel,
  selections,
  debugBounds,
  handlersFor,
  onRename,
  focusedId,
  zoom = 1,
  previewId,
  previewOutlines,
  xKind = "number",
  categories = [],
  showAxes = true,
  geographic = false,
}: {
  geometry: ReturnType<typeof chartGeometry>;
  width: number;
  height: number;
  xLabel: string;
  yLabel: string;
  selections: ChartSelection[];
  debugBounds?: { drawingId: string; boxes: ScatterBounds[] }[];
  handlersFor?: DrawingHandlers;
  onRename?: (drawingId: string, name: string) => void;
  zoom?: number;
  focusedId?: string | null;
  previewId?: string;
  previewOutlines?: ReadonlySet<string>;
  xKind?: XKind;
  showAxes?: boolean;
  geographic?: boolean;
  categories?: { value: number; label: string }[];
}) {
  const clipId = useId();
  const { frame: plot, xScale, yScale } = geometry;
  const focusedIndex = selections.findIndex((selection) => selection.drawingId === focusedId);
  const focused = selections[focusedIndex];
  const bounds = focused && selectionBounds(focused.polygon);
  const nw = bounds && geometry.fromAnalytical({ x: bounds.left, y: bounds.top });
  const se = bounds && geometry.fromAnalytical({ x: bounds.right, y: bounds.bottom });
  const mapFrame = geographic
    ? [
        { x: 0, y: 1 },
        { x: 1, y: 1 },
        { x: 1, y: 0 },
        { x: 0, y: 0 },
      ]
        .map(geometry.fromAnalytical)
        .map(({ x, y }, i) => `${i ? "L" : "M"}${x},${y}`)
        .join("") + "Z"
    : "";
  const bottom = plot.top + plot.height;
  const xTicks = Math.max(2, Math.floor(plot.width / 90));
  const timeScale = scaleUtc().domain(xScale.domain().map((value) => new Date(value)));
  const ticks =
    xKind === "category"
      ? categories.filter((_, i) => i % Math.max(1, Math.ceil(categories.length / xTicks)) === 0).map((c) => c.value)
      : xKind === "time"
        ? timeScale.ticks(xTicks).map(Number)
        : xScale.ticks(xTicks);
  const yTicks = Math.max(2, Math.floor(plot.height / 48));
  const shorten = (label: string, space: number) => {
    const length = Math.max(4, Math.floor(space / 8));
    return label.length > length ? `${label.slice(0, length - 1)}…` : label;
  };
  return (
    <svg
      width={width}
      height={height}
      aria-label={`${yLabel} by ${xLabel}`}
      style={{ position: "absolute", inset: 0, pointerEvents: "none", fontFamily: "Inter, sans-serif", fill: "#000" }}
      onDoubleClick={(event) => {
        if (!onRename || !(event.target instanceof Element)) return;
        const id = event.target.closest("[data-chart-drawing]")?.getAttribute("data-chart-drawing");
        const drawing = selections.find((selection) => selection.drawingId === id);
        if (!drawing) return;
        event.stopPropagation();
        event.preventDefault();
        onRename(drawing.drawingId, drawing.groupName ?? "");
      }}
    >
      <defs>
        <clipPath id={clipId}>
          <rect x={plot.left} y={plot.top} width={plot.width} height={plot.height} />
        </clipPath>
      </defs>
      {selections.map((selection, index) => {
        const { drawingId, polygon, outline } = selection;
        const dragHandlers = handlersFor?.(selection, index);
        const outlinePath = [polygon, ...(selection.holes ?? [])]
          .map((ring) => {
            const path = ring.map((p, i) => {
              const { x, y } = geometry.fromAnalytical(p);
              return `${i ? "L" : "M"}${x},${y}`;
            });
            return path.join(" ") + "Z";
          })
          .join(" ");
        const frame = selection.inverted
          ? mapFrame || `M${plot.left},${plot.top}h${plot.width}v${plot.height}h${-plot.width}Z`
          : "";
        return (
          <path
            key={drawingId}
            data-chart-drawing={drawingId}
            tabIndex={-1}
            {...dragHandlers}
            pointerEvents={onRename ? "all" : undefined}
            clipPath={`url(#${clipId})`}
            d={frame + outlinePath}
            fill="#fde047"
            opacity={previewOutlines && !previewOutlines.has(drawingId) ? 0.15 : 1}
            fillOpacity={previewOutlines ? 0 : previewId === drawingId || focusedId === drawingId ? 0.28 : 0.08}
            fillRule="evenodd"
            stroke={outline?.color ?? "#000"}
            strokeWidth={previewOutlines?.has(drawingId) ? Math.max(3, outline?.width ?? 0) : (outline?.width ?? 2)}
            strokeOpacity={outline?.opacity ?? 1}
            strokeDasharray={
              outline
                ? outline.dash === "dashed"
                  ? `${outline.width * 3} ${outline.width * 2}`
                  : outline.dash === "dotted"
                    ? `0 ${outline.width * 2}`
                    : undefined
                : "5 4"
            }
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {dragHandlers && <title>Drag to move or double-click to edit the label</title>}
          </path>
        );
      })}
      {selections.map((selection, index) => {
        const { drawingId, groupName } = selection;
        if (!groupName) return null;
        const anchor = geometry.fromAnalytical(drawingLabelCenter(selection));
        const drag = handlersFor?.(selection, index);
        return (
          <text
            key={drawingId}
            {...drag}
            data-chart-drawing={drawingId}
            x={anchor.x}
            y={anchor.y}
            clipPath={`url(#${clipId})`}
            textAnchor="middle"
            dominantBaseline="central"
            opacity={previewOutlines && !previewOutlines.has(drawingId) ? 0.2 : 1}
            fontSize={12}
            fontWeight={700}
            stroke="white"
            strokeWidth={3}
            paintOrder="stroke"
            style={{ ...drag?.style, pointerEvents: onRename ? "all" : "none", cursor: onRename ? "text" : undefined }}
            role={onRename ? "button" : undefined}
            aria-label={onRename ? `Rename ${groupName}` : undefined}
            tabIndex={onRename ? 0 : undefined}
            onPointerDown={drag?.onPointerDown ?? ((event) => event.stopPropagation())}
            onPointerUp={drag?.onPointerUp ?? ((event) => event.stopPropagation())}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (onRename && (event.key === "Enter" || event.key === " ")) {
                event.stopPropagation();
                event.preventDefault();
                onRename(drawingId, groupName);
              } else drag?.onKeyDown?.(event);
            }}
          >
            {groupName}
          </text>
        );
      })}
      {showAxes && (
        <g>
          <path
            d={`M${plot.left},${plot.top}V${bottom}H${plot.left + plot.width}`}
            fill="none"
            stroke="#000"
            strokeWidth={3}
            strokeLinejoin="round"
          />
          {ticks.map((t) => {
            const label =
              xKind === "category"
                ? shorten(categories.find((c) => c.value === t)?.label ?? "", plot.width / xTicks)
                : xKind === "time"
                  ? timeScale.tickFormat(xTicks)(new Date(t))
                  : xScale.tickFormat(xTicks, "~s")(t);
            if (!label) return null;
            return (
              <g key={t}>
                <path d={`M${xScale(t)},${bottom}v5`} stroke="#000" strokeWidth={2} />
                <text x={xScale(t)} y={bottom + 19} textAnchor="middle" fontSize={11} fontWeight={700}>
                  {label}
                </text>
              </g>
            );
          })}
          {yScale.ticks(yTicks).map((t) => {
            const label = yScale.tickFormat(yTicks, "~s")(t);
            if (!label) return null;
            return (
              <g key={t}>
                <path d={`M${plot.left - 5},${yScale(t)}h5`} stroke="#000" strokeWidth={2} />
                <text
                  x={plot.left - 9}
                  y={yScale(t)}
                  dominantBaseline="middle"
                  textAnchor="end"
                  fontSize={11}
                  fontWeight={700}
                >
                  {label}
                </text>
              </g>
            );
          })}
          <text x={plot.left + plot.width / 2} y={height - 5} fontSize={12} fontWeight={800} textAnchor="middle">
            <title>{xLabel}</title>
            {shorten(xLabel, plot.width)}
          </text>
          <text
            transform={`translate(14,${plot.top + plot.height / 2}) rotate(-90)`}
            fontSize={12}
            fontWeight={800}
            textAnchor="middle"
          >
            <title>{yLabel}</title>
            {shorten(yLabel, plot.height)}
          </text>
        </g>
      )}
      {debugBounds?.map(({ drawingId, boxes }) => (
        <path
          key={drawingId}
          aria-label="Scatter query bounds"
          clipPath={`url(#${clipId})`}
          pointerEvents="none"
          fill="none"
          stroke="#0d9488"
          strokeWidth={2 / zoom}
          opacity={previewOutlines && !previewOutlines.has(drawingId) ? 0.2 : 1}
          d={boxes
            .map(([xmin, xmax, ymin, ymax]) => {
              const x1 = xScale(xmin),
                x2 = xScale(xmax);
              const y1 = yScale(ymin),
                y2 = yScale(ymax);
              if (x1 === x2 && y1 === y2) {
                const arm = 4 / zoom;
                return `M${x1 - arm},${y1}H${x1 + arm}M${x1},${y1 - arm}V${y1 + arm}`;
              }
              if (x1 === x2 || y1 === y2) return `M${x1},${y1}L${x2},${y2}`;
              return `M${x1},${y1}H${x2}V${y2}H${x1}Z`;
            })
            .join(" ")}
        />
      ))}
      {geographic && focused && handlersFor && bounds && (
        <g opacity={previewOutlines ? 0.15 : 1} clipPath={`url(#${clipId})`} data-chart-drawing={focused.drawingId}>
          {cornerHandles.map((corner, i) => {
            const edge = edgeHandles[i];
            const at = (c: typeof corner) =>
              geometry.fromAnalytical({
                x: c.endsWith("w") ? bounds.left : bounds.right,
                y: c.startsWith("n") ? bounds.top : bounds.bottom,
              });
            const a = at(corner);
            const b = at(cornerHandles[(i + 1) % 4]);
            const edgeHandlers = handlersFor(focused, focusedIndex, edge);
            const center = geometry.fromAnalytical({
              x: (bounds.left + bounds.right) / 2,
              y: (bounds.top + bounds.bottom) / 2,
            });
            const distance = Math.max(1, Math.hypot(a.x - center.x, a.y - center.y));
            return (
              <g key={corner}>
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#4285f4" strokeWidth={1 / zoom} />
                <line
                  {...edgeHandlers}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke="transparent"
                  strokeWidth={8 / zoom}
                  style={{ ...edgeHandlers.style, pointerEvents: "stroke" }}
                />
                <circle
                  {...handlersFor(focused, focusedIndex, `rotate-${corner}`)}
                  cx={a.x + (((a.x - center.x) / distance) * 10) / zoom}
                  cy={a.y + (((a.y - center.y) / distance) * 10) / zoom}
                  r={6 / zoom}
                  fill="transparent"
                />
                <rect
                  {...handlersFor(focused, focusedIndex, corner)}
                  className="tl-corner-handle"
                  x={a.x - 4 / zoom}
                  y={a.y - 4 / zoom}
                  width={8 / zoom}
                  height={8 / zoom}
                />
              </g>
            );
          })}
        </g>
      )}
      {!geographic && focused && handlersFor && nw && se && nw.x <= se.x && nw.y <= se.y && (
        <g opacity={previewOutlines ? 0.15 : 1}>
          <DrawingHandles
            drawing={focused}
            index={focusedIndex}
            handlersFor={handlersFor}
            nw={nw}
            se={se}
            width={width}
            height={height}
            zoom={zoom}
          />
        </g>
      )}
    </svg>
  );
});

function DrawingHandles({
  drawing,
  index,
  handlersFor,
  nw,
  se,
  width,
  height,
  zoom,
}: {
  drawing: ChartSelection;
  index: number;
  handlersFor: DrawingHandlers;
  nw: Point;
  se: Point;
  width: number;
  height: number;
  zoom: number;
}) {
  const boxWidth = se.x - nw.x;
  const boxHeight = se.y - nw.y;
  const square = Math.min(8 / zoom, boxWidth / 2, boxHeight / 2);
  const cornerHit = 7 / zoom;
  const rotateHit = 18 / zoom;
  // Leave the middle of a small drawing available for moving it.
  const insideX = Math.min(cornerHit, boxWidth / 4);
  const insideY = Math.min(cornerHit, boxHeight / 4);
  return (
    <g data-chart-drawing={drawing.drawingId}>
      <rect className="tl-selection__fg__outline" x={nw.x} y={nw.y} width={boxWidth} height={boxHeight} />
      {edgeHandles.map((edge) => {
        const horizontal = edge === "n" || edge === "s";
        const edgeX = Math.min(4.5 / zoom, insideX);
        const edgeY = Math.min(4.5 / zoom, insideY);
        return (
          <rect
            key={edge}
            {...handlersFor(drawing, index, edge)}
            data-resize-handle={edge}
            x={horizontal ? nw.x + insideX : (edge === "w" ? nw.x : se.x) - edgeX}
            y={horizontal ? (edge === "n" ? nw.y : se.y) - edgeY : nw.y + insideY}
            width={horizontal ? boxWidth - 2 * insideX : 2 * edgeX}
            height={horizontal ? 2 * edgeY : boxHeight - 2 * insideY}
            fill="transparent"
          >
            <title>Drag the edge to resize</title>
          </rect>
        );
      })}
      {cornerHandles.map((corner) => {
        const west = corner.endsWith("w");
        const north = corner.startsWith("n");
        const cx = west ? nw.x : se.x;
        const cy = north ? nw.y : se.y;
        // Even at the chart boundary, reserve some space outside the square for rotation.
        const outsideX = Math.min(cornerHit, (west ? cx : width - cx) / 2);
        const outsideY = Math.min(cornerHit, (north ? cy : height - cy) / 2);
        return (
          <g key={corner}>
            <rect
              {...handlersFor(drawing, index, `rotate-${corner}`)}
              data-rotate-handle={corner}
              x={west ? cx - rotateHit : cx}
              y={north ? cy - rotateHit : cy}
              width={rotateHit}
              height={rotateHit}
              fill="transparent"
            >
              <title>Drag outside the corner to rotate. Hold Shift for 15° steps.</title>
            </rect>
            <rect className="tl-corner-handle" x={cx - square / 2} y={cy - square / 2} width={square} height={square} />
            <rect
              {...handlersFor(drawing, index, corner)}
              data-resize-handle={corner}
              x={cx - (west ? outsideX : insideX)}
              y={cy - (north ? outsideY : insideY)}
              width={outsideX + insideX}
              height={outsideY + insideY}
              fill="transparent"
            >
              <title>Drag the corner to resize, or use the arrow keys</title>
            </rect>
          </g>
        );
      })}
    </g>
  );
}
