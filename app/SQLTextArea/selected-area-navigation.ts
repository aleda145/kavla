import { isSQLShape } from "../QueryNode/types.ts";
import { useComputed, useValue, type Editor, type TLShapeId } from "tldraw";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { getSelectedAreaSource } from "./selected-area";

export function useSelectedAreaNames(editor: Editor, queryId?: TLShapeId) {
  const names = useComputed<string[]>(
    "SQL chart inputs",
    () => {
      const query = queryId && editor.getShape<SQLTextAreaShape>(queryId);
      return isSQLShape(query) ? (getSelectedAreaSource(editor, query.props.text, query)?.relations ?? []) : [];
    },
    { isEqual: (a: string[], b: string[]) => a.length === b.length && a.every((name, index) => name === b[index]) },
    [editor, queryId]
  );
  return useValue(names);
}

export function navigateToSelectedArea(editor: Editor, queryId: TLShapeId) {
  const query = editor.getShape<SQLTextAreaShape>(queryId);
  if (!isSQLShape(query)) return;
  const chart = getSelectedAreaSource(editor, query.props.text, query)?.chart;
  if (!chart) return;
  const bounds = editor.getShapePageBounds(chart.id);
  if (!bounds) return;
  editor.setEditingShape(null);
  editor.select(chart.id);
  editor.zoomToBounds(bounds, { targetZoom: editor.getZoomLevel(), animation: { duration: 200 } });
}
