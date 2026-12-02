import type { ProjectionToken } from "./column-projection";

export type PickerScope = {
  kind: "window" | "using";
  open: ProjectionToken;
  close: ProjectionToken;
  tokens: ProjectionToken[];
};

export function parenthesizedLists(statement: ProjectionToken[], keywords: string[]) {
  const stack: number[] = [];
  const scopes: (Omit<PickerScope, "kind"> & { keyword: ProjectionToken })[] = [];
  for (const [i, token] of statement.entries()) {
    if (token.text === "(") stack.push(i);
    if (token.text !== ")") continue;
    const start = stack.pop();
    if (start === undefined) continue;
    const keyword = statement[start - 1];
    if (!keyword || !keywords.includes(keyword.text)) continue;
    if (keyword.text === "EXCLUDE" && statement[start - 2]?.text !== "*") continue;
    scopes.push({
      keyword,
      open: statement[start],
      close: token,
      tokens: statement.slice(start + 1, i),
    });
  }
  // Inner pairs close first, so nested SELECTs can have their own picker.
  return scopes;
}

export function findPickerScopes(statement: ProjectionToken[]): PickerScope[] {
  return parenthesizedLists(statement, ["OVER", "USING"]).map(({ keyword, ...scope }) => ({
    ...scope,
    kind: keyword.text === "OVER" ? "window" : "using",
  }));
}

export function scopeAt(scopes: PickerScope[], cursor: number) {
  return scopes.find(({ open, close }) => open.to <= cursor && cursor <= close.from);
}

export function windowFrame(tokens: ProjectionToken[]) {
  let depth = 0;
  let start = -1;
  for (const [i, token] of tokens.entries()) {
    if (!depth) {
      if (["ROWS", "RANGE", "GROUPS"].includes(token.text) && tokens[i - 1]?.text !== ".") start = i;
      if (token.text === ",") start = -1;
    }
    if (["(", "[", "{"].includes(token.text)) depth++;
    if ([")", "]", "}"].includes(token.text)) depth--;
  }
  if (start < 0 || !tokens.slice(start + 1).some((t) => ["PRECEDING", "FOLLOWING", "CURRENT"].includes(t.text))) return;
  return { start };
}

// Fill only unfinished lists for the parser. All editor locations come from the original tokens.
export function scopedParseInput(input: string, scopes: PickerScope[], marker?: { scope: PickerScope; name: string }) {
  const edits: { from: number; to: number; text: string }[] = [];
  for (const scope of scopes) {
    if (marker && scope.open.from >= marker.scope.open.from && scope.close.to <= marker.scope.close.to) {
      if (scope.open.from === marker.scope.open.from)
        edits.push({
          from: scope.open.to,
          to: scope.close.from,
          text: (scope.kind === "window" ? "PARTITION BY " : "") + marker.name,
        });
      continue;
    }
    if (scope.kind === "using" && !scope.tokens.length) {
      edits.push({ from: scope.open.to, to: scope.open.to, text: "kavla_pending_join_key" });
    }
    const frame = scope.kind === "window" ? windowFrame(scope.tokens)?.start : undefined;
    const boundary = (i: number) =>
      i === scope.tokens.length ||
      i === frame ||
      (scope.tokens[i]?.text === "ORDER" && scope.tokens[i + 1]?.text === "BY");
    let depth = 0;
    for (const [i, token] of scope.tokens.entries()) {
      if (!depth) {
        const next = scope.tokens[i + 1];
        if (token.text === "," && boundary(i + 1)) {
          edits.push({ from: token.from, to: token.to, text: "" });
        }
        if (scope.kind === "window" && ["PARTITION", "ORDER"].includes(token.text) && next?.text === "BY") {
          if (boundary(i + 2)) {
            edits.push({ from: token.from, to: next.to, text: "" });
          }
        }
      }
      if (["(", "[", "{"].includes(token.text)) depth++;
      if ([")", "]", "}"].includes(token.text)) depth--;
    }
  }
  for (const edit of edits.sort((a, b) => b.from - a.from)) {
    input = input.slice(0, edit.from) + edit.text + input.slice(edit.to);
  }
  return input;
}
