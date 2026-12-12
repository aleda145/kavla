import { group, quadtree } from "d3";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useValue, type Editor, type TLShapeId } from "tldraw";
import { pointStyle, groupColor, groupLabel, type GroupColors } from "./appearance";
import { barRectangles, type selectionBounds, type chartGeometry } from "./geometry";
import type { ScatterPlan } from "./planner";
import type { Mark } from "./ScatterMarks";
import type { Point } from "./selection";
import { tooltipPosition } from "./tooltip-position";
import type { ChartData } from "./chart-data";

const formatRange = (value: number) =>
  Number(value.toPrecision(12)).toLocaleString(undefined, { maximumSignificantDigits: 12 });

export const ScatterTooltip = memo(function ScatterTooltip({
  editor,
  shapeId,
  marks,
  geometry,
  plan,
  width,
  height,
  plotOffset,
  avoid,
  xLabel,
  yLabel,
  data,
  colors,
  children,
}: {
  editor: Editor;
  shapeId: TLShapeId;
  marks: Mark[];
  geometry: ReturnType<typeof chartGeometry>;
  plan: ScatterPlan;
  width: number;
  height: number;
  plotOffset: Point;
  avoid?: ReturnType<typeof selectionBounds>;
  xLabel: string;
  yLabel: string;
  data?: ChartData;
  colors: GroupColors;
  children?: ReactNode;
}) {
  // Keep tracking empty plot space too. Zooming can move a mark under a stationary pointer.
  const [tracking, setTracking] = useState(false);
  const view = useValue(
    "scatter hover view",
    () => {
      if (!tracking || !editor.isIn("select.idle") || !editor.getShape(shapeId)) return null;
      return [editor.getCamera(), editor.getViewportScreenBounds(), editor.getShapePageTransform(shapeId)];
    },
    [editor, shapeId, tracking]
  );
  // Points use a spatial index; density bins have a direct grid lookup. Neither
  // renderer needs DOM hit testing or a query on each pointer movement.
  const index = useMemo(() => {
    if (data?.kind === "bar") return { points: null, bins: null };
    if (plan.mode === "points") {
      const points = quadtree<Mark>()
        .x((mark) => geometry.fromAnalytical(mark).x)
        .y((mark) => geometry.fromAnalytical(mark).y)
        .addAll(marks);
      return { points, bins: null };
    }
    const bins = new Map(
      marks.map((mark) => [Math.floor(mark.y * plan.rows) * plan.columns + Math.floor(mark.x * plan.columns), mark])
    );
    return { points: null, bins };
  }, [marks, geometry, plan, data?.kind]);
  const slots = data?.kind === "bar" ? data.x.domain[1] - data.x.domain[0] : 0;
  const barsBySlot = useMemo(
    () => group(data ? barRectangles(data, geometry) : [], (bar) => Math.floor(bar.mark.x * slots)),
    [data, geometry, slots]
  );
  const [mark, setMark] = useState<Mark | null>(null);
  const lastPointer = useRef<Point | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [cardSize, setCardSize] = useState({ width: 220, height: 140 });
  useLayoutEffect(() => {
    const card = tooltipRef.current;
    if (!mark || !card) return;
    const measure = () => {
      const width = card.offsetWidth,
        height = card.offsetHeight;
      setCardSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, [mark, xLabel, yLabel]);

  const findMark = useCallback(
    (pointer: Point | null) => {
      if (!pointer || !editor.isIn("select.idle") || !editor.getShape(shapeId)) return null;
      const local = editor.getPointInShapeSpace(shapeId, editor.screenToPage(pointer));
      const point = { x: local.x - plotOffset.x, y: local.y - plotOffset.y };
      const analytical = geometry.toAnalytical(point);
      let next: Mark | undefined;
      if (data?.kind === "bar") {
        next = barsBySlot
          .get(Math.floor(analytical.x * slots))
          ?.find(
            (bar) =>
              point.x >= bar.x && point.x <= bar.x + bar.width && point.y >= bar.y && point.y <= bar.y + bar.height
          )?.mark;
      } else if (plan.mode === "density") {
        if (analytical.x >= 0 && analytical.x <= 1 && analytical.y >= 0 && analytical.y <= 1) {
          const column = Math.min(plan.columns - 1, Math.floor(analytical.x * plan.columns));
          const row = Math.min(plan.rows - 1, Math.floor(analytical.y * plan.rows));
          next = index.bins?.get(row * plan.columns + column);
        }
      } else {
        const radius = Math.max(pointStyle(marks.length).radius + 2, 6 / editor.getZoomLevel());
        next = index.points?.find(point.x, point.y, radius);
      }
      return next ?? null;
    },
    [editor, shapeId, plotOffset.x, plotOffset.y, geometry, data, barsBySlot, slots, plan, index, marks]
  );

  useLayoutEffect(() => {
    setMark(findMark(lastPointer.current));
  }, [findMark, view]);

  function clearHover() {
    lastPointer.current = null;
    setTracking(false);
    setMark(null);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (event.buttons !== 0 || event.pointerType === "touch") return clearHover();
    const pointer = { x: event.clientX, y: event.clientY };
    if (!lastPointer.current) setTracking(true);
    lastPointer.current = pointer;
    setMark(findMark(pointer));
  }

  const hoveredBar = mark && barsBySlot.get(Math.floor(mark.x * slots))?.find((bar) => bar.mark === mark);
  const anchor = mark ? geometry.fromAnalytical(mark) : { x: 0, y: 0 };
  const doc = editor.getContainer().ownerDocument;
  let position;
  if (mark) {
    const transform = editor.getShapePageTransform(shapeId);
    const toScreen = (p: Point) =>
      editor.pageToScreen(transform.applyToPoint({ x: p.x + plotOffset.x, y: p.y + plotOffset.y }));
    let avoidScreen;
    if (avoid) {
      const corners = [avoid.left, avoid.right].flatMap((x) =>
        [avoid.top, avoid.bottom].map((y) => toScreen(geometry.fromAnalytical({ x, y })))
      );
      avoidScreen = {
        left: Math.min(...corners.map((p) => p.x)),
        right: Math.max(...corners.map((p) => p.x)),
        top: Math.min(...corners.map((p) => p.y)),
        bottom: Math.max(...corners.map((p) => p.y)),
      };
    }
    position = tooltipPosition(
      toScreen(anchor),
      cardSize,
      {
        width: doc.documentElement.clientWidth,
        height: doc.documentElement.clientHeight,
      },
      avoidScreen
    );
  }
  const column = mark ? Math.floor(mark.x * plan.columns) : 0;
  const row = mark ? Math.floor(mark.y * plan.rows) : 0;
  const low = geometry.unproject(geometry.fromAnalytical({ x: column / plan.columns, y: row / plan.rows }));
  const high = geometry.unproject(
    geometry.fromAnalytical({ x: (column + 1) / plan.columns, y: (row + 1) / plan.rows })
  );
  const value = mark ? geometry.unproject(anchor) : null;
  return (
    <div
      style={{ position: "absolute", inset: 0 }}
      onPointerMoveCapture={move}
      onPointerUpCapture={move}
      onPointerLeave={clearHover}
      onPointerDownCapture={clearHover}
      onPointerCancel={clearHover}
    >
      {children}
      {mark && (
        <>
          <svg
            width={width}
            height={height}
            aria-hidden="true"
            style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
          >
            {hoveredBar ? (
              <rect
                x={hoveredBar.x}
                y={hoveredBar.y}
                width={hoveredBar.width}
                height={hoveredBar.height}
                fill="none"
                stroke="#000"
                strokeWidth={2}
              />
            ) : plan.mode === "density" ? (
              <rect
                x={anchor.x - geometry.plot.width / plan.columns / 2}
                y={anchor.y - geometry.plot.height / plan.rows / 2}
                width={geometry.plot.width / plan.columns}
                height={geometry.plot.height / plan.rows}
                fill="none"
                stroke="#000"
                strokeWidth={2}
              />
            ) : (
              <circle
                cx={anchor.x}
                cy={anchor.y}
                r={pointStyle(marks.length).radius + 3}
                fill="none"
                stroke="#000"
                strokeWidth={1.5}
              />
            )}
          </svg>
          {createPortal(
            <div ref={tooltipRef} role="tooltip" className="kavla-scatter__tooltip" style={position}>
              <strong>
                {plan.mode === "density"
                  ? `${mark.count.toLocaleString()} ${mark.count === 1 ? "row" : "rows"} in bin`
                  : data?.kind === "bar"
                    ? `Bar · ${mark.count.toLocaleString()} ${mark.count === 1 ? "row" : "rows"}`
                    : "Point"}
              </strong>
              <dl>
                <dt title={xLabel}>{xLabel}</dt>
                <dd>
                  {plan.mode === "density"
                    ? data?.xKind === "time"
                      ? `${new Date(low.x).toISOString()} – ${new Date(high.x).toISOString()}`
                      : data?.xKind === "category"
                        ? data.categories
                            .filter((c) => c.value >= low.x && c.value <= high.x)
                            .map((c) => c.label)
                            .join(", ") || "Category bin"
                        : `${formatRange(low.x)} – ${formatRange(high.x)}`
                    : mark.xValue === null
                      ? "(null)"
                      : (mark.xValue ?? formatRange(value!.x))}
                </dd>
                <dt title={yLabel}>{yLabel}</dt>
                <dd>
                  {plan.mode === "density"
                    ? `${formatRange(low.y)} – ${formatRange(high.y)}`
                    : (mark.yValue ?? formatRange(value!.y))}
                </dd>
              </dl>
              {data?.groups.length && plan.mode === "points" ? (
                <p>
                  <i className="kavla-chart__swatch" style={{ background: groupColor(mark.group, colors) }} />
                  {groupLabel(mark.colorValue)}
                </p>
              ) : null}
              {mark.groups && (
                <div className="kavla-chart__tooltip-groups">
                  {mark.groups.slice(0, 5).map((group) => (
                    <p key={JSON.stringify(group.key) ?? "other"}>
                      <i className="kavla-chart__swatch" style={{ background: groupColor(group.key, colors) }} />
                      {groupLabel(group.key)}: {Number(group.count).toLocaleString()}
                    </p>
                  ))}
                  {mark.groups.length > 5 && <p>+{mark.groups.length - 5} more groups</p>}
                </div>
              )}
              {plan.mode === "density" && <p>Axis ranges · approximate bounds</p>}
            </div>,
            doc.fullscreenElement ?? doc.body
          )}
        </>
      )}
    </div>
  );
});
