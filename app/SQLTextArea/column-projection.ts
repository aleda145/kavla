import { ast, Dialect, parse } from "@polyglot-sql/sdk";
import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import { DuckDBDialect } from "./duckdb-dialect";
import { mapKnobParameters } from "../Knob/knobSQL";
import { quoteIdentifier } from "../src/duckdb/sql";
import { queryTokens } from "./query-tokens";
import { findPickerScopes, scopedParseInput } from "./picker-scope";

const keywords = new Set(DuckDBDialect.spec.keywords?.toLowerCase().split(/\s+/));

export type ProjectionToken = { from: number; to: number; text: string };
export type PickerExpression = { id: string; label: string; sql: string; sourceColumn: string; aliased: boolean };
// A SQL identifier cannot contain NUL. Keep authored rows distinct even when
// their alias matches an input name or two expressions differ only in case.
export const projectionKey = (name: string) => (name.startsWith("\0") ? name : name.toLowerCase());

// Store the spelling of identifiers and literals, but let formatting change keyword case and whitespace.
function expressionTokens(raw: string) {
  return (
    queryTokens(raw)?.map(({ from, to }) => {
      const text = raw.slice(from, to);
      return keywords.has(text.toLowerCase()) ? text.toUpperCase() : text;
    }) ?? [raw]
  );
}

export function savedProjectionName(name: string): string {
  // Older documents used the full expression text as their picker key.
  if (!name.startsWith('\0["')) return name;
  try {
    const [raw, occurrence] = JSON.parse(name.slice(1));
    if (typeof raw === "string" && Number.isInteger(occurrence))
      return "\0" + JSON.stringify([expressionTokens(raw), occurrence]);
  } catch {
    // An unrecognized metadata key has no corresponding picker row.
  }
  return name;
}

type SourceStar = {
  relation?: string;
  from: number;
  to: number;
  star: ProjectionToken;
  modifier: ProjectionToken[];
  excluded: string[];
};

type RemovableColumn = {
  index: number;
  tokens: ProjectionToken[];
  previousComma?: ProjectionToken;
  nextComma?: ProjectionToken;
  nextColumn?: ProjectionToken;
};

function parseColumnProjection(sql: string, columns?: { name: string }[]) {
  // Keep offsets identical when making Kavla's knobs parseable.
  const withKnobs = sql.includes("{") ? mapKnobParameters(sql, (name) => "0".repeat(name.length + 2)) : sql;
  const input = withKnobs.replaceAll("\r", "\n");
  const statement = queryTokens(input);
  if (!statement) return null;
  let depth = 0;
  const select = statement.findIndex(({ text }) => {
    if (text === "(") depth++;
    if (text === ")") depth--;
    return depth === 0 && text === "SELECT";
  });
  if (select < 0) return null;
  const tokens = statement.slice(select);
  const scopes = findPickerScopes(statement);
  let parserInput = input;
  let parsed = parse(input, Dialect.DuckDB);
  if (!parsed.success) {
    // Let a freshly typed BY open its picker before the user supplies a first key.
    // Mask only empty outer clauses, keeping every editor offset intact.
    let repaired = input;
    let nesting = 0;
    for (const [i, token] of tokens.entries()) {
      if (
        !nesting &&
        ["ORDER", "GROUP"].includes(token.text) &&
        tokens[i + 1]?.text === "BY" &&
        (!tokens[i + 2] ||
          [";", "ORDER", "LIMIT", "OFFSET", "FETCH", "HAVING", "WINDOW", "QUALIFY"].includes(tokens[i + 2].text))
      ) {
        const end = tokens[i + 1].to;
        repaired = repaired.slice(0, token.from) + " ".repeat(end - token.from) + repaired.slice(end);
      }
      if (["(", "[", "{"].includes(token.text)) nesting++;
      if ([")", "]", "}"].includes(token.text)) nesting--;
    }
    parserInput = repaired;
    repaired = scopedParseInput(repaired, scopes);
    if (repaired !== input) parsed = parse(repaired, Dialect.DuckDB);
  }
  const root = parsed.ast?.[0];
  if (!parsed.success || parsed.ast?.length !== 1 || !root || !("select" in root)) return null;
  const query: ast.ExpressionInner<"select"> = root.select;
  if (query.into) return null;
  const firstSource = query.from?.expressions[0];
  const singleInput =
    firstSource &&
    "table" in firstSource &&
    query.from?.expressions.length === 1 &&
    !query.with &&
    !query.joins.length &&
    !query.lateral_views.length &&
    !firstSource.table.catalog &&
    !firstSource.table.schema &&
    !firstSource.table.column_aliases?.length;
  const source = singleInput ? firstSource.table : undefined;
  // Only accept one outer FROM. A FROM inside EXTRACT(...) is part of the expression.
  let fromIndex = -1;
  const commas: number[] = [];
  const sortTerms: number[] = [];
  const groupTerms: number[] = [];
  let firstItemIndex = /^(DISTINCT|ALL)$/.test(tokens[1]?.text) ? 2 : 1;
  for (const [index, token] of tokens.entries()) {
    if (token.text === "SELECT" && depth === 0 && index > 0) return null;
    if (token.text === "FROM" && depth === 0) {
      if (fromIndex !== -1) return null;
      fromIndex = index;
    }
    if (
      !firstSource &&
      depth === 0 &&
      fromIndex === -1 &&
      ["WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "QUALIFY", "WINDOW", ";"].includes(token.text)
    )
      fromIndex = index;
    if (token.text === "," && depth === 0 && fromIndex === -1) commas.push(index);
    if (depth === 0 && fromIndex !== -1) {
      if (token.text === "ORDER" && tokens[index + 1]?.text === "BY") sortTerms.push(index + 2);
      if (token.text === "," && sortTerms.length) sortTerms.push(index + 1);
      if (token.text === "GROUP" && tokens[index + 1]?.text === "BY") groupTerms.push(index + 2);
      if (token.text === "," && groupTerms.length && !sortTerms.length) groupTerms.push(index + 1);
    }
    if (["(", "[", "{"].includes(token.text)) depth++;
    if ([")", "]", "}"].includes(token.text)) depth--;
    if (query.distinct_on && firstItemIndex === 2 && depth === 0 && token.text === ")") firstItemIndex = index + 1;
  }
  if (!firstSource && fromIndex === -1) {
    fromIndex = tokens.length;
    tokens.push({ from: sql.length, to: sql.length, text: "" });
  }
  if (fromIndex < 2) return null;

  const last = tokens[fromIndex - 1];
  const expressions = query.expressions.map((item) => {
    while ("annotated" in item) item = item.annotated.this;
    return item;
  });
  const wildcard =
    expressions.length === 1 && "star" in expressions[0] && !expressions[0].star.table && last.text === "*";
  if (wildcard) {
    // Replace only a bare star, never a qualified or modified expansion.
    if (firstItemIndex !== fromIndex - 1) return null;
  } else if (ast.findFirst(root, (node) => "function" in node && node.function.name.toLowerCase() === "columns")) {
    return null;
  }

  const projected = new Set<string>();
  const authored = new Map<string, PickerExpression>();
  const dependencies: { alias: number; reader: number }[] = [];
  const occurrences = new Map<string, number>();
  const stars: { from: number; to: number }[] = [];
  let sourceStar: SourceStar | undefined;
  const starCount = expressions.filter((item) => "star" in item).length;
  const inputs = columns && new Set(columns.map(({ name }) => name.toLowerCase()));
  const positions = new Map<string, number[]>();
  const removable = new Map<string, RemovableColumn[]>();
  const qualifier = source && (source.alias ?? source.name).name.toLowerCase();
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
  let canShift = true;
  const recordOrdinal = (expression: ast.Expression, first: number, grouping: boolean) => {
    while ("paren" in expression) {
      first++;
      expression = expression.paren.this;
    }
    if (
      "literal" in expression &&
      expression.literal.literal_type === "number" &&
      /^\d+$/.test(expression.literal.value)
    ) {
      if (tokens[first]?.text !== expression.literal.value) {
        canShift = false;
        return;
      }
      const ordinal = Number(expression.literal.value);
      sortPositions.push({ token: tokens[first], position: ordinal });
    } else if (
      grouping &&
      ast.findFirst(expression, (node) => "literal" in node && node.literal.literal_type === "number")
    ) {
      canShift = false;
    }
  };
  query.order_by?.expressions.forEach((order, index) => recordOrdinal(order.this, sortTerms[index], false));
  query.group_by?.expressions.forEach((group, index) => recordOrdinal(group, groupTerms[index], true));
  for (const [index, expression] of expressions.entries()) {
    const slot = items[index];
    if ("star" in expression) {
      const { table, except, replace, rename } = expression.star;
      if (!slot || replace || rename || (table && qualifier && table.name.toLowerCase() !== qualifier)) return null;
      const start = index ? commas[index - 1] + 1 : firstItemIndex;
      const starTokens = tokens.slice(start, commas[index] ?? fromIndex);
      const starIndex = starTokens.findIndex((token) => token.text === "*");
      if (starIndex < 0) return null;
      if (except && (starCount !== 1 || starTokens[starIndex + 1]?.text !== "EXCLUDE")) return null;
      if (starCount === 1) {
        sourceStar = {
          relation: table?.name,
          from: slot.first.from,
          to: slot.last.to,
          star: starTokens[starIndex],
          modifier: starTokens.slice(starIndex + 1),
          excluded: except?.map(({ name }) => name) ?? [],
        };
      }
      if (!wildcard && !except) stars.push({ from: slot.first.from, to: slot.last.to });
      continue;
    }
    let name: string;
    if (
      "column" in expression &&
      source &&
      (!inputs || inputs.has(expression.column.name.name.toLowerCase())) &&
      (!expression.column.table || expression.column.table.name.toLowerCase() === qualifier)
    ) {
      name = expression.column.name.name.toLowerCase();
    } else {
      if (!slot) return null;
      const raw = sql.slice(slot.first.from, slot.last.to);
      const parts = expressionTokens(raw);
      const signature = JSON.stringify(parts);
      const occurrence = occurrences.get(signature) ?? 0;
      occurrences.set(signature, occurrence + 1);
      name = "\0" + JSON.stringify([parts, occurrence]);
      const aliased = "alias" in expression;
      const operand = aliased ? expression.alias.this : expression;
      authored.set(name, {
        id: name,
        sql: raw,
        label: aliased ? expression.alias.alias.name : raw,
        sourceColumn: "column" in operand ? operand.column.name.name : "",
        aliased,
      });
    }
    projected.add(name);
    if (canMapItems) {
      const indices = positions.get(name);
      if (indices) indices.push(index);
      else positions.set(name, [index]);
    }
    if (!slot) continue;
    const previous = commas[index - 1];
    const next = commas[index];
    const item = tokens.slice(previous === undefined ? firstItemIndex : previous + 1, next ?? fromIndex);
    const entries = removable.get(name) ?? [];
    entries.push({
      index,
      tokens: authored.has(name) ? [{ from: slot.first.from, to: slot.last.to, text: authored.get(name)!.sql }] : item,
      previousComma: tokens[previous],
      nextComma: tokens[next],
      nextColumn: next !== undefined && next + 1 < fromIndex ? tokens[next + 1] : undefined,
    });
    removable.set(name, entries);
  }
  // A reordered expression must still follow the alias it reads.
  if (authored.size) {
    const referenced = new Map<string, Set<number>>();
    for (const [index, item] of expressions.entries()) {
      for (const node of ast.getColumns(item)) {
        if (!("column" in node) || node.column.table) continue;
        const key = node.column.name.name.toLowerCase();
        const readers = referenced.get(key);
        if (readers) readers.add(index);
        else referenced.set(key, new Set([index]));
      }
    }
    for (const entry of authored.values()) {
      const alias = entry.label.toLowerCase();
      const index = positions.get(entry.id)?.[0];
      if (!entry.aliased || inputs?.has(alias) || index === undefined) continue;
      for (const reader of referenced.get(alias) ?? []) {
        if (reader > index) dependencies.push({ alias: index, reader });
      }
    }
  }

  const { from, to } = last;
  const firstOffset = tokens[firstItemIndex].from;
  const firstLinePrefix = sql.slice(sql.lastIndexOf("\n", firstOffset - 1) + 1, firstOffset);
  const multiline = sql.slice(tokens[0].to, tokens[fromIndex].from).includes("\n");
  const indent = /^[ \t]*$/.test(firstLinePrefix) ? firstLinePrefix : "  ";
  return {
    sql,
    scopes,
    parserInput,
    query,
    tokens,
    authored,
    dependencies,
    stars,
    sourceStar,
    table: source?.name.name ?? "",
    selectEnd: tokens[0].to,
    wildcard,
    projected,
    positions,
    sortPositions,
    canShift,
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

export function readRawColumnProjection(sql: string, columns?: { name: string }[]) {
  const plan = parseColumnProjection(sql, columns);
  return plan && { ...plan, expansion: null };
}

export function readColumnProjection(sql: string, columns?: { name: string }[], expandWildcard = false) {
  const plan = parseColumnProjection(sql, columns);
  if (!plan) return null;
  const stars = expandWildcard && plan.wildcard ? [{ from: plan.from, to: plan.to }] : plan.stars;
  if (!stars.length || !columns?.length) return { ...plan, expansion: null };
  const changes = stars.map(({ from, to }) => {
    const qualifier = sql.slice(from, to - 1);
    const list = columns.map(({ name }) => qualifier + columnIdentifier(name)).join(", ");
    const before = /\w/.test(sql[from - 1] ?? "") && /^\w/.test(list) ? " " : "";
    const after = /\w$/.test(list) && /\w/.test(sql[to] ?? "") ? " " : "";
    return { from, to, insert: before + list + after };
  });
  let expanded = sql;
  for (const { from, to, insert } of changes.slice().reverse())
    expanded = expanded.slice(0, from) + insert + expanded.slice(to);
  const result = parseColumnProjection(expanded, columns);
  return result && { ...result, expansion: ChangeSet.of(changes, sql.length) };
}

export type ColumnProjection = NonNullable<ReturnType<typeof readColumnProjection>>;

export function pickerExpressionProfile(plan: ColumnProjection, expression: PickerExpression, order: string[]) {
  let active = plan;
  if (!active.authored.has(expression.id)) {
    const expressions = new Map([[expression.id, expression]]);
    const changes = columnProjectionChanges(plan.sql, plan, [expression.id], order, expressions);
    const restored = ChangeSet.of(changes, plan.sql.length).apply(Text.of(plan.sql.split("\n")));
    active = readColumnProjection(restored.toString()) ?? plan;
  }
  const index = active.positions.get(expression.id)?.[0];
  const label = expression.label.toLowerCase();
  const collision =
    active.projected.has(label) ||
    [...active.authored.values()].some((other) => other.id !== expression.id && other.label.toLowerCase() === label);
  if (index === undefined || (expression.aliased && !collision)) return { sql: active.sql, name: expression.label };
  // Give an anonymous or duplicate output a unique name only in the profiling query.
  let name = "kavla_picker_value";
  while (active.sql.toLowerCase().includes(name)) name += "_";
  const last = active.items[index].last;
  const before = active.sql.slice(0, expression.aliased ? last.from : last.to);
  const rest = active.sql.slice(last.to);
  return { name, sql: before + (expression.aliased ? "" : " AS ") + name + (/^\w/.test(rest) ? " " : "") + rest };
}

export function pickerDocumentChanges(plan: ColumnProjection, changes: ChangeSpec) {
  const expansion = plan.expansion;
  if (!expansion) return changes;
  const edit = ChangeSet.of(changes, plan.sql.length);
  let editsWildcard = false;
  expansion.iterChangedRanges((_, __, start, end) => {
    edit.iterChangedRanges((from, to) => {
      if (from < end && to > start) editsWildcard = true;
    });
  });
  // Editing only a derived column should keep the original * live.
  return editsWildcard ? expansion.compose(edit) : edit.map(expansion.invertedDesc);
}

export function endOfInlineComments(sql: string, start: number, limit: number) {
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

type ListLayout = Pick<ColumnProjection, "items" | "fromKeyword" | "indent">;

function projectionSlots(sql: string, plan: ListLayout) {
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
  const source = plan.positions.get(projectionKey(name));
  const destination = plan.positions.get(projectionKey(target))?.[0];
  if (!plan.canShift || !source || destination === undefined || source.includes(destination)) return [];
  const slots = projectionSlots(sql, plan);
  const moved = new Set(source.map((index) => slots[index]));
  const order = slots.filter((slot) => !moved.has(slot));
  order.splice(order.indexOf(slots[destination]) + Number(after), 0, ...moved);
  if (plan.dependencies.length) {
    const rank = new Map(order.map((slot, index) => [slot, index]));
    if (plan.dependencies.some(({ alias, reader }) => rank.get(slots[alias])! > rank.get(slots[reader])!)) return [];
  }
  const changes = reorderSlots(sql, plan, slots, order);
  for (const { token, position } of plan.sortPositions) {
    if (position < 1 || position > slots.length) continue;
    const updated = order.indexOf(slots[position - 1]) + 1;
    if (position !== updated) changes.push({ from: token.from, to: token.to, insert: String(updated) });
  }
  return changes;
}

export function reorderKeyTerms(sql: string, layout: ListLayout, indices: number[]) {
  const slots = projectionSlots(sql, layout);
  return reorderSlots(
    sql,
    layout,
    slots,
    indices.map((index) => slots[index])
  );
}

function reorderSlots(sql: string, plan: ListLayout, slots: ReturnType<typeof projectionSlots>, order: typeof slots) {
  return slots.flatMap((slot, i) => {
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
    if (slot.to === plan.fromKeyword && /\w$/.test(insert) && /^\w/.test(sql.slice(slot.to))) insert += " ";
    return [{ from: slot.from, to: slot.to, insert }];
  });
}

export function removeColumnProjections(sql: string, plan: ColumnProjection, names: string[]) {
  const wanted = new Set(names.map(projectionKey));
  const columns = [...plan.removable].filter(([name]) => wanted.has(name)).flatMap(([, entries]) => entries);
  const removedPositions = new Set(columns.map(({ index }) => index));
  let lastRetained = plan.expressionCount - 1;
  while (removedPositions.has(lastRetained)) lastRetained--;

  const changes = columns.flatMap(({ index, tokens, previousComma, nextComma, nextColumn }) => {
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
  for (const { token, position } of plan.sortPositions) {
    if (position > plan.expressionCount || removedPositions.has(position - 1)) continue;
    const shift = columns.filter(({ index }) => index < position - 1).length;
    if (shift) changes.push({ from: token.from, to: token.to, insert: String(position - shift) });
  }
  return changes;
}

export function columnIdentifier(name: string) {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !keywords.has(name) ? name : quoteIdentifier(name);
}

export function columnProjectionChanges(
  sql: string,
  plan: ColumnProjection,
  names: string[],
  order = names,
  expressions = plan.authored
) {
  if (!names.length) return [];
  const separator = plan.multiline ? "\n" + plan.indent : " ";
  const wanted = new Set(names);
  const render = (name: string) => expressions.get(name)?.sql ?? columnIdentifier(name);
  if (plan.wildcard) {
    const list = order
      .filter((name) => wanted.has(name))
      .map(render)
      .join("," + separator);
    const before = /\w/.test(sql[plan.from - 1] ?? "") && /^\w/.test(list) ? " " : "";
    const after = /\w$/.test(list) && /\w/.test(sql[plan.to] ?? "") ? " " : "";
    return [{ from: plan.from, to: plan.to, insert: before + list + after }];
  }

  const changes: { from: number; to?: number; insert: string }[] = [];
  const pending: string[] = [];
  const slots = plan.items.length && plan.canShift ? projectionSlots(sql, plan) : [];
  const insertedBefore = new Map<number, number>();
  for (const name of order) {
    if (wanted.has(name)) pending.push(render(name));
    const index = plan.positions.get(projectionKey(name))?.[0];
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
  const end = endOfInlineComments(sql, plan.to, plan.fromKeyword);
  if (end > plan.to) {
    const suffix = /^\w/.test(sql.slice(end)) ? " " : "";
    const changes = plan.trailingComma ? [] : [{ from: plan.to, insert: "," }];
    changes.push({ from: end, insert: "\n" + plan.indent + list + suffix });
    return changes;
  }
  const suffix = /^\w/.test(sql.slice(plan.to)) ? " " : "";
  return [{ from: plan.to, insert: (plan.trailingComma ? "" : ",") + separator + list + suffix }];
}
