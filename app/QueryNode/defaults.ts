import type { Editor } from "tldraw";
import { getUniqueName } from "../util/getUniqueName";

export const initialSQL = "SELECT 1";
export const initialPython =
  'import pandas as pd\n\n# Use any query by name as a DataFrame.\n# result = query.copy()\nresult = pd.DataFrame({"x": [1, 2, 3]})\nresult["y"] = result["x"] ** 2';

export function pythonDefaults(editor: Editor) {
  return {
    language: "python" as const,
    w: 510,
    h: 340,
    name: getUniqueName(editor, "python"),
    text: initialPython,
    isDirty: true,
  };
}
