import { createShapeId, type Editor, type TLShapeId } from "tldraw";
import { getFallbackNodePosition } from "../client/canvas/fallbackNodePosition";
import { connectShapes } from "../util/shapeConnections";
import type { QueryNodeShape } from "./types";
import { pythonDefaults } from "./defaults";

export function createLinkedQuery(
  editor: Editor,
  sourceId: TLShapeId,
  props: Partial<QueryNodeShape["props"]> & { text: string },
  options: { meta?: QueryNodeShape["meta"]; focus?: boolean } = {}
) {
  const id = createShapeId();
  editor.run(() => {
    editor.createShape<QueryNodeShape>({
      type: "query-node",
      id,
      ...getFallbackNodePosition(editor, sourceId),
      props: props.language === "python" ? { ...pythonDefaults(editor), ...props } : props,
      meta: options.meta ?? {},
    });
    connectShapes(editor, sourceId, id);
  });
  if (options.focus !== false) {
    setTimeout(() => {
      if (editor.isDisposed || !editor.getCurrentPageShapeIds().has(id)) return;
      editor.select(id);
      editor.zoomToSelection({ animation: { duration: 250 } });
    }, 50);
  }
  return id;
}
