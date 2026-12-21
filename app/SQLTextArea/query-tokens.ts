import { Dialect, tokenize } from "@polyglot-sql/sdk";

export function queryTokens(input: string) {
  // SDK spans count Unicode code points. CodeMirror transactions use UTF-16 offsets.
  const offsets = [0];
  for (const char of input) offsets.push(offsets[offsets.length - 1] + char.length);
  return tokenize(input, Dialect.DuckDB).tokens?.map(({ span }) => {
    const from = offsets[span.start];
    const to = offsets[span.end];
    return { from, to, text: input.slice(from, to).toUpperCase() };
  });
}
