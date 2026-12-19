import {
  autocompletion,
  insertCompletionText,
  pickedCompletion,
  type Completion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { python, pythonLanguage } from "@codemirror/lang-python";
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import { getErrorHoverSource, schemaTooltip } from "../SQLTextArea/editor-tooltips";
import { gracePeriodHoverTooltip, type HoverSource } from "../SQLTextArea/grace-period-hover";
import { languageService } from "./languageService";
import { analyzePython, pythonInputs, referenceClass } from "./references";
import { isPythonAttribute, pythonReference } from "./types";

// These common DataFrame attributes would return a method or metadata instead of the column.
const frameAttributes = new Set([
  "columns",
  "index",
  "shape",
  "size",
  "empty",
  "values",
  "dtypes",
  "loc",
  "iloc",
  "T",
  "count",
  "sum",
  "mean",
  "max",
  "min",
  "copy",
  "head",
  "tail",
  "groupby",
  "apply",
  "filter",
]);

function columnOption({ name, type }: { name: string; type: string }): Completion {
  const option = { label: name, type: "property", detail: type };
  if (isPythonAttribute(name) && !frameAttributes.has(name)) return option;
  return {
    ...option,
    apply(view, completion, from, to) {
      // Replace the dot as well, so selecting "net sales" produces orders["net sales"].
      const change = insertCompletionText(view.state, "[" + JSON.stringify(name) + "]", from - 1, to);
      view.dispatch({ ...change, annotations: pickedCompletion.of(completion) });
    },
  };
}

export function pythonExtensions(
  registry: SchemaRegistry,
  id: string,
  navigate: (name: string) => void,
  upstreamNames: string[],
  onTooltipActive?: (active: boolean) => void
) {
  const sources = pythonInputs(registry, id);
  const inputs = Array.from(sources.values());
  const upstream = new Set(upstreamNames);
  function analyze(state: EditorState) {
    const tree = syntaxTree(state);
    const { references, lookup } = analyzePython(state.doc.toString(), tree, sources);
    const decorations = Decoration.set(
      references.map((ref) => Decoration.mark({ class: referenceClass(ref) }).range(ref.from, ref.to))
    );
    const at = (pos: number) => references.find((ref) => ref.from <= pos && pos < ref.to);
    return { tree, decorations, at, lookup };
  }

  let cached: ReturnType<typeof analyze> | undefined;
  function analysis(state: EditorState) {
    if (cached?.tree !== syntaxTree(state)) cached = analyze(state);
    return cached;
  }

  const hover: HoverSource = (view, pos) => {
    const ref = analysis(view.state).at(pos);
    if (!ref) return null;
    const columns = ref.column ? [ref.column] : ref.input.columns;
    if (!columns.length) return null;
    return schemaTooltip(ref.from, ref.to, ref.input.tableName, columns, onTooltipActive);
  };

  const complete = (context: CompletionContext) => {
    const prefix = context.state.sliceDoc(Math.max(0, context.pos - 256), context.pos);
    const node = syntaxTree(context.state).resolveInner(context.pos, -1);
    if (node.name === "Comment") return null;
    const ownerInput = (match: RegExpMatchArray) =>
      match[1] ? sources.get(match[1]) : analysis(context.state).lookup(match[2], context.pos);
    const column = prefix.match(/(?:shapes\[["']([^"']+)["']\]|(\w+))\[\[?(['"])([^'"]*)$/);
    if (column) {
      const values =
        column[2] === "shapes"
          ? inputs.map(({ tableName }) => ({ name: tableName, type: "DataFrame" }))
          : ownerInput(column)?.columns;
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
      const entry = ownerInput(owner);
      if (!entry) return null;
      return {
        from: word.from,
        options: entry.columns.map(columnOption),
      };
    }
    if (!context.explicit && word.from === context.pos) return null;
    return {
      from: word.from,
      options: inputs.map(({ tableName, columns }) => ({
        label: tableName,
        apply: pythonReference(tableName),
        type: "variable",
        boost: upstream.has(tableName) ? 95 : 65,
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
    ...languageService([...sources.keys()], (state, pos) => !!analysis(state).at(pos)),
    EditorView.decorations.of((view) => analysis(view.state).decorations),
    gracePeriodHoverTooltip([getErrorHoverSource(onTooltipActive), hover], { hoverTime: 0, hideDelay: 300 }),
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!event.ctrlKey && !event.metaKey) return false;
        const pos = view.posAtCoords(event);
        if (pos == null) return false;
        const ref = analysis(view.state).at(pos);
        if (!ref) return false;
        event.preventDefault();
        navigate(ref.input.tableName);
        return true;
      },
    }),
  ];
}
