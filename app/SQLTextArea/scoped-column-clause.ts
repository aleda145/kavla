import { ast, Dialect, parse } from "@polyglot-sql/sdk";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import type { ColumnProjection, ProjectionToken } from "./column-projection";
import type { KeyLayout, LocalMode } from "./column-clauses";
import { sharedJoinFields, sourceFields, visibleCTEs, type Field, type SourceField } from "./picker-fields";
import { scopedParseInput, windowFrame, type PickerScope } from "./picker-scope";

export function localLayout(scope: PickerScope, mode: LocalMode): KeyLayout {
  const tokens = scope.tokens;
  const layout: KeyLayout = { terms: [], commas: [], insertAt: scope.close.from, before: true };
  if (mode === "using") layout.keyword = layout.by = scope.open;
  const keyword = mode === "partition" ? "PARTITION" : "ORDER";
  const frame = mode !== "using" ? windowFrame(tokens) : undefined;
  layout.singleOrder = mode === "windowOrder" && frame?.singleOrder;
  let depth = 0;
  let term: ProjectionToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!depth && mode !== "using") {
      if (token.text === keyword && tokens[i + 1]?.text === "BY") {
        layout.keyword = token;
        layout.by = tokens[++i];
        continue;
      }
      const next = tokens[i + 1]?.text;
      if ((mode === "partition" && token.text === "ORDER" && next === "BY") || i === frame?.start) {
        layout.insertAt = token.from;
        break;
      }
    }
    if (layout.by) {
      if (!depth && token.text === ",") {
        if (term.length) layout.terms.push(term);
        term = [];
        layout.commas.push(token);
      } else term.push(token);
    }
    if (["(", "[", "{"].includes(token.text)) depth++;
    if ([")", "]", "}"].includes(token.text)) depth--;
  }
  if (term.length) layout.terms.push(term);
  return layout;
}

type Select = ast.ExpressionInner<"select">;
type Context = {
  query: Select;
  fields: SourceField[];
  projectionIndex: number;
  outer: boolean;
  inheritedKeys: boolean;
};

// Mark just the target pair in a parser-only copy. The AST then identifies its exact
// query block and join operands, including after a CTE, nested join or sibling window.
export function localContext(
  plan: ColumnProjection,
  scope: PickerScope,
  mode: LocalMode,
  registry: SchemaRegistry
): Context | undefined {
  let marker = "kavla_picker_scope";
  while (plan.sql.toLowerCase().includes(marker)) marker += "_";
  const parsed = parse(scopedParseInput(plan.parserInput, plan.scopes, { scope, name: marker }), Dialect.DuckDB);
  const root = parsed.ast?.[0];
  if (!parsed.success || !root) return;
  const windowMatch = (node: ast.Expression) =>
    "window_function" in node &&
    node.window_function.over?.partition_by.some((part) => "column" in part && part.column.name.name === marker) ===
      true;
  const joinMatch = (join: Select["joins"][number]) => join.using?.some(({ name }) => name === marker);
  const contains = (node: ast.Expression) =>
    Boolean(
      ast.findFirst(
        node,
        (child) =>
          windowMatch(child) ||
          ("select" in child && child.select.joins.some(joinMatch)) ||
          ("joined_table" in child && child.joined_table.joins.some(joinMatch))
      )
    );
  const stack: Select[] = [];
  let result: Context | undefined;
  ast.walk(root, {
    enter(node) {
      if ("select" in node) stack.push(node.select);
      if (result || !stack.length) return;
      const joins = "select" in node ? node.select.joins : "joined_table" in node ? node.joined_table.joins : [];
      const join = scope.kind === "using" ? joins.find(joinMatch) : undefined;
      if (!join && !windowMatch(node)) return;
      const owner = stack[stack.length - 1];
      let inherited = new Map<string, Field[]>();
      for (const parent of stack.slice(0, -1)) {
        const definition = parent.with?.ctes.find((cte) => contains(cte.this));
        inherited = visibleCTEs(parent, registry, inherited, definition);
      }
      const left = "joined_table" in node ? node.joined_table.left : owner.from?.expressions.at(-1);
      const fields =
        join && left
          ? sharedJoinFields(left, joins, join, registry, visibleCTEs(owner, registry, inherited))
          : sourceFields(owner, registry, inherited);
      const index = owner.expressions.findIndex(contains);
      // A child window can add keys only where its named parent has none.
      let inheritedKeys = false;
      const first = scope.tokens[0];
      if (!join && first && !["PARTITION", "ORDER", "ROWS", "RANGE", "GROUPS"].includes(first.text)) {
        let name: string | undefined = plan.sql.slice(first.from, first.to).replace(/^"|"$/g, "").replaceAll('""', '"');
        const seen = new Set<string>();
        while (name && !seen.has(name.toLowerCase())) {
          seen.add(name.toLowerCase());
          const spec = owner.windows?.find((w) => w.name.name.toLowerCase() === name!.toLowerCase())?.spec;
          if (!spec) {
            inheritedKeys = true;
            break;
          }
          if (mode === "partition" ? spec.partition_by.length : spec.order_by.length) inheritedKeys = true;
          name = spec.window_name?.name;
        }
      }
      result = {
        query: owner,
        fields,
        projectionIndex: index < 0 ? owner.expressions.length : index,
        outer: stack.length === 1,
        inheritedKeys,
      };
    },
    leave(node) {
      if ("select" in node) stack.pop();
    },
  });
  return result;
}
