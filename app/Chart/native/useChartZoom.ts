import { useEffect, useMemo, useState } from "react";
import type { Editor } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { ChartData } from "./chart-data";
import { chartZoom, fullView, maxChartZoom, settledZoom, zoomAxes, type ChartZoom } from "./chart-zoom";

export function useChartZoom(editor: Editor, shape: ChartShape, data: ChartData | null) {
  const enabled = Boolean(data?.valid && data.kind !== "bar" && data.xKind !== "category");
  const key = JSON.stringify([shape.props.sourceShapeId, data?.kind, data?.x, data?.y]);
  const saved = shape.meta.nativeZoom;
  const stored = useMemo(() => {
    if (!saved || typeof saved !== "object" || !("key" in saved) || saved.key !== key) return fullView;
    const { x, y, k } = saved as Partial<ChartZoom>;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof k !== "number" ||
      ![x, y, k].every(Number.isFinite) ||
      k > maxChartZoom
    )
      return fullView;
    return settledZoom(chartZoom(x, y, k, data?.kind === "line"));
  }, [saved, key, data?.kind]);
  const [draft, setDraft] = useState<{ key: string; view: ChartZoom; settled?: boolean } | null>(null);
  const local = draft?.key === key ? draft : null;
  const view = enabled ? (local?.view ?? stored) : fullView;
  const moving = !!local && !local.settled;
  const changeView = (next: ChartZoom) => {
    if (!enabled || !data) return;
    const { x, y } = zoomAxes(data, next);
    if (x.domain[0] >= x.domain[1] || y.domain[0] >= y.domain[1]) return;
    setDraft({ key, view: next });
  };

  useEffect(() => {
    if (!draft || draft.settled) return;
    if (draft.key !== key) {
      setDraft(null);
      return;
    }
    const timer = setTimeout(
      () => {
        const current = editor.getShape<ChartShape>(shape.id);
        if (!current) return;
        const view = settledZoom(draft.view);
        if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shape.id)) {
          setDraft({ ...draft, view, settled: true });
          return;
        }
        const nativeZoom = view.k === 1 ? null : { ...view, key };
        editor.run(
          () => {
            editor.updateShape<ChartShape>({ id: shape.id, type: "chart-shape", meta: { nativeZoom } });
          },
          { history: "ignore" }
        );
        setDraft(null);
      },
      draft.view.k === 1 ? 0 : 150
    );
    return () => clearTimeout(timer);
  }, [editor, shape.id, draft, key]);

  return { enabled, view, changeView, moving };
}
