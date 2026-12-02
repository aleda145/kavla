import { ast, Dialect, generate } from "@polyglot-sql/sdk";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import {
  columnIdentifier,
  reorderKeyTerms,
  type ColumnProjection,
  type PickerExpression,
  type ProjectionToken,
} from "./column-projection";

export type KeyClause = "group" | "order";
export type PickerMode = "select" | KeyClause;
export const pickerLabels = { select: "SELECT", group: "GROUP BY", order: "ORDER BY" } as const;

type Field = { name: string; type: string };
type SourceField = Field & { relation: string; tableName?: string; sourceName?: string };
type Select = ast.ExpressionInner<"select">;
export type KeyRow = {
  name: string;
  label: string;
  type: string;
  insert: string;
  expression?: PickerExpression;
  field?: SourceField;
  unavailable?: string;
};
type Term = {
  id: string;
  tokens: ProjectionToken[];
  direction?: ProjectionToken;
  nulls?: ProjectionToken;
  raw: string;
};
type Layout = {
  keyword?: ProjectionToken;
  by?: ProjectionToken;
  terms: ProjectionToken[][];
  commas: ProjectionToken[];
  insertAt: number;
  before: boolean;
};

// Read only the outer comma list. Nested ORDER BYs belong to windows, functions or subqueries.
export function keyClauseLayout(plan: ColumnProjection, kind: KeyClause): Layout {
  const keyword = kind === "order" ? "ORDER" : "GROUP";
  const following =
    kind === "order"
      ? ["LIMIT", "OFFSET", "FETCH"]
      : ["HAVING", "WINDOW", "QUALIFY", "ORDER", "LIMIT", "OFFSET", "FETCH"];
  const layout: Layout = { terms: [], commas: [], insertAt: plan.selectEnd, before: false };
  let depth = 0;
  let term: ProjectionToken[] = [];
  for (let i = 0; i < plan.tokens.length; i++) {
    const token = plan.tokens[i];
    if (!token.text || (depth === 0 && token.text === ";")) break;
    const atClause = depth === 0 && token.from >= plan.to && plan.tokens[i - 1]?.text !== ".";
    if (atClause && token.text === keyword && plan.tokens[i + 1]?.text === "BY") {
      layout.keyword = token;
      layout.by = plan.tokens[++i];
      continue;
    }
    if (atClause && following.includes(token.text) && (token.text !== "ORDER" || plan.tokens[i + 1]?.text === "BY")) {
      layout.insertAt = token.from;
      layout.before = true;
      break;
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
    layout.insertAt = token.to;
  }
  if (term.length) layout.terms.push(term);
  return layout;
}

function sourceFields(query: Select, registry: SchemaRegistry, inherited = new Map<string, Field[]>()): SourceField[] {
  const local = new Map(inherited);
  function outputs(select: Select): Field[] {
    const fields = sourceFields(select, registry, local);
    return select.expressions.flatMap((item) => {
      if ("star" in item) {
        if (item.star.except || item.star.replace || item.star.rename) return [];
        const relation = item.star.table?.name.toLowerCase();
        return fields.filter((field) => !relation || field.relation.toLowerCase() === relation);
      }
      if ("alias" in item) return [{ name: item.alias.alias.name, type: "" }];
      if ("column" in item) return [{ name: item.column.name.name, type: "" }];
      return [];
    });
  }
  for (const cte of query.with?.ctes ?? []) {
    const fields = cte.columns.length
      ? cte.columns.map(({ name }) => ({ name, type: "" }))
      : "select" in cte.this
        ? outputs(cte.this.select)
        : [];
    local.set(cte.alias.name.toLowerCase(), fields);
  }
  return [...(query.from?.expressions ?? []), ...query.joins.map((join) => join.this)].flatMap(
    (node): SourceField[] => {
      if ("table" in node) {
        const table = node.table;
        const name = table.name.name;
        const relation = table.alias?.name ?? name;
        const path = [table.catalog?.name, table.schema?.name, name].filter(Boolean).join(".").toLowerCase();
        const cte = local.get(path);
        const matches = Object.values(registry).filter((entry) => entry.tableName.toLowerCase() === path);
        const entry = !cte && matches.length === 1 ? matches[0] : undefined;
        return (cte ?? entry?.columns ?? []).map((field, i) => ({
          ...field,
          name: table.column_aliases?.[i]?.name ?? field.name,
          relation,
          tableName: entry?.tableName,
          sourceName: field.name,
        }));
      }
      if ("subquery" in node && "select" in node.subquery.this) {
        return outputs(node.subquery.this.select).map((field, i) => ({
          ...field,
          name: node.subquery.column_aliases?.[i]?.name ?? field.name,
          relation: node.subquery.alias?.name ?? "",
        }));
      }
      return [];
    }
  );
}

function scalarGroupKey(item: ast.Expression) {
  return (
    !ast.getAggregateFunctions(item).length &&
    !ast.findFirst(
      item,
      (node) =>
        "window_function" in node ||
        "subquery" in node ||
        "select" in node ||
        ("function" in node && ["unnest", "grouping", "grouping_id"].includes(node.function.name.toLowerCase()))
    )
  );
}

function groupsRows(item: ast.Expression) {
  const aggregateTypes = new Set(ast.getAggregateFunctions(item).map(ast.getExprType));
  if (!aggregateTypes.size) return false;
  let subquery = 0;
  let grouped = false;
  ast.walk(item, {
    enter(node, parent) {
      if ("select" in node) subquery++;
      const windowCall = parent && "window_function" in parent && parent.window_function.this === node;
      if (!subquery && !windowCall && aggregateTypes.has(ast.getExprType(node))) grouped = true;
    },
    leave(node) {
      if ("select" in node) subquery--;
    },
  });
  return grouped;
}

function expressionKey(item: ast.Expression) {
  // The same expression can be written with different casing, quoting or whitespace.
  if ("column" in item)
    return JSON.stringify([item.column.table?.name.toLowerCase(), item.column.name.name.toLowerCase()]);
  const rendered = generate([item], Dialect.DuckDB);
  return rendered.sql?.[0];
}

export function readKeyClause(
  plan: ColumnProjection,
  kind: KeyClause,
  registry: SchemaRegistry,
  outputSchema?: Field[] | null,
  unchecked?: Map<string, KeyRow>
) {
  const layout = keyClauseLayout(plan, kind);
  const fields = sourceFields(plan.query, registry);
  if (!fields.length && plan.wildcard && outputSchema) {
    fields.push(...outputSchema.map((field) => ({ ...field, relation: plan.table })));
  }
  const rows = new Map<string, KeyRow>();
  const inputNames = new Map<string, number>();
  for (const field of fields) {
    const name = field.name.toLowerCase();
    inputNames.set(name, (inputNames.get(name) ?? 0) + 1);
  }
  const inputRefs = new Map<string, string>();
  const aliases = new Map<string, string>();
  const earlierAliases = new Set<string>();
  const exprRefs = new Map<string, string>();
  const ordinals: (string | undefined)[] = [];
  const projectedFields = new Map<string, string>();
  const wildcardFields = new Set<string>();
  const outputs = new Map<number, PickerExpression>();
  for (const e of plan.authored.values()) {
    const index = plan.positions.get(e.id)?.[0];
    if (index !== undefined) outputs.set(index, e);
  }
  const aliasNames = new Map<string, number>();
  for (const expression of outputs.values()) {
    if (!expression.aliased) continue;
    const name = expression.label.toLowerCase();
    aliasNames.set(name, (aliasNames.get(name) ?? 0) + 1);
  }
  for (const field of fields) {
    const name = field.name.toLowerCase();
    const ambiguous = inputNames.get(name)! > 1;
    const qualify = field.relation && (ambiguous || aliasNames.has(name));
    const ref = qualify
      ? columnIdentifier(field.relation) + "." + columnIdentifier(field.name)
      : columnIdentifier(field.name);
    const id = "field:" + JSON.stringify([field.relation.toLowerCase(), name]);
    rows.set(id, { name: id, label: qualify ? ref : field.name, type: field.type, insert: ref, field });
    inputRefs.set(JSON.stringify([field.relation.toLowerCase(), name]), id);
    if (!ambiguous) inputRefs.set(JSON.stringify([null, name]), id);
  }
  let knownPositions = true;
  for (const [index, original] of plan.query.expressions.entries()) {
    let item = original;
    while ("annotated" in item) item = item.annotated.this;
    if ("star" in item) {
      const table = item.star.table?.name.toLowerCase();
      const expanded = fields.filter((field) => !table || field.relation.toLowerCase() === table);
      if (
        !expanded.length ||
        (!table && plan.query.joins.some((join) => join.using?.length || join.kind === "Natural"))
      )
        knownPositions = false;
      for (const field of expanded) {
        const id = inputRefs.get(JSON.stringify([field.relation.toLowerCase(), field.name.toLowerCase()]))!;
        wildcardFields.add(id);
        if (knownPositions) ordinals.push(id);
      }
      continue;
    }
    const expression = outputs.get(index);
    const value = "alias" in item ? item.alias.this : item;
    const key = expressionKey(value);
    const groupable =
      scalarGroupKey(value) &&
      ast
        .getColumns(value)
        .every(
          (node) =>
            !("column" in node) ||
            node.column.table ||
            inputNames.has(node.column.name.name.toLowerCase()) ||
            !earlierAliases.has(node.column.name.name.toLowerCase())
        );
    const name = "alias" in item ? item.alias.alias.name : undefined;
    if (name) earlierAliases.add(name.toLowerCase());
    let id = !name && key ? inputRefs.get(key) : undefined;
    if (!id && (kind === "order" || groupable)) {
      const label = name ?? ("column" in value ? value.column.name.name : expression?.label);
      const slot = plan.items[index];
      if (label && slot) {
        id = "output:" + index;
        const raw = plan.sql.slice(slot.first.from, slot.last.to);
        // Ordinals disambiguate duplicate output names and GROUP BY aliases shadowing inputs.
        const ambiguous = name && ((aliasNames.get(name.toLowerCase()) ?? 0) > 1 || inputNames.has(name.toLowerCase()));
        const integer =
          !name && "literal" in value && value.literal.literal_type === "number" && /^\d+$/.test(value.literal.value);
        const insert =
          (ambiguous || integer) && knownPositions ? String(ordinals.length + 1) : name ? columnIdentifier(name) : raw;
        const type =
          (knownPositions ? outputSchema?.[ordinals.length]?.type : undefined) ??
          (key ? rows.get(inputRefs.get(key) ?? "")?.type : undefined) ??
          "";
        rows.set(id, { name: id, label, insert, type, expression });
      }
    }
    if (id && key && !exprRefs.has(key)) exprRefs.set(key, id);
    if (id && name) aliases.set(name.toLowerCase(), id);
    if (id && key && inputRefs.has(key)) projectedFields.set(id, inputRefs.get(key)!);
    if (knownPositions) ordinals.push(id);
  }

  // An aggregate query can sort by every output, plus inputs that survive grouping.
  // Keep the remaining inputs visible and explain why adding one would fail to bind.
  const group = plan.query.group_by;
  if (kind === "order" && (group || plan.query.having || plan.query.expressions.some(groupsRows))) {
    const grouped = new Set(group?.all ? [...projectedFields.values(), ...wildcardFields] : []);
    for (let item of group?.expressions ?? []) {
      while ("paren" in item) item = item.paren.this;
      let id: string | undefined;
      if ("literal" in item && item.literal.literal_type === "number") id = ordinals[Number(item.literal.value) - 1];
      if ("column" in item)
        id = inputRefs.get(expressionKey(item)!) ?? aliases.get(item.column.name.name.toLowerCase());
      if (id) grouped.add(projectedFields.get(id) ?? id);
      if ("function" in item && ["ROLLUP", "CUBE", "GROUPING SETS"].includes(item.function.name.toUpperCase())) {
        const members = item.function.args.flatMap((arg) => ("tuple" in arg ? arg.tuple.expressions : [arg]));
        for (const member of members) {
          const field = inputRefs.get(expressionKey(member)!);
          if (field) grouped.add(field);
        }
      }
    }
    for (const [id, row] of rows) {
      if (row.field && !grouped.has(id)) row.unavailable = "Group by this column to sort on it";
    }
  }

  const expressions =
    kind === "order" ? plan.query.order_by?.expressions.map((term) => term.this) : plan.query.group_by?.expressions;
  const matched = new Set<string>();
  const occurrences = new Map<string, number>();
  const terms: Term[] = layout.terms.map((tokens, i) => {
    const raw = plan.sql.slice(tokens[0].from, tokens[tokens.length - 1].to);
    let end = tokens.length;
    const nulls = kind === "order" && tokens[end - 2]?.text === "NULLS" ? tokens[end - 2] : undefined;
    if (nulls) end -= 2;
    const direction = kind === "order" && ["ASC", "DESC"].includes(tokens[end - 1]?.text) ? tokens[--end] : undefined;
    let value = expressions?.[i];
    while (value && "paren" in value) value = value.paren.this;
    let id: string | undefined;
    if (value && "literal" in value && value.literal.literal_type === "number" && /^\d+$/.test(value.literal.value))
      id = ordinals[Number(value.literal.value) - 1];
    if (value && "column" in value) {
      const alias = !value.column.table ? aliases.get(value.column.name.name.toLowerCase()) : undefined;
      const field = inputRefs.get(expressionKey(value)!);
      id = kind === "order" ? (alias ?? field) : (field ?? alias);
    }
    if (!id && value) id = exprRefs.get(expressionKey(value)!);
    if (tokens[0].text === "ALL") id = undefined;
    if (!id || !rows.has(id) || matched.has(id)) {
      const label = plan.sql.slice(tokens[0].from, tokens[Math.max(0, end - 1)].to);
      const occurrence = occurrences.get(label) ?? 0;
      occurrences.set(label, occurrence + 1);
      id = "term:" + JSON.stringify([label, occurrence]);
      rows.set(id, { name: id, label, type: "", insert: raw });
    }
    matched.add(id);
    return { id, raw, tokens, direction, nulls };
  });
  if (unchecked && !terms.some((term) => term.tokens[0].text === "ALL")) {
    for (const [id, row] of unchecked) {
      if (matched.has(id)) continue;
      const current = rows.get(id);
      if (current) rows.set(id, { ...current, insert: row.insert });
      else if (id.startsWith("term:")) rows.set(id, row);
    }
  }
  const commentEnd =
    plan.tokens.find((token) => token.text === ";" && token.from >= layout.insertAt)?.from ?? plan.sql.length;
  return { ...layout, kind, sql: plan.sql, rows, terms, commentEnd };
}

export type ColumnKeyList = ReturnType<typeof readKeyClause>;
type Edit = { from: number; to?: number; insert: string };

export function flipSortDirection(term: Term, sql: string): Edit {
  if (term.direction)
    return {
      from: term.direction.from,
      to: term.direction.to,
      insert: term.direction.text === "DESC" ? "ASC" : "DESC",
    };
  if (term.nulls) return { from: term.nulls.from, insert: "DESC " };
  const from = term.tokens[term.tokens.length - 1].to;
  return { from, insert: /^\w/.test(sql.slice(from)) ? " DESC " : " DESC" };
}

export function changeKeyList(list: ColumnKeyList, wanted: string[]): Edit[] {
  const { sql, terms, by, keyword, commas } = list;
  const previous = new Map(terms.map((term) => [term.id, term]));
  // ALL is a clause modifier. Choosing individual keys replaces it.
  const all = terms.find((term) => term.tokens[0].text === "ALL");
  const ids = all && wanted.some((id) => id !== all.id) ? wanted.filter((id) => id !== all.id) : wanted;
  const allSuffix = all ? sql.slice(all.tokens[0].to, all.tokens[all.tokens.length - 1].to) : "";
  const raw = ids.map((id) => previous.get(id)?.raw ?? list.rows.get(id)!.insert + allSuffix);
  if (!by || !keyword) {
    if (!ids.length) return [];
    const key = pickerLabels[list.kind];
    const multiline = sql.includes("\n");
    const gap = multiline ? "\n" : " ";
    const clause = key + " " + raw.join(", ");
    const at = list.insertAt;
    return [{ from: at, insert: list.before ? (/\s/.test(sql[at - 1]) ? "" : gap) + clause + gap : gap + clause }];
  }
  if (!terms.length && ids.length)
    return [{ from: by.to, insert: " " + raw.join(", ") + (/^\w/.test(sql.slice(by.to)) ? " " : "") }];

  const edits: Edit[] = [];
  const deleted: { from: number; to: number }[] = [];
  // When simply unchecking rows, edit those terms in place. Comments between
  // terms stay in the document even when the adjacent comma disappears.
  const kept = new Set(ids);
  const retained = terms.filter((term) => kept.has(term.id));
  const onlyRemoving = ids.length === retained.length && retained.every((term, i) => ids[i] === term.id);
  if (onlyRemoving) {
    if (!ids.length) deleted.push(keyword, by);
    const lastRetained = retained.length ? terms.indexOf(retained[retained.length - 1]) : -1;
    terms.forEach((term, i) => {
      if (kept.has(term.id)) return;
      deleted.push(...term.tokens);
      const comma = lastRetained < 0 || i < lastRetained ? commas[i] : commas[i - 1];
      if (comma) deleted.push(comma);
    });
    if (commas.length && commas.length === terms.length && lastRetained >= 0 && lastRetained < terms.length - 1)
      deleted.push(commas[commas.length - 1]);
    for (const token of deleted.sort((a, b) => a.from - b.from)) {
      const last = edits[edits.length - 1];
      if (last?.to !== undefined && !sql.slice(last.to, token.from).trim()) last.to = token.to;
      else edits.push({ from: token.from, to: token.to, insert: "" });
    }
    for (const edit of edits) {
      // Consume surrounding horizontal space only where another separator remains.
      if (edit.to !== undefined && (edit.from === 0 || /[\s,]/.test(sql[edit.from - 1]))) {
        while (/[ \t]/.test(sql[edit.to] ?? "")) edit.to++;
      }
    }
    return edits;
  }

  const first = terms[0].tokens[0].from;
  const indent = sql.slice(sql.lastIndexOf("\n", first - 1) + 1, first).match(/^[ \t]*/)?.[0] ?? "";
  const last = terms[terms.length - 1].tokens;
  const trailing = commas.length === terms.length;
  const at = trailing ? commas[commas.length - 1].to : last[last.length - 1].to;
  const gap = sql.slice(by.to, at).includes("\n") ? "\n" + indent : " ";
  if (ids.length === terms.length && ids.every((id) => previous.has(id))) {
    const indices = new Map(terms.map((term, i) => [term.id, i]));
    const items = terms.map(({ tokens }, i) => ({
      first: tokens[0],
      last: tokens[tokens.length - 1],
      comma: commas[i],
    }));
    return reorderKeyTerms(
      sql,
      { items, indent, fromKeyword: list.before ? list.insertAt : list.commentEnd },
      ids.map((id) => indices.get(id)!)
    );
  }
  if (all) {
    const end = last[last.length - 1].to;
    return [{ from: first, to: end, insert: raw.join("," + gap) }];
  }
  // Insert new keys around the retained ones. Their spelling, modifiers and comments stay in place.
  const pending: string[] = [];
  for (const [i, id] of ids.entries()) {
    const term = previous.get(id);
    if (!term) pending.push(raw[i]);
    else if (pending.length) {
      const from = term.tokens[0].from;
      const space = /\w/.test(sql[from - 1]) ? " " : "";
      edits.push({ from, insert: space + pending.join("," + gap) + "," + gap });
      pending.length = 0;
    }
  }
  if (pending.length) {
    const more = pending.join("," + gap);
    const tail = sql.slice(at);
    if (/^[ \t]*(--|\/\*)/.test(tail)) {
      // Insert after the existing key's trailing comments, before the next clause.
      const end = list.before ? list.insertAt : list.commentEnd;
      edits.push({ from: at, insert: trailing ? "" : "," });
      edits.push({ from: end, insert: "\n" + indent + more + "\n" });
    } else {
      edits.push({ from: at, insert: (trailing ? "" : ",") + gap + more + (/^\w/.test(tail) ? " " : "") });
    }
  }
  return edits;
}
