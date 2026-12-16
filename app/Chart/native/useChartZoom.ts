import { useEffectEvent, useLayoutEffect, useMemo, useState } from "react";
import type { Editor, TLEventInfo } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { ChartData } from "./chart-data";
import { chartZoom, fullView, maxChartZoom, settledZoom, zoomAxes, type ChartZoom } from "./chart-zoom";

type Draft = { key: string; view: ChartZoom; gesture?: "wheel" | "pan" };

// Older keys included both domains. The viewport is relative to the axes,
// so a new range on the same columns and scales can use the same view.
function zoomKey(value: unknown) {
  return JSON.stringify(value, ["field", "type"]);
}

function matchesKey(saved: unknown, key: string) {
  if (saved === key) return true;
  if (typeof saved !== "string") return false;
  try {
    return zoomKey(JSON.parse(saved)) === key;
  } catch {
    return false;
  }
}

function validView(data: ChartData, view: ChartZoom) {
  const { x, y } = zoomAxes(data, view);
  return x.domain[0] < x.domain[1] && y.domain[0] < y.domain[1];
}

export function useChartZoom(editor: Editor, shape: ChartShape, data: ChartData | null) {
  const enabled = Boolean(data?.valid && data.kind !== "bar" && data.xKind !== "category");
  const key = zoomKey([shape.props.sourceShapeId, data?.kind, data?.x, data?.y]);
  const saved = shape.meta.nativeZoom;
  const stored = useMemo(() => {
    if (!data || !saved || typeof saved !== "object" || !("key" in saved) || !matchesKey(saved.key, key))
      return fullView;
    const { x, y, k } = saved as Partial<ChartZoom>;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof k !== "number" ||
      ![x, y, k].every(Number.isFinite) ||
      k > maxChartZoom
    )
      return fullView;
    const view = settledZoom(chartZoom(x, y, k, data.kind === "line"));
    return validView(data, view) ? view : fullView;
  }, [saved, key, data]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const local = draft?.key === key && data && validView(data, draft.view) ? draft : null;
  const { x, y, k } = enabled ? (local?.view ?? stored) : fullView;
  // The same viewport can move from a live pan to saved metadata. Keep its
  // identity so the matching detail request survives pointer release.
  const view = useMemo(() => ({ x, y, k }), [x, y, k]);

  function commit(next: ChartZoom, record = true) {
    const view = settledZoom(next);
    if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shape.id)) {
      setDraft({ key, view });
      return;
    }
    setDraft(null);
    if (view.x === stored.x && view.y === stored.y && view.k === stored.k) return;
    const nativeZoom = view.k === 1 ? null : { ...view, key };
    const update = () => editor.updateShape<ChartShape>({ id: shape.id, type: "chart-shape", meta: { nativeZoom } });
    if (!record) {
      editor.run(update, { history: "ignore" });
      return;
    }
    editor.markHistoryStoppingPoint("change chart zoom");
    update();
    editor.markHistoryStoppingPoint("chart zoom changed");
  }

  function changeView(next: ChartZoom, gesture?: "wheel" | "pan" | "error") {
    if (!enabled || !data || !validView(data, next)) return;
    if (gesture === "wheel" || gesture === "pan") setDraft({ key, view: next, gesture });
    else commit(next, gesture !== "error");
  }

  const finish = useEffectEvent(() => {
    if (local?.gesture && editor.getShape(shape.id)) commit(local.view);
  });
  useLayoutEffect(() => {
    if (!draft?.gesture) return;
    if (!local) {
      setDraft(null);
      return;
    }
    // tldraw completes the active interaction before undo. Flush a wheel
    // burst first, even if Ctrl+Z arrives inside the refinement delay.
    const beforeEvent = (event: TLEventInfo) => {
      if (event.name === "complete") finish();
    };
    editor.on("before-event", beforeEvent);
    const wheel = local.gesture === "wheel";
    const timer = wheel ? setTimeout(finish, 150) : undefined;
    const end = wheel ? "pointerdown" : "lostpointercapture";
    const capture = { capture: true };
    window.addEventListener(end, finish, capture);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(end, finish, capture);
      editor.off("before-event", beforeEvent);
    };
  }, [editor, draft, local]);

  return { enabled, view, changeView, gesture: local?.gesture };
}
