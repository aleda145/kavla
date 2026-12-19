import { autocompletion, type CompletionContext } from "@codemirror/autocomplete";
import { python, pythonLanguage } from "@codemirror/lang-python";
import { indentUnit, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import { pythonReference } from "./types";

export function pythonExtensions(registry: SchemaRegistry, id: string, navigate: (name: string) => void) {
  const inputs = Object.entries(registry)
    .filter(([key]) => key !== id)
    .map(([, entry]) => entry);
  const complete = (context: CompletionContext) => {
    const prefix = context.state.sliceDoc(Math.max(0, context.pos - 256), context.pos);
    const node = syntaxTree(context.state).resolveInner(context.pos, -1);
    if (node.name === "Comment") return null;
    const column = prefix.match(/(?:shapes\[["']([^"']+)["']\]|(\w+))\[(['"])([^'"]*)$/);
    if (column) {
      const values =
        column[2] === "shapes"
          ? inputs.map(({ tableName }) => ({ name: tableName, type: "DataFrame" }))
          : inputs.find((item) => item.tableName === (column[1] ?? column[2]))?.columns;
      if (!values?.length) return null;
      return {
        from: context.pos - column[4].length,
        options: values.map(({ name, type }) => ({
          label: name,
          detail: type,
          type: "property",
          apply: name.replaceAll("\\", "\\\\").replaceAll(column[3], "\\" + column[3]),
        })),
      };
    }
    if (node.name === "String") return null;
    const word = context.matchBefore(/\w*/);
    if (!word) return null;
    const owner = prefix.match(/(?:shapes\[["']([^"']+)["']\]|(\w+))\.\w*$/);
    if (owner) {
      const entry = inputs.find((item) => item.tableName === (owner[1] ?? owner[2]));
      if (!entry) return null;
      return {
        from: word.from,
        options: entry.columns
          .filter(({ name }) => /^[a-zA-Z_]\w*$/.test(name))
          .map(({ name, type }) => ({ label: name, type: "property", detail: type })),
      };
    }
    if (!context.explicit && word.from === context.pos) return null;
    return {
      from: word.from,
      options: inputs.map(({ tableName, columns }) => ({
        label: tableName,
        apply: pythonReference(tableName),
        type: "variable",
        boost: 90,
        detail: "DataFrame",
        info: columns.map(({ name, type }) => name + " · " + type).join("\n") || "Canvas input",
      })),
    };
  };

  return [
    python(),
    indentUnit.of("    "),
    pythonLanguage.data.of({ autocomplete: complete }),
    autocompletion(),
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!event.ctrlKey && !event.metaKey) return false;
        const pos = view.posAtCoords(event);
        if (pos == null) return false;
        const node = syntaxTree(view.state).resolveInner(pos, -1);
        const literal =
          node.name === "String" && view.state.sliceDoc(Math.max(0, node.from - 7), node.from) === "shapes[";
        if (!literal && node.name !== "VariableName") return false;
        const name = literal
          ? view.state.sliceDoc(node.from + 1, node.to - 1)
          : view.state.sliceDoc(node.from, node.to);
        if (!inputs.some((entry) => entry.tableName === name)) return false;
        event.preventDefault();
        navigate(name);
        return true;
      },
    }),
  ];
}
