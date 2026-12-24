import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
  type SVGAttributes,
} from "react";
import { atom, react, useValue, type Editor, type TLShapeId } from "tldraw";
import { rightDragPanTargets } from "../../client/canvas/enableRightClickDragPan";
import { useTldrawScrollArea } from "../../DataSource/useTldrawScrollArea";
import { TldrawScrollAreaIndicator } from "../../DataSource/TldrawScrollAreaIndicator";
import { chartZoom, zoomBy, type ChartZoom } from "./chart-zoom";
import { ScatterMarks, type Mark } from "./ScatterMarks";
import { ScatterTooltip } from "./ScatterTooltip";
import { SeriesMarks } from "./SeriesMarks";
import { chartYLabel, type ChartData } from "./chart-data";
import type { GroupColors, LegendHighlight } from "./appearance";
import type { chartGeometry, selectionBounds } from "./geometry";
import type { Point } from "./selection";

type Props = {
  editor: Editor;
  shapeId: TLShapeId;
  data: ChartData;
  geometry: ReturnType<typeof chartGeometry>;
  width: number;
  height: number;
  renderer: "canvas" | "svg";
  colors: GroupColors;
  legendHighlight?: LegendHighlight;
  highlighted: ReadonlySet<Mark> | null;
  mask?: Uint8Array;
  previewing: boolean;
  visible: boolean;
  editing: boolean;
  enableHover: boolean;
  plotOffset: Point;
  view: ChartZoom;
  onZoom?: (view: ChartZoom, gesture: "wheel" | "pan") => void;
  draggingDrawing: boolean;
  rectangle?: SVGAttributes<SVGGraphicsElement>;
  avoid?: ReturnType<typeof selectionBounds>;
  children: ReactNode;
};

// Keep the same marks and drawing targets mounted. Only a pointer over the plot
// needs a spatial index, and the first move must reach the newly mounted tooltip.
export function LazyChartPlot({
  editor,
  shapeId,
  data,
  geometry,
  width,
  height,
  renderer,
  colors,
  legendHighlight,
  highlighted,
  mask,
  previewing,
  visible,
  editing,
  enableHover,
  plotOffset,
  view,
  onZoom,
  draggingDrawing,
  rectangle,
  avoid,
  children,
}: Props) {
  const [pointer] = useState(() => atom<Point | null>("chart hover pointer", null));
  const [hoverActive, setHoverActive] = useState(false);
  const hoverTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canZoom = visible && !!onZoom;
  const pan = useRef<{ start: Point; view: ChartZoom; pointerId: number } | null>(null);
  const [panning, setPanning] = useState(false);
  function pagePoint(event: { clientX: number; clientY: number }) {
    return editor.screenToPage({ x: event.clientX, y: event.clientY });
  }
  // Loose strokes are hit-tested by tldraw even when the plot is the DOM target.
  function hitOtherShape(page: Point) {
    const hit = editor.getShapeAtPoint(page, {
      renderingOnly: true,
      margin: editor.options.hitTestMargin / editor.getZoomLevel(),
    });
    return hit && hit.id !== shapeId;
  }
  function position(point: Point) {
    const local = editor.getPointInShapeSpace(shapeId, point);
    return geometry.toAnalytical({ x: local.x - plotOffset.x, y: local.y - plotOffset.y });
  }
  const inside = ({ x, y }: Point) => x >= 0 && x <= 1 && y >= 0 && y <= 1;
  const scroll = useTldrawScrollArea({
    requireScrollable: false,
    handleWheel(event) {
      if (
        !canZoom ||
        !onZoom ||
        draggingDrawing ||
        pan.current ||
        event.ctrlKey ||
        event.metaKey ||
        !event.deltaY ||
        event.buttons ||
        editor.inputs.isPanning ||
        editor.inputs.isPointing
      )
        return false;
      const point = position(pagePoint(event));
      if (!inside(point)) return false;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
      const delta = Math.min(300, Math.max(-300, event.deltaY * unit));
      const next = zoomBy(view, Math.exp(-delta * 0.003), data.kind === "line", point);
      if (next !== view) onZoom(next, "wheel");
      return true;
    },
  });
  const canHover = visible && enableHover && !panning;
  const plot = useRef<HTMLDivElement | null>(null);
  const { ref: scrollRef } = scroll;
  const setPlotRef = useCallback(
    (node: HTMLDivElement | null) => {
      plot.current = node;
      scrollRef(canZoom ? node : null);
    },
    [canZoom, scrollRef]
  );

  const canPan = canZoom && view.k > 1 && !draggingDrawing;
  const showPanCursor = useValue("chart pan cursor", () => canPan && editor.getCurrentToolId() === "select", [
    editor,
    canPan,
  ]);
  function startPan(event: globalThis.PointerEvent) {
    if (!canPan || pan.current || !event.isPrimary) return false;
    const page = pagePoint(event);
    const start = position(page);
    if (!inside(start) || (event.button === 0 && hitOtherShape(page))) return false;
    pan.current = { start, view, pointerId: event.pointerId };
    setPanning(true);
    return true;
  }

  const startRightPan = useEffectEvent(startPan);
  useLayoutEffect(() => {
    const node = plot.current;
    if (!node || !canPan) return;
    rightDragPanTargets.set(node, (event) => (startRightPan(event) ? node : null));
    return () => {
      rightDragPanTargets.delete(node);
    };
  }, [canPan]);

  useEffect(() => {
    if (!canHover) {
      pointer.set(null);
      setHoverActive(false);
    }
    return () => {
      if (hoverTimeout.current !== null) clearTimeout(hoverTimeout.current);
    };
  }, [canHover, pointer]);

  function clearHover() {
    if (!pointer.get()) return;
    pointer.set(null);
    // Hide immediately, but let a quick re-entry reuse the index.
    hoverTimeout.current = setTimeout(() => setHoverActive(false), 350);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (
      !canHover ||
      event.buttons !== 0 ||
      event.pointerType === "touch" ||
      editor.inputs.isPanning ||
      !editor.isIn("select.idle")
    )
      return clearHover();
    if (!pointer.get()) {
      if (hoverTimeout.current !== null) clearTimeout(hoverTimeout.current);
      setHoverActive(true);
    }
    pointer.set({ x: event.clientX, y: event.clientY });
  }

  // Idle canvases keep their device-resolution bitmap without following camera zoom.
  const active = visible && (hoverActive || editing || previewing);
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    if (!active || renderer !== "canvas") {
      setZoom(1);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const stop = react("settled chart zoom", () => {
      const next = Math.max(1, editor.getZoomLevel());
      clearTimeout(timer);
      timer = setTimeout(() => setZoom(next), 150);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [editor, active, renderer]);

  const marksProps = {
    geometry,
    width,
    height,
    renderer,
    colors,
    legendHighlight,
    highlighted,
    previewing,
    pixelRatio: zoom,
  };
  return (
    <div
      ref={setPlotRef}
      style={{
        position: "absolute",
        inset: 0,
        cursor: showPanCursor ? (panning ? "grabbing" : "grab") : undefined,
      }}
      onPointerDown={(event) => {
        if (
          (rectangle && !event.altKey && event.pointerType !== "touch") ||
          event.button !== 0 ||
          editor.inputs.isPanning ||
          !editor.isIn("select.idle") ||
          !startPan(event.nativeEvent)
        )
          return;
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!onZoom || event.pointerId !== pan.current?.pointerId) return;
        event.stopPropagation();
        const { start, view } = pan.current;
        const point = position(pagePoint(event));
        const x = view.x + (start.x - point.x) / view.k;
        const y = view.y + (start.y - point.y) / view.k;
        onZoom(chartZoom(x, y, view.k, data.kind === "line"), "pan");
      }}
      onPointerUp={(event) => {
        if (event.pointerId === pan.current?.pointerId) event.stopPropagation();
      }}
      onLostPointerCapture={(event) => {
        if (event.pointerId !== pan.current?.pointerId) return;
        pan.current = null;
        setPanning(false);
      }}
      onPointerMoveCapture={move}
      onPointerUpCapture={move}
      onPointerLeave={clearHover}
      onPointerDownCapture={clearHover}
      onPointerCancel={clearHover}
    >
      {!panning && !draggingDrawing && <TldrawScrollAreaIndicator indicator={scroll.indicator} action="Zoom" />}
      {data.kind === "scatter" ? (
        <ScatterMarks {...marksProps} marks={data.marks} plan={data.plan} mask={mask} />
      ) : (
        <SeriesMarks {...marksProps} data={data} />
      )}
      {rectangle && !panning && (
        <svg width={width} height={height} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
          <rect
            {...rectangle}
            x={geometry.plot.left}
            y={geometry.plot.top}
            width={geometry.plot.width}
            height={geometry.plot.height}
            fill="transparent"
            style={{ pointerEvents: "all", cursor: "crosshair" }}
            onPointerDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.pointerType === "touch") return;
              if (!editor.isIn("select.idle") || hitOtherShape(pagePoint(event))) return;
              rectangle.onPointerDown?.(event);
            }}
          />
        </svg>
      )}
      {children}
      {canHover && hoverActive && !scroll.indicator.isVisible && (
        <ScatterTooltip
          pointer={pointer}
          editor={editor}
          shapeId={shapeId}
          geometry={geometry}
          width={width}
          height={height}
          avoid={avoid}
          plotOffset={plotOffset}
          xLabel={data.x.field}
          yLabel={chartYLabel(data)}
          data={data}
          colors={colors}
        />
      )}
    </div>
  );
}
