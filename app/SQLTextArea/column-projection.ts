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
  const sortTerms: number[] = [];
  let firstItemIndex = /^(DISTINCT|ALL)$/.test(tokens[1].text) ? 2 : 1;
  for (const [index, token] of tokens.entries()) {
    if (token.text === "SELECT" && index > 0) return null;
    if (token.text === "FROM" && depth === 0) {
      if (fromIndex !== -1) return null;
      fromIndex = index;
    }
    if (token.text === "," && depth === 0 && fromIndex === -1) commas.push(index);
    if (depth === 0 && fromIndex !== -1) {
      if (token.text === "ORDER" && tokens[index + 1]?.text === "BY") sortTerms.push(index + 2);
      if (token.text === "," && sortTerms.length) sortTerms.push(index + 1);
    }
    if (["(", "[", "{"].includes(token.text)) depth++;
    if ([")", "]", "}"].includes(token.text)) depth--;
    if (query.distinct_on && firstItemIndex === 2 && depth === 0 && token.text === ")") firstItemIndex = index + 1;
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
  const positions = new Map<string, number[]>();
  const removable = new Map<string, RemovableColumn>();
  const qualifier = (source.table.alias ?? source.table.name).name.toLowerCase();
  const trailingComma = last.text === ",";
  const canMapItems = commas.length + (trailingComma ? 0 : 1) === query.expressions.length;
  const items = canMapItems
    ? expressions.map((_, index) => {
        const commaIndex = commas[index];
        return {
          first: tokens[index ? commas[index - 1] + 1 : firstItemIndex],
          last: tokens[(commaIndex ?? fromIndex) - 1],
          comma: commaIndex !== undefined ? tokens[commaIndex] : undefined,
        };
      })
    : [];
  // Keep the sort key attached to its column when the SELECT list moves.
  const sortPositions: { token: ProjectionToken; position: number }[] = [];
  // Removing an earlier item would shift the meaning of ORDER BY <position>.
  const lastSortPosition =
    query.order_by?.expressions.reduce((position, order, index) => {
      let first = sortTerms[index];
      let expression = order.this;
      while ("paren" in expression) {
        first++;
        expression = expression.paren.this;
      }
      if (
        "literal" in expression &&
        expression.literal.literal_type === "number" &&
        /^\d+$/.test(expression.literal.value)
      ) {
        const ordinal = Number(expression.literal.value);
        if (tokens[first]?.text !== expression.literal.value) return Infinity;
        sortPositions.push({ token: tokens[first], position: ordinal });
        return Math.max(position, ordinal);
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
    if (canMapItems) {
      const indices = positions.get(name);
      if (indices) indices.push(index);
      else positions.set(name, [index]);
    }
    if (duplicate) removable.delete(name);

    // Only remove unambiguous source column references. Authored expressions and aliases
    // may share an output name with a source column and need to stay editable as SQL.
    if (!canMapItems || query.distinct_on || duplicate || !("column" in expression) || index < lastSortPosition)
      continue;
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
    positions,
    sortPositions,
    canShift: Number.isFinite(lastSortPosition),
    removable,
    items,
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

function endOfInlineComments(sql: string, start: number, limit: number) {
  let end = start;
  let cursor = start;
  while (cursor < limit) {
    if (sql[cursor] === " " || sql[cursor] === "\t") {
      cursor++;
    } else if (sql.startsWith("--", cursor)) {
      const newline = sql.indexOf("\n", cursor);
      return newline < 0 ? limit : Math.min(newline, limit);
    } else if (sql.startsWith("/*", cursor)) {
      let depth = 1;
      cursor += 2;
      while (depth && cursor < limit) {
        if (sql.startsWith("/*", cursor)) {
          depth++;
          cursor += 2;
        } else if (sql.startsWith("*/", cursor)) {
          depth--;
          cursor += 2;
        } else cursor++;
      }
      end = cursor;
    } else break;
  }
  return end;
}

function projectionSlots(sql: string, plan: ColumnProjection) {
  // Keep the whitespace of each slot. A comment on the comma's line travels with
  // the preceding expression; standalone comments introduce the following one.
  let boundary = plan.items[0].first.from;
  return plan.items.map(({ first, last, comma }, i) => {
    const from = boundary + sql.slice(boundary, first.from).search(/\S|$/);
    const end = comma?.to ?? last.to;
    boundary = endOfInlineComments(sql, end, plan.items[i + 1]?.first.from ?? plan.fromKeyword);
    return { from, to: boundary, last, comma };
  });
}

export function moveColumnProjection(
  sql: string,
  plan: ColumnProjection,
  name: string,
  target: string,
  after: boolean
) {
  const source = plan.positions.get(name.toLowerCase());
  const destination = plan.positions.get(target.toLowerCase())?.[0];
  if (!plan.canShift || !source || destination === undefined || source.includes(destination)) return [];
  const slots = projectionSlots(sql, plan);
  const moved = new Set(source.map((index) => slots[index]));
  const order = slots.filter((slot) => !moved.has(slot));
  order.splice(order.indexOf(slots[destination]) + Number(after), 0, ...moved);
  const changes = slots.flatMap((slot, i) => {
    const item = order[i];
    if (item === slot) return [];
    let insert = sql.slice(item.from, item.to);
    if (item.comma && !slot.comma) {
      insert = (sql.slice(item.from, item.comma.from) + sql.slice(item.comma.to, item.to)).trimEnd();
    } else if (!item.comma && slot.comma) {
      insert = sql.slice(item.from, item.last.to) + "," + sql.slice(item.last.to, item.to);
    }
    // A moved line comment needs a line break even in a single-line destination.
    const gap = sql.slice(slot.to, slots[i + 1]?.from ?? plan.fromKeyword);
    if (sql.slice(item.last.to, item.to).includes("--") && !gap.includes("\n")) insert += "\n" + plan.indent;
    if (i === 0 && /\w/.test(sql[slot.from - 1]) && /^\w/.test(insert)) insert = " " + insert;
    if (slot.to === plan.fromKeyword && /\w$/.test(insert)) insert += " ";
    return [{ from: slot.from, to: slot.to, insert }];
  });
  for (const { token, position } of plan.sortPositions) {
    if (position < 1 || position > slots.length) continue;
    const updated = order.indexOf(slots[position - 1]) + 1;
    if (position !== updated) changes.push({ from: token.from, to: token.to, insert: String(updated) });
  }
  return changes;
}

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

function columnIdentifier(name: string) {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !keywords.has(name) ? name : quoteIdentifier(name);
}

export function columnProjectionChanges(sql: string, plan: ColumnProjection, names: string[], order = names) {
  if (!names.length) return [];
  const separator = plan.multiline ? "\n" + plan.indent : " ";
  const wanted = new Set(names);
  if (plan.wildcard) {
    const list = order
      .filter((name) => wanted.has(name))
      .map(columnIdentifier)
      .join("," + separator);
    return [{ from: plan.from, to: plan.to, insert: list }];
  }

  const changes: { from: number; to?: number; insert: string }[] = [];
  const pending: string[] = [];
  const slots = plan.items.length && plan.canShift ? projectionSlots(sql, plan) : [];
  const insertedBefore = new Map<number, number>();
  for (const name of order) {
    if (wanted.has(name)) pending.push(columnIdentifier(name));
    const index = plan.positions.get(name.toLowerCase())?.[0];
    const slot = index === undefined ? undefined : slots[index];
    if (pending.length && slot && index !== undefined) {
      const gap = /\w/.test(sql[slot.from - 1]) ? " " : "";
      changes.push({ from: slot.from, insert: gap + pending.join("," + separator) + "," + separator });
      insertedBefore.set(index, pending.length);
      pending.length = 0;
    }
  }
  const list = pending.join("," + separator);
  if (list) changes.push(...appendProjection(sql, plan, separator, list));
  for (const { token, position } of plan.sortPositions) {
    let updated = position;
    for (const [index, count] of insertedBefore) if (index < position) updated += count;
    if (updated !== position) changes.push({ from: token.from, to: token.to, insert: String(updated) });
  }
  return changes;
}

function appendProjection(sql: string, plan: ColumnProjection, separator: string, list: string) {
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
