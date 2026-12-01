import { ast, Dialect, parse, tokenize } from "@polyglot-sql/sdk";
import { DuckDBDialect } from "./duckdb-dialect";
import { mapKnobParameters } from "../Knob/knobSQL";
import { quoteIdentifier } from "../src/duckdb/sql";

const keywords = new Set(DuckDBDialect.spec.keywords?.toLowerCase().split(/\s+/));

type ProjectionToken = { from: number; to: number; text: string };
type RemovableColumn = {
  index: number;
  tokens: ProjectionToken[];
  previousComma?: ProjectionToken;
  nextComma?: ProjectionToken;
  nextColumn?: ProjectionToken;
};

export function readColumnProjection(sql: string) {
  // Keep offsets identical when making Kavla's knobs parseable.
  const withKnobs = sql.includes("{") ? mapKnobParameters(sql, (name) => "0".repeat(name.length + 2)) : sql;
  const input = withKnobs.replaceAll("\r", "\n");
  const parsed = parse(input, Dialect.DuckDB);
  const root = parsed.ast?.[0];
  if (!parsed.success || parsed.ast?.length !== 1 || !root || !("select" in root)) return null;
  const query: ast.ExpressionInner<"select"> = root.select;
  const source = query.from?.expressions[0];
  if (
    !source ||
    !("table" in source) ||
    query.from?.expressions.length !== 1 ||
    source.table.catalog ||
    source.table.schema ||
    source.table.column_aliases?.length ||
    query.with ||
    query.joins.length ||
    query.lateral_views.length ||
    query.group_by ||
    query.having ||
    query.into ||
    ast.getAggregateFunctions(root).length
  )
    return null;

  // SDK spans count Unicode code points. CodeMirror transactions use UTF-16 offsets.
  const offsets = [0];
  for (const char of sql) offsets.push(offsets[offsets.length - 1] + char.length);
  const tokens = tokenize(input, Dialect.DuckDB).tokens?.map(({ span }) => {
    const from = offsets[span.start];
    const to = offsets[span.end];
    return { from, to, text: input.slice(from, to).toUpperCase() };
  });
  if (!tokens || tokens[0]?.text !== "SELECT") return null;
  // Only accept one outer FROM. A FROM inside EXTRACT(...) is part of the expression.
  let depth = 0;
  let fromIndex = -1;
  const commas: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.text === "SELECT" && index > 0) return null;
    if (token.text === "FROM" && depth === 0) {
      if (fromIndex !== -1) return null;
      fromIndex = index;
    }
    if (token.text === "," && depth === 0 && fromIndex === -1) commas.push(index);
    if (["(", "[", "{"].includes(token.text)) depth++;
    if ([")", "]", "}"].includes(token.text)) depth--;
  }
  if (fromIndex < 2) return null;

  const last = tokens[fromIndex - 1];
  const expressions = query.expressions.map((item) => {
    while ("annotated" in item) item = item.annotated.this;
    return item;
  });
  const wildcard = expressions.length === 1 && "star" in expressions[0] && last.text === "*";
  if (wildcard) {
    // Replace only a bare star, never a qualified or modified expansion.
    if (!["SELECT", "DISTINCT", "ALL"].includes(tokens[fromIndex - 2].text)) return null;
  } else if (
    ast.findFirst(
      root,
      (node) => "star" in node || ("function" in node && node.function.name.toLowerCase() === "columns")
    )
  ) {
    return null;
  }

  const projected = new Set<string>();
  const removable = new Map<string, RemovableColumn>();
  const firstItemIndex = /^(DISTINCT|ALL)$/.test(tokens[1].text) ? 2 : 1;
  const qualifier = (source.table.alias ?? source.table.name).name.toLowerCase();
  const trailingComma = last.text === ",";
  const canMapItems = commas.length + (trailingComma ? 0 : 1) === query.expressions.length && !query.distinct_on;
  // Removing an earlier item would shift the meaning of ORDER BY <position>.
  const lastSortPosition =
    query.order_by?.expressions.reduce((position, order) => {
      let expression = order.this;
      while ("paren" in expression) expression = expression.paren.this;
      if (
        "literal" in expression &&
        expression.literal.literal_type === "number" &&
        /^\d+$/.test(expression.literal.value)
      ) {
        return Math.max(position, Number(expression.literal.value));
      }
      return position;
    }, 0) ?? 0;
  for (const [index, expression] of expressions.entries()) {
    const name =
      "column" in expression
        ? expression.column.name.name.toLowerCase()
        : "alias" in expression
          ? expression.alias.alias.name.toLowerCase()
          : undefined;
    if (name === undefined) continue;
    const duplicate = projected.has(name);
    projected.add(name);
    if (duplicate) removable.delete(name);

    // Only remove unambiguous source column references. Authored expressions and aliases
    // may share an output name with a source column and need to stay editable as SQL.
    if (!canMapItems || duplicate || !("column" in expression) || index < lastSortPosition) continue;
    const table = expression.column.table?.name.toLowerCase();
    if (table && table !== qualifier) continue;
    const previous = commas[index - 1];
    const next = commas[index];
    const item = tokens.slice(previous === undefined ? firstItemIndex : previous + 1, next ?? fromIndex);
    if (table ? item.length !== 3 || item[1].text !== "." : item.length !== 1) continue;
    removable.set(name, {
      index,
      tokens: item,
      previousComma: tokens[previous],
      nextComma: tokens[next],
      nextColumn: next !== undefined && next + 1 < fromIndex ? tokens[next + 1] : undefined,
    });
  }

  const { from, to } = last;
  const firstOffset = tokens[firstItemIndex].from;
  const firstLinePrefix = sql.slice(sql.lastIndexOf("\n", firstOffset - 1) + 1, firstOffset);
  const multiline = sql.slice(tokens[0].to, tokens[fromIndex].from).includes("\n");
  const indent = /^[ \t]*$/.test(firstLinePrefix) ? firstLinePrefix : "  ";
  return {
    table: source.table.name.name,
    selectEnd: tokens[0].to,
    wildcard,
    projected,
    removable,
    expressionCount: query.expressions.length,
    from,
    to,
    indent,
    multiline,
    trailingComma,
    fromKeyword: tokens[fromIndex].from,
  };
}

export type ColumnProjection = NonNullable<ReturnType<typeof readColumnProjection>>;

export function removeColumnProjections(sql: string, plan: ColumnProjection, names: string[]) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const columns = [...plan.removable].filter(([name]) => wanted.has(name)).map(([, column]) => column);
  const removedPositions = new Set(columns.map(({ index }) => index));
  let lastRetained = plan.expressionCount - 1;
  while (removedPositions.has(lastRetained)) lastRetained--;

  return columns.flatMap(({ index, tokens, previousComma, nextComma, nextColumn }) => {
    const first = tokens[0];
    const last = tokens[tokens.length - 1];
    const replaceWithStar = lastRetained < 0 && index === 0;
    // Items before a retained column consume the comma after them.
    // A removed suffix consumes the commas before its items.
    const removeAfter = lastRetained < 0 || index < lastRetained;
    const separator = removeAfter ? nextComma : previousComma;
    const from = removeAfter ? first.from : (previousComma?.from ?? first.from);
    const to = removeAfter ? (nextColumn?.from ?? nextComma?.to ?? last.to) : last.to;
    const removed = [...tokens, ...(separator ? [separator] : [])].sort((a, b) => a.from - b.from);

    // Keep the surrounding layout by deleting one contiguous range when it has no comments.
    let end = from;
    const hasComments =
      removed.some((token) => {
        const gap = sql.slice(end, token.from);
        end = token.to;
        return gap.trim() !== "";
      }) || sql.slice(end, to).trim() !== "";
    if (!hasComments) return [{ from, to, insert: replaceWithStar ? "*" : "" }];
    return removed.map((token) => ({
      from: token.from,
      to: token.to,
      insert: replaceWithStar && token === first ? "*" : "",
    }));
  });
}

export function columnProjectionChanges(sql: string, plan: ColumnProjection, names: string[]) {
  if (!names.length) return [];
  const identifiers = names.map((name) =>
    /^[a-z_][a-z0-9_]*$/.test(name) && !keywords.has(name) ? name : quoteIdentifier(name)
  );
  const separator = plan.multiline ? "\n" + plan.indent : " ";
  const list = identifiers.join("," + separator);
  if (plan.wildcard) return [{ from: plan.from, to: plan.to, insert: list }];

  // Keep a trailing comment attached to the expression it describes.
  if (sql.slice(plan.to, plan.fromKeyword).trim()) {
    const changes = plan.trailingComma ? [] : [{ from: plan.to, insert: "," }];
    const lineStart = sql.lastIndexOf("\n", plan.fromKeyword - 1) + 1;
    const startsLine = /^[ \t]*$/.test(sql.slice(lineStart, plan.fromKeyword));
    if (startsLine) {
      changes.push({ from: lineStart, insert: plan.indent + list + "\n" });
    } else {
      changes.push({ from: plan.fromKeyword, insert: " " + list + " " });
    }
    return changes;
  }
  return [{ from: plan.to, insert: (plan.trailingComma ? "" : ",") + separator + list }];
}
