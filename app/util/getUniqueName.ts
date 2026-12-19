import type { Editor } from "tldraw";
import { isPythonShape } from "../QueryNode/types.ts";
import { pythonExports } from "../Python/types.ts";

export function getUniqueName(editor: Editor, desiredName: string, currentShapeId?: string): string {
  let finalName = desiredName;
  let counter = 1;

  const existingNames = new Set<string>();
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.id === currentShapeId) continue;
    if ("name" in shape.props && typeof shape.props.name === "string")
      existingNames.add(shape.props.name.toLowerCase());
    if (isPythonShape(shape)) {
      for (const value of pythonExports(shape) ?? []) existingNames.add(value.name.toLowerCase());
    }
  }

  while (existingNames.has(finalName.toLowerCase())) {
    finalName = `${desiredName}_${counter}`;
    counter++;
  }

  return finalName;
}
