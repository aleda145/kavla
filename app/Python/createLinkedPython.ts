import { createShapeId, type Editor, type TLShapeId } from "tldraw";
import { getFallbackNodePosition } from "../client/canvas/fallbackNodePosition";
import { connectShapes } from "../util/shapeConnections";
import { pythonReference, type PythonShape } from "./types";

export function createLinkedPython(editor: Editor, sourceId: TLShapeId, name: string, columns?: Set<string>) {
  const selection = columns?.size ? `[${JSON.stringify([...columns])}]` : "";
  const id = createShapeId();
  editor.run(() => {
    editor.createShape<PythonShape>({
      type: "python-text-area",
      id,
      ...getFallbackNodePosition(editor, sourceId),
      props: { text: `import pandas as pd\n\nresult = ${pythonReference(name)}${selection}.copy()` },
    });
    connectShapes(editor, sourceId, id);
  });
  setTimeout(() => {
    if (editor.isDisposed || !editor.getCurrentPageShapeIds().has(id)) return;
    editor.select(id);
    editor.zoomToSelection({ animation: { duration: 250 } });
  }, 50);
  return id;
}
