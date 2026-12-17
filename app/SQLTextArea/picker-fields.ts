import { ast } from "@polyglot-sql/sdk";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";

export type Field = { name: string; type: string };
export type SourceField = Field & { relation: string; tableName?: string; sourceName?: string };
type Select = ast.ExpressionInner<"select">;
type Join = Select["joins"][number];
type Tables = Map<string, Field[]>;

function joinFields(left: SourceField[], right: SourceField[], join: Join) {
  if (["Semi", "LeftSemi", "Anti", "LeftAnti"].includes(join.kind)) return left;
  if (["RightSemi", "RightAnti"].includes(join.kind)) return right;
  const merged = new Set(join.using?.map(({ name }) => name.toLowerCase()));
  if (join.kind.includes("Natural")) for (const field of left) merged.add(field.name.toLowerCase());
  return [...left, ...right.filter((field) => !merged.has(field.name.toLowerCase()))];
}

export function visibleCTEs(
  query: Select,
  registry: SchemaRegistry,
  inherited: Tables,
  stopAt?: ast.ExpressionInner<"cte">
) {
  const local = new Map(inherited);
  for (const cte of query.with?.ctes ?? []) {
    if (cte === stopAt) break;
    const fields = "select" in cte.this ? outputFields(cte.this.select, registry, local) : [];
    local.set(cte.alias.name.toLowerCase(), renameFields(fields, cte.columns));
  }
  return local;
}

function renameFields(fields: Field[], aliases?: { name: string }[] | null) {
  if (!aliases?.length) return fields;
  return Array.from({ length: Math.max(fields.length, aliases.length) }, (_, i) => ({
    name: aliases[i]?.name ?? fields[i].name,
    type: fields[i]?.type ?? "",
  }));
}

function relationFields(node: ast.Expression, registry: SchemaRegistry, local: Tables): SourceField[] {
  if ("table" in node) {
    const t = node.table;
    const path = [t.catalog?.name, t.schema?.name, t.name.name].filter(Boolean).join(".").toLowerCase();
    const cte = local.get(path);
    const matches = Object.values(registry).filter((entry) => entry.tableName.toLowerCase() === path);
    const entry = !cte && matches.length === 1 ? matches[0] : undefined;
    const fields = cte ?? entry?.columns ?? [];
    return renameFields(fields, t.column_aliases).map((field, i) => ({
      ...field,
      relation: t.alias?.name ?? t.name.name,
      tableName: entry?.tableName,
      sourceName: fields[i]?.name,
    }));
  }
  if ("subquery" in node) {
    const sub = node.subquery;
    const fields = "select" in sub.this ? outputFields(sub.this.select, registry, local) : [];
    return renameFields(fields, sub.column_aliases).map((field) => ({ ...field, relation: sub.alias?.name ?? "" }));
  }
  if ("joined_table" in node) {
    const table = node.joined_table;
    let fields = relationFields(table.left, registry, local);
    for (const join of table.joins) fields = joinFields(fields, relationFields(join.this, registry, local), join);
    if (table.alias) return fields.map((field) => ({ ...field, relation: table.alias!.name }));
    return fields;
  }
  return [];
}

export function sourceFields(query: Select, registry: SchemaRegistry, inherited: Tables = new Map(), merge = false) {
  const local = visibleCTEs(query, registry, inherited);
  let fields = (query.from?.expressions ?? []).flatMap((node) => relationFields(node, registry, local));
  for (const join of query.joins) {
    const right = relationFields(join.this, registry, local);
    fields = merge || /Semi|Anti/.test(join.kind) ? joinFields(fields, right, join) : [...fields, ...right];
  }
  return fields;
}

function outputFields(query: Select, registry: SchemaRegistry, inherited: Tables): Field[] {
  const fields = sourceFields(query, registry, inherited, true);
  return query.expressions.flatMap((item) => {
    if ("star" in item) {
      if (item.star.replace || item.star.rename) return [];
      const relation = item.star.table?.name.toLowerCase();
      const candidates = relation
        ? sourceFields(query, registry, inherited).filter((field) => field.relation.toLowerCase() === relation)
        : fields;
      const omitted = new Set(item.star.except?.map(({ name }) => name.toLowerCase()));
      return candidates.filter(({ name }) => !omitted.has(name.toLowerCase()));
    }
    if ("alias" in item) return [{ name: item.alias.alias.name, type: "" }];
    if ("column" in item) return [{ name: item.column.name.name, type: "" }];
    return [];
  });
}

export function sharedJoinFields(
  left: ast.Expression,
  joins: Join[],
  target: Join,
  registry: SchemaRegistry,
  local: Tables
) {
  let fields = relationFields(left, registry, local);
  for (const join of joins) {
    const right = relationFields(join.this, registry, local);
    if (join === target) {
      const counts = (side: SourceField[]) => {
        const counts = new Map<string, number>();
        for (const field of side) {
          const key = field.name.toLowerCase();
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
      };
      const a = counts(fields);
      const b = counts(right);
      return fields.filter(({ name }) => a.get(name.toLowerCase()) === 1 && b.get(name.toLowerCase()) === 1);
    }
    // An explicit JOIN binds to the most recent comma-separated FROM item.
    fields = join.kind === "Implicit" ? right : joinFields(fields, right, join);
  }
  return [];
}
