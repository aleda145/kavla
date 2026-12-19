import { pythonLanguage } from "@codemirror/lang-python";
import type { Editor, TLShapeId } from "tldraw";
import { pythonRegistry } from "../hooks/useSchemaRegistry";
import type { KnobShape } from "../Knob/knob-types";
import { isQueryNode, isSQLShape, type PythonShape } from "../QueryNode/types";
import { getOrderedDependenciesForSQL, type AreaInput, type SQLDependencyShape } from "../SQLTextArea/sqlDependencies";
import { analyzePython, pythonInputs } from "./references";
import { pythonReference } from "./types";

function draftReferences(editor: Editor, query: PythonShape) {
  const code = query.props.text;
  const inputs = pythonInputs(pythonRegistry(editor).get(), query.id);
  return analyzePython(code, pythonLanguage.parser.parse(code), inputs).references;
}

export function renamePythonKnob(editor: Editor, query: PythonShape, knobId: TLShapeId, nextName: string) {
  let code = query.props.text;
  for (const { from, to, input } of draftReferences(editor, query).reverse()) {
    if (input.owner !== knobId) continue;
    const literal = /^['"]/.test(code.slice(from, to));
    code = code.slice(0, from) + (literal ? JSON.stringify(nextName) : pythonReference(nextName)) + code.slice(to);
  }
  return code;
}

// The scheduler can follow drafts without starting a kernel. At execution time
// the Python compiler resolves the actual globals and records their connections.
export function pythonDependencyPlan(editor: Editor, query: PythonShape) {
  const direct = new Set(draftReferences(editor, query).map(({ input }) => input.owner as TLShapeId));
  const dependencies = new Map<TLShapeId, SQLDependencyShape>();
  const pythonKnobs: KnobShape[] = [];
  const areaInputs: AreaInput[] = [];
  for (const id of direct) {
    const source = editor.getShape(id);
    if (source?.type === "knob") {
      pythonKnobs.push(source as KnobShape);
      continue;
    }
    if (!isQueryNode(source) && source?.type !== "data-source") continue;
    if (isSQLShape(source)) {
      const plan = getOrderedDependenciesForSQL(editor, source.props.text, id);
      for (const dependency of plan.orderedDependencies) dependencies.set(dependency.id, dependency);
      areaInputs.push(...plan.areaInputs);
    }
    dependencies.set(id, source as SQLDependencyShape);
  }
  return { orderedDependencies: [...dependencies.values()], areaInputs, pythonKnobs };
}
