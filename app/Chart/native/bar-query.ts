import type { BarAggregation, ChartShape } from "../chart-shape-types.ts";
import { quoteIdentifier } from "../../src/duckdb/sql.ts";

export type GroupBarsBy = Exclude<BarAggregation, "none">;

function freeName(base: string, names: string[]) {
  const used = new Set(names.map((name) => name.toLowerCase()));
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`;
  return name;
}

export function barQuery(
  source: { name: string; schema: { name: string; type: string }[] },
  props: Pick<ChartShape["props"], "x" | "y" | "color" | "limit" | "barAggregation">,
  mode: GroupBarsBy
) {
  const { x, y, color, limit } = props;
  if (!x || (mode !== "count" && !y)) throw new Error("Choose columns for the bar chart.");
  const keys = [...new Set(color ? [x, color] : [x])];
  const names = source.schema.map((column) => column.name);
  for (const field of [...keys, ...(mode !== "count" && y ? [y] : [])]) {
    if (!names.includes(field)) throw new Error(`Column “${field}” is no longer available.`);
  }
  const group = keys.map(quoteIdentifier).join(", ");
  const output = freeName(mode === "count" ? "row_count" : `${mode}_${y}`, keys);
  let from = quoteIdentifier(source.name);
  if (limit !== null) {
    if (!Number.isFinite(limit)) throw new Error("The saved row limit must be finite.");
    from = `(SELECT * FROM ${from} LIMIT ${Math.max(1, Math.floor(limit))}) AS limited_rows`;
  }

  // Saved bars used first-seen category order. Keep it when moving their calculation to SQL.
  const legacy = props.barAggregation !== "none";
  const position = quoteIdentifier(freeName("source_row", [...names, output]));
  if (legacy || mode === "first") {
    from = `(SELECT *, ROW_NUMBER() OVER () AS ${position} FROM ${from}) AS numbered_rows`;
  }
  const value = y ? quoteIdentifier(y) : "";
  if (mode === "first") {
    const rank = quoteIdentifier(freeName("group_row", [...names, output]));
    const sql = `SELECT ${group}, ${quoteIdentifier(output)}
FROM (
  SELECT ${group}, ${value} AS ${quoteIdentifier(output)}, ${position},
    ROW_NUMBER() OVER (PARTITION BY ${group} ORDER BY ${position}) AS ${rank}
  FROM ${from}
) AS ranked_rows
WHERE ${rank} = 1
ORDER BY ${position}`;
    return { sql, output };
  }

  let expression = "COUNT(*)";
  if (mode !== "count") {
    const type = source.schema.find((column) => column.name === y)!.type;
    let measure = value;
    if (legacy && (!/^(U?(?:BIG|SMALL|TINY|HUGE)?INT|DECIMAL|NUMERIC)/i.test(type) || type.includes("["))) {
      // The legacy renderer skipped non-finite Y values and accepted numeric text.
      const number = /^(DOUBLE|FLOAT|REAL)/i.test(type) && !type.includes("[") ? value : `TRY_CAST(${value} AS DOUBLE)`;
      measure = `CASE WHEN ${number} BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308 THEN ${number} END`;
    }
    expression = `${mode === "sum" ? "SUM" : "AVG"}(${measure})`;
  }
  const sql = `SELECT
  ${group},
  ${expression} AS ${quoteIdentifier(output)}
FROM ${from}
GROUP BY ${group}
ORDER BY ${legacy ? `MIN(${position})` : group}`;
  return { sql, output };
}
