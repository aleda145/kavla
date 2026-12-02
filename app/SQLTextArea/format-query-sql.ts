import { format } from "sql-formatter";
import { parenthesizedLists } from "./picker-scope";
import { queryTokens } from "./query-tokens";

export function formatQuerySQL(sql: string) {
  const formatted = format(sql, {
    language: "duckdb",
    paramTypes: { custom: [{ regex: "\\{[A-Za-z_][A-Za-z0-9_]*\\}" }] },
    keywordCase: "upper",
    tabWidth: 2,
  });

  // sql-formatter already expands SELECT and BY lists, but inlines short USING and EXCLUDE lists.
  if (!/\b(?:USING|EXCLUDE)\b/i.test(formatted)) return formatted;
  const tokens = queryTokens(formatted);
  if (!tokens) return formatted;
  // Ignore format directives inside strings and quoted identifiers.
  const protectedRanges: { from: number; to: number }[] = [];
  if (formatted.includes("sql-formatter-disable")) {
    let end = 0;
    for (const token of tokens) {
      for (const match of formatted.slice(end, token.from).matchAll(/\/\* *sql-formatter-(disable|enable) *\*\//g)) {
        const last = protectedRanges.at(-1);
        if (match[1] === "disable" && last?.to !== Infinity)
          protectedRanges.push({ from: end + match.index!, to: Infinity });
        else if (match[1] === "enable" && last?.to === Infinity) last.to = end + match.index!;
      }
      end = token.to;
    }
  }
  const edits: { from: number; to: number; insert: string }[] = [];
  for (const scope of parenthesizedLists(tokens, ["USING", "EXCLUDE"])) {
    if (!scope.tokens.length) continue;
    const { open, close, keyword } = scope;
    if (protectedRanges.some(({ from, to }) => open.from < to && close.to > from)) continue;
    if (scope.tokens.some((token, i) => i % 2 === 1 && token.text !== ",")) continue;
    if (keyword.text === "EXCLUDE" && formatted.slice(keyword.from, keyword.to) !== keyword.text)
      edits.push({ from: keyword.from, to: keyword.to, insert: keyword.text });
    const lineStart = formatted.lastIndexOf("\n", open.from - 1) + 1;
    const indent = formatted.slice(lineStart, open.from).match(/^ */)![0];
    let prev = open;
    for (const token of [...scope.tokens, close]) {
      if (token === close || prev === open || prev.text === ",") {
        const gap = formatted.slice(prev.to, token.from);
        // Keep comments between tokens, including a line comment following a comma.
        const from = prev.to + gap.trimEnd().length;
        const insert = "\n" + indent + (token === close ? "" : "  ");
        if (formatted.slice(from, token.from) !== insert) edits.push({ from, to: token.from, insert });
      }
      prev = token;
    }
  }
  let result = formatted;
  for (const { from, to, insert } of edits.reverse()) result = result.slice(0, from) + insert + result.slice(to);
  return result;
}
