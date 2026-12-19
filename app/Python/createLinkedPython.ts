import type { Editor, TLShapeId } from "tldraw";
import { createLinkedQuery } from "../QueryNode/createLinkedQuery";
import { pythonReference } from "./types";

export function createLinkedPython(editor: Editor, sourceId: TLShapeId, name: string, columns?: Set<string>) {
  const selection = columns?.size ? "[" + JSON.stringify([...columns]) + "]" : "";
  return createLinkedQuery(editor, sourceId, {
    language: "python",
    text: "import pandas as pd\n\ndf = " + pythonReference(name) + selection + ".copy()\nreturn df",
  });
}
