import { isSQLShape } from "../../QueryNode/types.ts";
import { atom, useValue, type Editor, type TLShapeId } from "tldraw";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { getLayoutSelection } from "./layoutSelection";

// A view preference belongs to this editor, never to the saved document.
const modes = new WeakMap<Editor, ReturnType<typeof createMode>>();

function createMode() {
  return atom<ReadonlySet<TLShapeId>>("Kavla biz mode", new Set());
}

function modeFor(editor: Editor) {
  let mode = modes.get(editor);
  if (!mode) {
    mode = createMode();
    modes.set(editor, mode);
  }
  return mode;
}

export function getBizModeSelection(editor: Editor): SQLTextAreaShape[] {
  return getLayoutSelection(editor).filter((shape): shape is SQLTextAreaShape => isSQLShape(shape));
}

export function isBizMode(editor: Editor, shapeId: TLShapeId) {
  return modeFor(editor).get().has(shapeId);
}

export function isSelectionBizMode(editor: Editor) {
  const queries = getBizModeSelection(editor);
  return queries.length > 0 && queries.every((shape) => isBizMode(editor, shape.id));
}

function applyBizMode(editor: Editor, shapeIds: TLShapeId[], enabled: boolean) {
  if (!shapeIds.length) return;
  editor.complete();
  editor.setEditingShape(null);
  // Both views fit or scroll inside the current shape dimensions.
  const queryModes = new Set(modeFor(editor).get());
  for (const shapeId of shapeIds) {
    if (enabled) queryModes.add(shapeId);
    else queryModes.delete(shapeId);
  }
  modeFor(editor).set(queryModes);
}

export function setSelectedBizMode(editor: Editor, enabled: boolean) {
  applyBizMode(
    editor,
    getBizModeSelection(editor).map((shape) => shape.id),
    enabled
  );
}

export function toggleSelectedBizMode(editor: Editor) {
  setSelectedBizMode(editor, !isSelectionBizMode(editor));
}

export function setQueryBizMode(editor: Editor, shapeId: TLShapeId, enabled: boolean) {
  applyBizMode(editor, [shapeId], enabled);
}

export function useBizMode(editor: Editor, shapeId: TLShapeId) {
  return useValue("Kavla biz mode", () => isBizMode(editor, shapeId), [editor, shapeId]);
}
