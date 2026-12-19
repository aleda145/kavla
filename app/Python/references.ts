import { pythonLanguage } from "@codemirror/lang-python";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import { getColumnTypeMutedColor } from "../util/column-colors";
import { pythonReference, type PythonExport } from "./types";

type Tree = ReturnType<typeof pythonLanguage.parser.parse>;
type SyntaxNode = Tree["topNode"];
type Input = SchemaRegistry[string] & { variable?: PythonExport };
type Column = Input["columns"][number];

export interface PythonReference {
  from: number;
  to: number;
  input: Input;
  column?: Column;
}

export function pythonInputs(registry: SchemaRegistry, id: string) {
  const inputs = new Map<string, Input>();
  for (const [key, entry] of Object.entries(registry)) {
    if (key === id) continue;
    if (!entry.pythonWithoutTable) inputs.set(entry.tableName, entry);
    for (const variable of entry.pythonExports ?? []) {
      inputs.set(variable.name, { ...entry, columns: [], variable });
    }
  }
  return inputs;
}

export function referenceClass({ input, column }: PythonReference) {
  if (column) return "cm-sql-column text-black " + getColumnTypeMutedColor(column.type);
  return input.type === "query-node" ? "cm-spatial-link-query" : "cm-spatial-link";
}

export function analyzePython(code: string, tree: Tree, inputs: Map<string, Input>) {
  const references: PythonReference[] = [];
  const bindings = new Map<string, { at: number; input?: Input }[]>();
  const text = (node: SyntaxNode) => code.slice(node.from, node.to);
  const literal = (node: SyntaxNode) =>
    text(node)
      .slice(1, -1)
      .replace(/\\(["'\\])/g, "$1");

  // A local assignment shadows an input from that statement onward. Infer only
  // simple aliases and copies, never the result schema of arbitrary Python code.
  function lookup(name: string, pos: number) {
    const assignments = bindings.get(name);
    if (assignments) {
      for (let i = assignments.length - 1; i >= 0; i--) {
        if (assignments[i].at <= pos) return assignments[i].input;
      }
    }
    const input = inputs.get(name);
    return input?.variable || pythonReference(name) === name ? input : undefined;
  }

  function frame(node: SyntaxNode | null): Input | undefined {
    if (!node) return;
    if (node.name === "VariableName") return lookup(text(node), node.from);
    if (node.name === "MemberExpression" && node.firstChild && text(node.firstChild) === "shapes") {
      const key = node.getChild("String");
      const input = key && inputs.get(literal(key));
      return input && !input.variable ? input : undefined;
    }
    if (node.name === "CallExpression" && node.firstChild?.name === "MemberExpression") {
      const method = node.firstChild.getChild("PropertyName");
      if (method && text(method) === "copy") return frame(node.firstChild.firstChild);
    }
  }

  tree.iterate({
    enter(cursor) {
      if (cursor.name === "Comment" || cursor.name === "ImportStatement" || cursor.name === "ParamList") return false;
      if (cursor.name !== "VariableName" && cursor.name !== "PropertyName" && cursor.name !== "String") return;
      const node = cursor.node;
      const { from, to } = node;
      const parent = node.parent;
      if (node.name === "VariableName") {
        if (
          node.nextSibling?.name === "AssignOp" ||
          parent?.name === "FunctionDefinition" ||
          parent?.name === "ClassDefinition"
        )
          return;
        const input = frame(node);
        if (input) references.push({ from, to, input });
        return;
      }

      const member = parent?.name === "ArrayExpression" ? parent.parent : parent;
      if (member?.name !== "MemberExpression" || !member.firstChild || member.firstChild.from === from) return;
      if (node.name === "String" && parent === member && text(member.firstChild) === "shapes") {
        const input = inputs.get(literal(node));
        if (input && !input.variable) references.push({ from, to, input });
        return;
      }
      if (node.name === "PropertyName" && member.parent?.name === "CallExpression") return;
      const input = frame(member.firstChild);
      if (!input) return;
      const name = node.name === "String" ? literal(node) : text(node);
      const column = input.columns.find((col) => col.name === name);
      if (column) references.push({ from, to, input, column });
    },
    leave(cursor) {
      if (cursor.name !== "AssignStatement") return;
      const statement = cursor.node;
      const target = statement.firstChild;
      if (
        statement.parent?.name !== "Script" ||
        target?.name !== "VariableName" ||
        target.nextSibling?.name !== "AssignOp"
      )
        return;
      const name = text(target);
      const previous = bindings.get(name) ?? [];
      previous.push({ at: statement.to, input: frame(statement.lastChild) });
      bindings.set(name, previous);
    },
  });
  return { references, lookup };
}

export function pythonSyntaxIssue(code: string) {
  const cursor = pythonLanguage.parser.parse(code).cursor();
  do {
    if (!cursor.type.isError) continue;
    const { from, to } = cursor;
    const line = code.slice(0, from).split("\n").length;
    const message =
      to > from
        ? 'Unexpected "' + code.slice(from, Math.min(to, from + 32)) + '" on line ' + line
        : "Incomplete or invalid Python expression on line " + line;
    return { from: to > from ? from : Math.max(0, from - 1), to, message };
  } while (cursor.next());
  return null;
}
