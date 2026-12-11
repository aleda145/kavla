import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import {
  columnIdentifier,
  endOfInlineComments,
  readRawColumnProjection,
  removeColumnProjections,
  type ColumnProjection,
} from "./column-projection";

type Edit = { from: number; to: number; insert: string };
type Column = { name: string };
const key = (name: string) => name.toLowerCase();

function modifier(names: string[]) {
  return names.length ? " EXCLUDE (" + names.map(columnIdentifier).join(", ") + ")" : "";
}

// Retain comments between tokens even when removing the entire modifier.
function replaceTokens(plan: ColumnProjection, tokens: ColumnProjection["tokens"], insert: string): Edit[] {
  if (!tokens.length) return [];
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (tokens.some((token, i) => i > 0 && plan.sql.slice(tokens[i - 1].to, token.from).trim()))
    return tokens.map(({ from, to }, i) => ({ from, to, insert: i === 0 ? insert : "" }));
  return [{ from: first.from, to: last.to, insert }];
}

export function changeExclusions(plan: ColumnProjection, names: string[], action: "add" | "remove" | "toggle"): Edit[] {
  const star = plan.sourceStar;
  if (!star || !names.length) return [];
  const excluded = new Map(star.excluded.map((name) => [key(name), name]));
  const include = action === "add" || (action === "toggle" && excluded.has(key(names[0])));
  let changed = false;
  for (const name of names) {
    if (include && excluded.delete(key(name))) changed = true;
    if (!include && !excluded.has(key(name))) {
      excluded.set(key(name), name);
      changed = true;
    }
  }
  if (!changed) return [];
  const tokens = star.modifier;
  if (!tokens.length) return [{ from: star.star.to, to: star.star.to, insert: modifier([...excluded.values()]) }];
  const identifiers = tokens.slice(2, -1).filter((token) => token.text !== ",");
  if (!excluded.size || tokens[1]?.text !== "(" || identifiers.length !== star.excluded.length)
    return replaceTokens(plan, tokens, modifier([...excluded.values()]));

  const commas = tokens.filter((token) => token.text === ",");
  if (include) {
    const edits: Edit[] = [];
    const retained = star.excluded.map((name) => excluded.has(key(name)));
    const last = retained.lastIndexOf(true);
    identifiers.forEach((token, i) => {
      if (!retained[i]) edits.push({ from: token.from, to: token.to, insert: "" });
    });
    commas.forEach((token, i) => {
      if (!retained[i] || i >= last) edits.push({ from: token.from, to: token.to, insert: "" });
    });
    return edits;
  }
  const previously = new Set(star.excluded.map(key));
  const added = [...excluded].filter(([name]) => !previously.has(name)).map(([, name]) => columnIdentifier(name));
  const trailingComma = commas.length === identifiers.length;
  const last = tokens[tokens.length - 2];
  const end = endOfInlineComments(plan.sql, last.to, tokens[tokens.length - 1].from);
  const edits: Edit[] = [];
  if (!trailingComma) edits.push({ from: last.to, to: last.to, insert: "," });
  edits.push({ from: end, to: end, insert: "\n" + added.join(", ") });
  return edits;
}

export function explicitColumnChanges(plan: ColumnProjection, columns: Column[]): Edit[] {
  const star = plan.sourceStar;
  if (!star) return [];
  const excluded = new Set(star.excluded.map(key));
  const qualifier = plan.tokens
    .filter((token) => token.from >= star.from && token.to <= star.star.from)
    .map((token) => plan.sql.slice(token.from, token.to))
    .join("");
  const included = columns.filter(({ name }) => !excluded.has(key(name)));
  const tokens = plan.tokens.filter((token) => token.from >= star.from && token.to <= star.to && token.text);
  if (!included.length) {
    if (!columns.length || plan.items.length === 1) return [];
    const index = plan.items.findIndex((slot) => slot.first.from === star.from);
    const slot = plan.items[index];
    const entry = {
      index,
      tokens,
      previousComma: plan.items[index - 1]?.comma,
      nextComma: slot.comma,
      nextColumn: plan.items[index + 1]?.first,
    };
    const removable = new Map([["*", [entry]]]);
    return removeColumnProjections(plan.sql, { ...plan, removable, sortPositions: [] }, ["*"]);
  }
  const list = included.map(({ name }) => qualifier + columnIdentifier(name)).join(", ");
  const before = /\w/.test(plan.sql[star.from - 1] ?? "") ? " " : "";
  const after = /\w/.test(plan.sql[star.to] ?? "") ? " " : "";
  return replaceTokens(plan, tokens, before + list + after);
}

export function allExceptChanges(plan: ColumnProjection, columns: Column[]): Edit[] {
  if (plan.sourceStar || !columns.length || !plan.items.length) return [];
  // A star returns columns in source order. Collapse a consecutive run that already has that order,
  // leaving surrounding calculations, duplicate outputs and positional ORDER BYs in their original slots.
  const sourceIndex = new Map(columns.map(({ name }, i) => [key(name), i]));
  const slots = new Map<number, string>();
  for (const [name, positions] of plan.positions) {
    if (positions.length === 1 && sourceIndex.has(name)) slots.set(positions[0], name);
  }
  let run: string[] = [];
  let best: string[] = [];
  for (let i = 0; i < plan.items.length; i++) {
    const name = slots.get(i);
    if (!name || (run.length && sourceIndex.get(name)! <= sourceIndex.get(run[run.length - 1])!)) run = [];
    if (name) run.push(name);
    if (run.length > best.length) best = run;
  }
  const picked = new Set(best);
  const exclude = modifier(columns.filter(({ name }) => !picked.has(key(name))).map(({ name }) => name));
  if (!best.length) {
    const last = plan.items[plan.items.length - 1].last;
    return [{ from: last.to, to: last.to, insert: ", *" + exclude }];
  }
  const slot = plan.items[plan.positions.get(best[0])![0]];
  const tokens = plan.tokens.filter((token) => token.from >= slot.first.from && token.to <= slot.last.to && token.text);
  return [
    ...replaceTokens(plan, tokens, "*" + exclude),
    ...removeColumnProjections(plan.sql, { ...plan, sortPositions: [] }, best.slice(1)),
  ];
}

// ORDER BY 2 and GROUP BY 2 count output columns, including each member of the star.
export function preserveStarOrdinals(plan: ColumnProjection, columns: Column[], changes: ChangeSpec[]): ChangeSpec[] {
  if (!plan.sortPositions.length || !columns.length) return changes;
  const edit = ChangeSet.of(changes, plan.sql.length);
  const updated = readRawColumnProjection(edit.apply(Text.of(plan.sql.split("\n"))).toString(), columns);
  if (!updated?.sourceStar) return changes;
  function outputKeys(query: ColumnProjection) {
    const omitted = new Set(query.sourceStar!.excluded.map(key));
    const slots = new Map<number, string>();
    for (const [id, positions] of query.positions)
      positions.forEach((index, occurrence) => slots.set(index, JSON.stringify([id, occurrence])));
    return query.items.flatMap((slot, i) =>
      slot.first.from === query.sourceStar!.from
        ? columns.filter(({ name }) => !omitted.has(key(name))).map(({ name }) => JSON.stringify(["*", name]))
        : [slots.get(i)]
    );
  }
  const before = outputKeys(plan);
  const after = outputKeys(updated);
  for (const { token, position } of plan.sortPositions) {
    const id = before[position - 1];
    const next = id === undefined ? 0 : after.indexOf(id) + 1;
    if (next && position !== next) changes.push({ from: token.from, to: token.to, insert: String(next) });
  }
  return changes;
}
