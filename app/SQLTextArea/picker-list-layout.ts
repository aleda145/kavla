import { ChangeSet, type ChangeSpec, type Text } from "@codemirror/state";
import { formatQuerySQL } from "./format-query-sql";
import { readColumnProjection } from "./column-projection";
import { isLocalMode, keyClauseLayout, type PickerMode } from "./column-clauses";
import { localLayout } from "./scoped-column-clause";

// Keep lists editable and multiline for SQL dialect extensions the formatter cannot read.
function draftListChanges(sql: string, mode: PickerMode, scopeFrom?: number) {
  const plan = readColumnProjection(sql);
  const changes: { from: number; to: number; insert: string }[] = [];
  if (!plan) return changes;
  const scope = plan.scopes.find((item) => item.open.from === scopeFrom);
  const tokens = scope ? [scope.open, ...scope.tokens, scope.close] : plan.tokens;
  const first = scope?.open ?? tokens[0];
  const base = sql.slice(sql.lastIndexOf("\n", first.from - 1) + 1, first.from).match(/^[ \t]*/)![0];
  const clauseIndent = scope?.kind === "window" ? base + "  " : base;
  const lineBreak = (from: number, to: number, indent: string) => {
    const start = from + sql.slice(from, to).trimEnd().length;
    changes.push({ from: start, to, insert: "\n" + indent });
  };
  let items = plan.items;
  let head;
  let next;
  if (mode === "select" && items.length) {
    head = tokens[tokens.indexOf(items[0].first) - 1];
    next = tokens.find((token) => token.from === plan.fromKeyword);
  } else if (mode !== "select") {
    const layout = isLocalMode(mode) ? scope && localLayout(scope, mode) : keyClauseLayout(plan, mode);
    if (!layout?.by || !layout.keyword || !layout.terms.length) return changes;
    head = layout.by;
    const previous = tokens[tokens.indexOf(layout.keyword) - 1];
    if (previous) lineBreak(previous.to, layout.keyword.from, clauseIndent);
    items = layout.terms.map((term, i) => ({ first: term[0], last: term[term.length - 1], comma: layout.commas[i] }));
    if (layout.before) next = tokens.find((token) => token.from === layout.insertAt);
  }
  if (!head) return changes;
  let end = head.to;
  for (const { first, last, comma } of items) {
    lineBreak(end, first.from, clauseIndent + "  ");
    end = comma?.to ?? last.to;
  }
  if (next?.text && next.text !== ";") lineBreak(end, next.from, next === scope?.close ? base : clauseIndent);
  return changes;
}

// Keep the cursor and the active picker on their SQL tokens when formatting changes indentation or keyword case.
export function queryLayoutChanges(sql: string, formatted: string) {
  const changes: { from: number; to: number; insert: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < sql.length || j < formatted.length) {
    if (sql[i] === formatted[j]) {
      i++;
      j++;
      continue;
    }
    const from = i;
    const start = j;
    while (i < sql.length && /\s/.test(sql[i])) i++;
    while (j < formatted.length && /\s/.test(formatted[j])) j++;
    if (i === from && j === start) {
      // If the formatter rewrites token content, retain the common suffix.
      if (sql[i]?.toUpperCase() !== formatted[j]?.toUpperCase()) {
        let end = sql.length;
        let target = formatted.length;
        while (end > i && target > j && sql[end - 1] === formatted[target - 1]) {
          end--;
          target--;
        }
        changes.push({ from, to: end, insert: formatted.slice(start, target) });
        break;
      }
      while (
        i < sql.length &&
        j < formatted.length &&
        sql[i] !== formatted[j] &&
        sql[i].toUpperCase() === formatted[j].toUpperCase()
      ) {
        i++;
        j++;
      }
    }
    changes.push({ from, to: i, insert: formatted.slice(start, j) });
  }
  return ChangeSet.of(changes, sql.length);
}

// Compose both edits so one picker gesture is one undo, including wildcard expansion.
export function multilinePickerChanges(doc: Text, changes: ChangeSpec, mode: PickerMode, scopeFrom?: number) {
  let edit = ChangeSet.of(changes, doc.length);
  if (edit.empty) return edit;
  // Removing a quoted term from SELECT"a",b can bring two bare words together.
  // Inspect the combined deletions so bulk toggles get the same token boundaries.
  const spaces: { from: number; insert: string }[] = [];
  const word = /[\p{ID_Continue}$]/u;
  edit.iterChanges((from, to, start, end) => {
    if (
      start === end &&
      from > 0 &&
      word.test(doc.sliceString(from - 1, from)) &&
      word.test(doc.sliceString(to, to + 1))
    )
      spaces.push({ from: start, insert: " " });
  });
  if (spaces.length) edit = edit.compose(ChangeSet.of(spaces, edit.newLength));
  const updated = edit.apply(doc);
  const sql = updated.toString();
  let formatted: string;
  try {
    formatted = formatQuerySQL(sql);
  } catch {
    return edit.compose(ChangeSet.of(draftListChanges(sql, mode, scopeFrom), updated.length));
  }
  return sql === formatted ? edit : edit.compose(queryLayoutChanges(sql, formatted));
}
