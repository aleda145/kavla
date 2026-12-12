import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { atom, react, type Editor, type TLShapeId } from "tldraw";
import { ScatterMarks, type Mark } from "./ScatterMarks";
import { ScatterTooltip } from "./ScatterTooltip";
import { SeriesMarks } from "./SeriesMarks";
import { chartYLabel, type ChartData } from "./chart-data";
import type { GroupColors } from "./appearance";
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
  highlighted: ReadonlySet<Mark> | null;
  mask?: Uint8Array;
  previewing: boolean;
  visible: boolean;
  editing: boolean;
  enableHover: boolean;
  plotOffset: Point;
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
  highlighted,
  mask,
  previewing,
  visible,
  editing,
  enableHover,
  plotOffset,
  avoid,
  children,
}: Props) {
  const [pointer] = useState(() => atom<Point | null>("chart hover pointer", null));
  const [hoverActive, setHoverActive] = useState(false);
  const hoverTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canHover = visible && enableHover;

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

  const marksProps = { geometry, width, height, renderer, colors, highlighted, previewing, pixelRatio: zoom };
  return (
    <div
      style={{ position: "absolute", inset: 0 }}
      onPointerMoveCapture={move}
      onPointerUpCapture={move}
      onPointerLeave={clearHover}
      onPointerDownCapture={clearHover}
      onPointerCancel={clearHover}
    >
      {data.kind === "scatter" ? (
        <ScatterMarks {...marksProps} marks={data.marks} plan={data.plan} mask={mask} />
      ) : (
        <SeriesMarks {...marksProps} data={data} />
      )}
      {children}
      {canHover && hoverActive && (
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
