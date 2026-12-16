import { useLayoutEffect, useState, type PointerEvent, type SVGAttributes } from "react";
import { getCursor, type Editor, type TLCursorType } from "tldraw";
import type { ChartZoom } from "./chart-zoom";
import { createPlotDrag, type DragCommit, type DragFrame, type DragMove, type DragStart } from "./viz-drag";
import type { VizPlot, VizSession } from "./viz-session";
import {
  resizeSelection,
  rotateSelection,
  rotationCenter,
  transformSelection,
  translateSelection,
  type chartGeometry,
  type ResizeHandle,
  type RotationHandle,
  type SelectionHandle,
} from "./geometry";
import { selectsPoint, type ChartSelection, type Point } from "./selection";

type Geometry = ReturnType<typeof chartGeometry>;
type DrawingEvent = PointerEvent<SVGGraphicsElement>;

export type DrawingDragProfile = {
  action: "create" | "move" | "resize" | "rotate";
  pointerUpdates: number;
  samples: number[];
  releasedAt?: number;
};

const cursors = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  "rotate-nw": "nwse-rotate",
  "rotate-ne": "nesw-rotate",
  "rotate-se": "senw-rotate",
  "rotate-sw": "swne-rotate",
} satisfies Record<SelectionHandle, TLCursorType>;

function isRotationHandle(handle?: SelectionHandle): handle is RotationHandle {
  return handle?.startsWith("rotate-") === true;
}

function plotPoint(event: DrawingEvent, geometry: Geometry): Point {
  const transform = event.currentTarget.getScreenCTM()!;
  const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  return geometry.toAnalytical(local);
}

type DragPlot = {
  viz: VizSession;
  full: VizPlot;
  view: ChartZoom;
  detail: { data: VizPlot; view: ChartZoom } | null;
  width: number;
  height: number;
  color: string | null;
};

// Keep one request in flight. A release always replaces the queued move
// and uses its own pointer coordinates, even if no preview has completed.
function dragQueue(
  plot: DragPlot,
  chartId: string,
  fixed: ChartSelection[],
  profile: DrawingDragProfile | undefined,
  display: (frame: DragFrame) => void,
  finish: (result: DragCommit) => void,
  fail: (error: unknown) => void
) {
  const { viz, full, view, detail, width, height, color } = plot;
  const start: DragStart = {
    plotId: full.plotId,
    view,
    width,
    height,
    color,
    fixed,
    debug: Boolean(profile),
    detail: detail ? { plotId: detail.data.plotId, view: detail.view } : undefined,
  };
  const controller = new AbortController();
  const { signal } = controller;
  let id: number | undefined;
  let local: ReturnType<typeof createPlotDrag> | undefined;
  let pending: DragMove | undefined;
  let running = false;
  let released = false;

  async function drain() {
    running = true;
    try {
      while (pending && !signal.aborted) {
        const move = pending;
        pending = undefined;
        const before = profile ? performance.now() : 0;
        const reply = local ? undefined : await viz.drag({ kind: "drag", chartId, start: id ?? start, move }, signal);
        if (signal.aborted) return;
        // A replaced worker or a newer refinement may have dropped the slot.
        // Fall back to the exact snapshot the pointer grabbed.
        let result: DragFrame | DragCommit;
        if (reply) {
          id = reply.id;
          result = reply.value;
        } else {
          local ??= createPlotDrag(start, full, detail?.data);
          result = local(move);
        }
        if ("committed" in result) {
          finish(result);
          return;
        }
        if (!released) {
          profile?.samples.push(performance.now() - before);
          display(result);
        }
      }
    } catch (error) {
      if (!signal.aborted) fail(error);
    } finally {
      running = false;
    }
  }

  return {
    get released() {
      return released;
    },
    cancel: () => controller.abort(),
    push(area: ChartSelection, release = false) {
      if (released || signal.aborted) return;
      released = release;
      if (release && profile) profile.releasedAt = performance.now();
      const { polygon, holes, inverted, drawingId } = area;
      pending = release ? { release: area } : { outline: { polygon, holes, inverted, drawingId } };
      if (!running) void drain();
    },
  };
}

export function useSelectionDrag(
  editor: Editor,
  selections: ChartSelection[],
  geometry: Geometry | null,
  plot: DragPlot | null,
  chartRotation: number,
  focusedId: string | null,
  onFocus: (drawingId: string | null) => void,
  onCommit: (next: ChartSelection | DragCommit, profile?: DrawingDragProfile) => void,
  onError: (error: unknown) => void,
  newRectangle?: () => ChartSelection
) {
  const [gesture, setGesture] = useState<{
    target: SVGGraphicsElement;
    pointerId: number;
    start: Point;
    screen: Point;
    clickId: string | null; // No existing drawing to focus when starting a rectangle.
    selections: ChartSelection[];
    handle?: SelectionHandle;
    center?: Point;
    selection: ChartSelection;
    geometry: Geometry;
    queue: ReturnType<typeof dragQueue>;
    profile?: DrawingDragProfile;
  } | null>(null);
  const [frame, setFrame] = useState<DragFrame | null>(null);
  const [draft, setDraft] = useState<{
    selection: ChartSelection;
    handle?: ResizeHandle;
  } | null>(null);
  const active = gesture && gesture.selections === selections && gesture.geometry === geometry ? gesture : null;
  const creating = active?.clickId === null;

  function clear() {
    setFrame(null);
    setGesture(null);
    setDraft(null);
  }

  function cancel() {
    gesture?.queue.cancel();
    clear();
  }

  useLayoutEffect(() => {
    if (!gesture) return;
    if (!active) {
      cancel();
      return;
    }
    const escape = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && (key === "z" || key === "y")) {
        // Undo during an outstanding release consumes that edit. Letting
        // it reach the editor would also undo the preceding history entry.
        if (gesture.queue.released && key === "z" && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
        }
        cancel();
      }
      if (event.key === "Escape") {
        event.stopPropagation();
        cancel();
      }
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => {
      gesture.queue.cancel();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      if (gesture.target.hasPointerCapture(gesture.pointerId)) gesture.target.releasePointerCapture(gesture.pointerId);
    };
  }, [gesture, active]);

  function editedSelection(event: DrawingEvent) {
    if (!active || !geometry || !plot) return null;
    if (Math.hypot(event.clientX - active.screen.x, event.clientY - active.screen.y) < 3) return null;
    const selection = active.selection;
    const end = plotPoint(event, geometry);
    if (creating) {
      const { start } = active;
      const x = Math.max(0, Math.min(1, end.x));
      const y = Math.max(0, Math.min(1, end.y));
      const scale = editor.getZoomLevel();
      if (
        Math.abs(x - start.x) * geometry.plot.width * scale < 2 ||
        Math.abs(y - start.y) * geometry.plot.height * scale < 2
      )
        return null;
      const polygon = [start, { x, y: start.y }, { x, y }, { x: start.x, y }];
      return { selection: { ...selection, polygon } };
    }
    let edit: ReturnType<typeof rotateSelection>;
    let handle: ResizeHandle | undefined;
    if (isRotationHandle(active.handle)) {
      const center = active.center;
      if (!center) return null;
      const start = geometry.fromAnalytical(active.start);
      const pointer = geometry.fromAnalytical(end);
      const dx = pointer.x - center.x;
      const dy = pointer.y - center.y;
      if (Math.hypot(dx, dy) < 1) return null;
      let angle = Math.atan2(dy, dx) - Math.atan2(start.y - center.y, start.x - center.x);
      if (event.shiftKey) angle = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12);
      if (Math.abs(Math.sin(angle / 2)) < 1e-10) return null;
      edit = rotateSelection(selection.polygon, geometry, center, angle);
    } else if (active.handle) {
      const resize = resizeSelection(
        selection.polygon,
        active.handle,
        { x: end.x - active.start.x, y: end.y - active.start.y },
        geometry.plot
      );
      edit = resize;
      handle = resize?.handle;
    } else {
      edit = translateSelection(selection.polygon, active.start, end, geometry.plot, selection.inverted);
    }
    if (!edit) return null;
    return {
      selection: transformSelection(selection, edit),
      handle,
    };
  }

  function handlersFor(
    selection: ChartSelection,
    index: number,
    handle?: SelectionHandle
  ): SVGAttributes<SVGGraphicsElement> {
    const cursorHandle = active?.handle === handle ? (draft?.handle ?? handle) : handle;
    return {
      tabIndex: 0,
      role: "button",
      "aria-label": isRotationHandle(handle)
        ? `Rotate drawing ${index + 1} (${handle.slice(7).toUpperCase()})`
        : handle
          ? `Resize drawing ${index + 1} (${handle.toUpperCase()})`
          : `Select drawing ${index + 1}`,
      style: {
        pointerEvents: "all",
        touchAction: "none",
        cursor: cursorHandle ? getCursor(cursors[cursorHandle], chartRotation) : active ? "grabbing" : "grab",
      },
      onFocus: () => onFocus(selection.drawingId),
      onKeyDown(event) {
        if (handle && geometry && plot && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          if (active) return;
          if (isRotationHandle(handle)) {
            const clockwise = event.key === "ArrowRight" || event.key === "ArrowDown";
            const angle = ((clockwise ? 1 : -1) * (event.shiftKey ? 15 : 1) * Math.PI) / 180;
            const center = rotationCenter(selection.polygon, geometry);
            const edit = rotateSelection(selection.polygon, geometry, center, angle);
            if (edit) onCommit(transformSelection(selection, edit));
            return;
          }
          const step = event.shiftKey ? 10 : 1;
          const x = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
          const y = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0;
          const resize = resizeSelection(
            selection.polygon,
            handle,
            {
              x: x / geometry.plot.width,
              y: y / geometry.plot.height,
            },
            geometry.plot
          );
          if (resize) {
            onCommit(transformSelection(selection, resize));
            if (resize.handle !== handle) {
              event.currentTarget
                .closest("[data-chart-drawing]")
                ?.querySelector<SVGGraphicsElement>(`[data-resize-handle="${resize.handle}"]`)
                ?.focus();
            }
          }
        } else if (event.key === "Enter" || event.key === " " || event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          onFocus(event.key === "Escape" ? null : selection.drawingId);
        }
      },
      ...pointerHandlers(selection, handle),
    };
  }

  function pointerHandlers(selection?: ChartSelection, handle?: SelectionHandle): SVGAttributes<SVGGraphicsElement> {
    return {
      onPointerDown(event) {
        if (!geometry || !plot || !event.isPrimary || event.button !== 0 || editor.inputs.isPanning || active) return;
        let grabbed = selection ?? newRectangle?.();
        if (!grabbed) return;
        event.stopPropagation();
        event.preventDefault();
        if (selection) event.currentTarget.focus({ preventScroll: true });
        const start = plotPoint(event, geometry);
        // Repeated clicks cycle through overlapping drawings. Drag the one already in focus.
        let clicked = selection;
        if (selection && !handle) {
          const hits = selections.filter((r) => r === selection || selectsPoint(start, r)).reverse();
          const index = hits.findIndex((r) => r.drawingId === focusedId);
          grabbed = hits[index] ?? selection;
          clicked = index < 0 ? selection : hits[(index + 1) % hits.length];
        }
        onFocus(selection ? grabbed.drawingId : null);
        event.currentTarget.setPointerCapture(event.pointerId);
        const profile: DrawingDragProfile | undefined = editor.getInstanceState().isDebugMode
          ? {
              action: !selection ? "create" : isRotationHandle(handle) ? "rotate" : handle ? "resize" : "move",
              pointerUpdates: 0,
              samples: [],
            }
          : undefined;
        const queue = dragQueue(
          plot,
          grabbed.chartId,
          selections.filter((area) => area.drawingId !== grabbed.drawingId),
          profile,
          setFrame,
          (result) => {
            clear();
            onCommit(result, profile);
          },
          (error) => {
            clear();
            onError(error);
          }
        );
        setGesture({
          target: event.currentTarget,
          pointerId: event.pointerId,
          start,
          clickId: clicked?.drawingId ?? null,
          selections,
          handle,
          center: isRotationHandle(handle) ? rotationCenter(grabbed.polygon, geometry) : undefined,
          screen: { x: event.clientX, y: event.clientY },
          selection: grabbed,
          geometry,
          profile,
          queue,
        });
      },
      onPointerMove(event) {
        if (event.pointerId !== active?.pointerId || active.queue.released) return;
        event.stopPropagation();
        const next = editedSelection(event);
        if (next && active.profile) active.profile.pointerUpdates++;
        setDraft(next);
        if (next) active.queue.push(next.selection);
      },
      onPointerUp(event) {
        if (event.pointerId !== active?.pointerId || active.queue.released) return;
        event.stopPropagation();
        const next = editedSelection(event);
        if (next) {
          setDraft(next);
          active.queue.push(next.selection, true);
        } else {
          cancel();
          onFocus(active.clickId);
        }
      },
      onLostPointerCapture(event) {
        if (event.pointerId === active?.pointerId && !active.queue.released) cancel();
      },
      onPointerCancel(event) {
        if (event.pointerId === active?.pointerId) {
          event.stopPropagation();
          cancel();
        }
      },
    };
  }
  return {
    rectangle: newRectangle ? pointerHandlers() : undefined,
    creating,
    draft: active ? draft?.selection : null,
    frame: active && draft ? frame : null,
    action: creating
      ? "Drawing"
      : isRotationHandle(active?.handle)
        ? "Rotating"
        : active?.handle
          ? "Resizing"
          : "Moving",
    handlersFor,
  };
}
