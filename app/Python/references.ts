import { pythonLanguage } from "@codemirror/lang-python";
import type { ChartRowsRelation } from "../SQLTextArea/selected-area";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import { pythonTypeColor, pythonTypeLabel } from "./typeLabels";
import type { VariablePreview } from "./previews";
import { pythonReference, type PythonExport } from "./types";

type Tree = ReturnType<typeof pythonLanguage.parser.parse>;
type SyntaxNode = Tree["topNode"];
type Input = SchemaRegistry[string] & {
  variable?: PythonExport;
  preview?: VariablePreview;
  owner: string;
  local?: boolean;
  chartRow?: ChartRowsRelation;
};
type Column = Input["columns"][number];

export interface PythonReference {
  from: number;
  to: number;
  input: Input;
  column?: Column;
}

function frameColumns(preview?: VariablePreview) {
  return (
    preview?.columns?.map((column) => ({ name: column.name, type: pythonTypeLabel(column.dtype ?? "object") })) ?? []
  );
}

// Keep a named area attached to the original drawing when other areas are
// deleted or reordered. A script can consume several rows from several charts.
export function pythonChartInputs(registry: SchemaRegistry, id: string) {
  const inputs = new Map<string, { chartId: string; row: ChartRowsRelation }>();
  for (const [chartId, entry] of Object.entries(registry)) {
    if (!entry.chartRows || !entry.chartSourceId || entry.chartSourceId === id) continue;
    if (registry[entry.chartSourceId]?.type !== "query-node") continue;
    for (const row of entry.chartRows) inputs.set(row.name, { chartId, row });
  }
  for (const binding of registry[id]?.savedRows ?? []) {
    if (registry[binding.chartId]?.type === "chart-shape") inputs.set(binding.row.name, binding);
  }
  return inputs;
}

export function pythonInputs(registry: SchemaRegistry, id: string) {
  const inputs = new Map<string, Input>();
  for (const [key, entry] of Object.entries(registry)) {
    if (key === id || entry.type === "chart-shape") continue;
    if (!entry.pythonWithoutTable) {
      const preview =
        registry[id]?.previews?.find((p) => p.role === "input" && p.name === entry.tableName) ??
        entry.previews?.find((p) => p.role === "table");
      inputs.set(entry.tableName, {
        ...entry,
        owner: key,
        preview,
        columns: entry.columns.length
          ? entry.columns.map(({ name, type }) => ({ name, type: pythonTypeLabel(type) }))
          : frameColumns(preview),
      });
    }
    for (const variable of entry.pythonExports ?? []) {
      const preview = entry.previews?.find((p) => p.role === "export" && p.name === variable.name);
      inputs.set(variable.name, { ...entry, owner: key, columns: [], variable, preview });
    }
  }
  for (const [name, { chartId, row }] of pythonChartInputs(registry, id)) {
    if (inputs.has(name)) continue;
    const chart = registry[chartId];
    const preview = registry[id]?.previews?.find((p) => p.role === "input" && p.name === name);
    const schema = chart.chartSourceId ? (registry[chart.chartSourceId]?.columns ?? []) : [];
    const columns = preview?.columns
      ? frameColumns(preview)
      : schema.map(({ name, type }) => ({ name, type: pythonTypeLabel(type) }));
    if (!preview?.columns && row.kind !== "selection") columns.unshift({ name: "cluster", type: "str" });
    inputs.set(name, { ...chart, tableName: name, chartRow: row, owner: chartId, columns, preview });
  }
  return inputs;
}

export function pythonLocals(registry: SchemaRegistry, id: string) {
  const locals = new Map<string, Input>();
  const entry = registry[id];
  for (const variable of entry?.pythonExports ?? []) {
    locals.set(variable.name, { ...entry, owner: id, local: true, columns: [], variable });
  }
  for (const preview of entry?.previews ?? []) {
    if (preview.role === "input") continue;
    locals.set(preview.name, {
      ...entry,
      owner: id,
      local: true,
      preview,
      columns: frameColumns(preview),
      variable: { name: preview.name, type: preview.type },
    });
  }
  return locals;
}

export function referenceClass({ input, column }: PythonReference) {
  if (input.type === "knob") return "cm-python-knob";
  if (column) return "cm-sql-column text-black " + pythonTypeColor(column.type);
  if (input.chartRow) return "cm-python-area";
  if (input.variable) {
    const type = input.preview?.stats?.dtype ?? input.variable.type;
    const color = pythonTypeColor(pythonTypeLabel(type));
    const shared = !input.local || input.preview?.role === "export" || input.preview?.role === "table";
    return shared ? "cm-python-variable cm-python-shared " + color : "cm-python-variable";
  }
  if (input.language === "python" && input.preview) return "cm-python-variable cm-python-shared";
  return input.type === "query-node" ? "cm-spatial-link-query" : "cm-spatial-link";
}

// The same marks back CodeMirror and the read-only preview. Only identifiers
// go into the DOM. Values stay in the per-editor snapshot.
export function referenceAttributes({ input, column }: PythonReference, node: string): Record<string, string> {
  if (!input.preview && !input.variable) return {};
  const name = input.variable?.name ?? input.tableName;
  const key = input.chartRow ? name : input.preview?.role === "table" || !input.variable ? "@table" : name;
  return {
    "data-py-key": JSON.stringify([input.owner, key]),
    "data-py-node": node,
    "data-py-owner": input.owner,
    "data-py-name": name,
    "data-py-preview": input.preview?.name ?? name,
    "data-py-source": input.preview?.role === "input" ? node : input.owner,
    "data-py-type": input.variable?.type ?? "DataFrame",
    ...(key === "@table" ? { "data-py-table": "true" } : {}),
    ...(column ? { "data-py-column": column.name } : {}),
  };
}

export function analyzePython(code: string, tree: Tree, inputs: Map<string, Input>, locals = new Map<string, Input>()) {
  const references: PythonReference[] = [];
  const bindings = new Map<string, { at: number; input?: Input }[]>();
  const text = (node: SyntaxNode) => code.slice(node.from, node.to);
  const literal = (node: SyntaxNode) =>
    text(node)
      .slice(1, -1)
      .replace(/\\(["'\\])/g, "$1");

  // Nested arguments and loop variables do not denote the module variable
  // with the same spelling. A function may still read other canvas globals.
  const scopes = new Map<number, Set<string>>();
  function enclosingScope(node: SyntaxNode) {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (/^(FunctionDefinition|ClassDefinition|LambdaExpression)$|ComprehensionExpression$/.test(parent.name))
        return parent;
    }
  }

  function assignment(node: SyntaxNode) {
    const parent = node.parent;
    if (!parent) return false;
    if (parent.name === "FunctionDefinition" || parent.name === "ClassDefinition")
      return parent.getChild("VariableName")?.from === node.from;
    if (parent.name === "ImportStatement") {
      return (
        node.from >= (parent.getChild("import")?.to ?? 0) &&
        node.nextSibling?.name !== "as" &&
        node.prevSibling?.name !== "."
      );
    }
    if (parent.name === "ParamList") return node.prevSibling?.name !== "AssignOp";
    if (parent.name === "ForStatement" || parent.name.endsWith("ComprehensionExpression"))
      return node.prevSibling?.name === "for";
    if (parent.name === "UpdateStatement") return node.nextSibling?.name === "UpdateOp";
    if (parent.name !== "AssignStatement") return false;
    return node.nextSibling?.name === "AssignOp" || node.from < (parent.getChild("AssignOp")?.from ?? -1);
  }

  if (inputs.size || locals.size)
    tree.iterate({
      enter(cursor) {
        if (cursor.name !== "VariableName") return;
        const node = cursor.node;
        const scope = enclosingScope(node);
        if (!scope || !assignment(node)) return;
        const names = scopes.get(scope.from) ?? new Set<string>();
        names.add(text(node));
        scopes.set(scope.from, names);
      },
    });

  function shadowed(node: SyntaxNode) {
    for (let scope = enclosingScope(node); scope; scope = enclosingScope(scope)) {
      if (scopes.get(scope.from)?.has(text(node))) return true;
    }
    return false;
  }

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
    if (input && ((input.variable && input.type !== "knob") || pythonReference(name) === name)) return input;
    return locals.get(name);
  }

  function frame(node: SyntaxNode | null): Input | undefined {
    if (!node) return;
    if (node.name === "VariableName") return shadowed(node) ? undefined : lookup(text(node), node.from);
    if (node.name === "MemberExpression" && node.firstChild && text(node.firstChild) === "shapes") {
      const key = node.getChild("String");
      const input = key && inputs.get(literal(key));
      return input && (!input.variable || input.type === "knob") ? input : undefined;
    }
    if (node.name === "CallExpression" && node.firstChild?.name === "MemberExpression") {
      const method = node.firstChild.getChild("PropertyName");
      if (method && text(method) === "copy") return frame(node.firstChild.firstChild);
    }
  }

  tree.iterate({
    enter(cursor) {
      if (cursor.name === "ImportStatement" || cursor.name === "ForStatement") {
        // Imports and loop targets can shadow a value from a different node.
        const statement = cursor.node;
        if (statement.parent?.name === "Script") {
          const loop = cursor.name === "ForStatement";
          for (const token of statement.getChildren("VariableName").filter(assignment)) {
            const name = text(token);
            const previous = bindings.get(name) ?? [];
            const at = loop ? (statement.getChild("Body")?.from ?? statement.to) : statement.to;
            previous.push({ at, input: loop ? locals.get(name) : undefined });
            bindings.set(name, previous);
          }
        }
        if (cursor.name === "ImportStatement") return false;
      }
      if (cursor.name === "Comment" || cursor.name === "ParamList") return false;
      if (cursor.name !== "VariableName" && cursor.name !== "PropertyName" && cursor.name !== "String") return;
      const node = cursor.node;
      const { from, to } = node;
      const parent = node.parent;
      if (node.name === "VariableName") {
        if (parent?.name === "ArgList" && node.nextSibling?.name === "AssignOp") return;
        const target = assignment(node);
        if (target && parent && enclosingScope(parent)) return;
        if (target && parent?.name.endsWith("ComprehensionExpression")) return;
        const input = target ? locals.get(text(node)) : frame(node);
        if (input) references.push({ from, to, input });
        return;
      }

      const member = parent?.name === "ArrayExpression" ? parent.parent : parent;
      if (member?.name !== "MemberExpression" || !member.firstChild || member.firstChild.from === from) return;
      if (node.name === "String" && parent === member && text(member.firstChild) === "shapes") {
        const input = inputs.get(literal(node));
        if (input && (!input.variable || input.type === "knob")) references.push({ from, to, input });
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
      if (!["AssignStatement", "FunctionDefinition", "ClassDefinition", "UpdateStatement"].includes(cursor.name))
        return;
      const statement = cursor.node;
      if (statement.parent?.name !== "Script") return;
      for (const target of statement.getChildren("VariableName").filter(assignment)) {
        const name = text(target);
        const previous = bindings.get(name) ?? [];
        const alias = statement.name === "AssignStatement" ? frame(statement.lastChild) : undefined;
        previous.push({ at: statement.to, input: locals.get(name) ?? (alias?.variable ? undefined : alias) });
        bindings.set(name, previous);
      }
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
