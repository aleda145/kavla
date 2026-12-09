import { quoteSqlString } from "../../src/duckdb/quoting.ts";
import { identifier, observationCoordinates, selectionPredicate, type ChartSelection } from "./selection.ts";
import { ordered, clauseCost, type Column, type Candidate } from "./selection-ranking.ts";

export type Query = (sql: string) => Promise<Record<string, unknown>[]>;
export type Explanation = {
  sql: string;
  qualified: string;
  allMatchesPlottable: boolean;
  selected: number;
  matched: number;
  extra: number;
};
const sampleSize = 768;

function plotRows(input: string, area: ChartSelection) {
  const { from, x, y } = observationCoordinates(area, `(${input}) AS observation`);
  return { from, x, y, visible: `${x} BETWEEN 0 AND 1 AND ${y} BETWEEN 0 AND 1` };
}

export function explanationQuery(
  name: string,
  limit: number | null,
  area: ChartSelection,
  rule: Explanation,
  clusterLabel?: string
) {
  const table = identifier(name);
  let from = table;
  if (limit !== null) from = `(SELECT * FROM ${table} LIMIT ${Math.max(1, Math.floor(limit))}) AS chart_rows`;
  if (!rule.allMatchesPlottable) {
    const plot = plotRows(`SELECT * FROM ${from}`, area);
    from = `(SELECT observation.* FROM ${plot.from} WHERE ${plot.visible}) AS chart_rows`;
  }
  const filtered = `SELECT *\nFROM ${from}\nWHERE ${rule.sql}`;
  if (clusterLabel === undefined) return filtered;
  // The subquery preserves DuckDB's disambiguation when the input already has a cluster column.
  return `SELECT * FROM (SELECT ${quoteSqlString(clusterLabel)} AS cluster, chart_rows.*\nFROM (
${filtered}
) AS chart_rows) AS labeled`;
}

export type SelectionSearch = {
  input: string;
  regions: ChartSelection[];
  schema: Column[];
  clusterLabel?: string;
};
type RankSample = (sql: string, columns: Column[], axes: string[]) => Promise<Candidate[]>;

export async function explainSelection(query: Query, search: SelectionSearch, rankSample: RankSample) {
  const { input, regions, schema, clusterLabel } = search;
  const area = regions[0];
  if (!area) return [];
  const axes = [area.x.field, area.y.field];
  const columns = schema.filter(
    ({ type }) => !type.includes("[") && (ordered.test(type) || /^(VARCHAR|CHAR|TEXT|BOOL|ENUM|UUID)/i.test(type))
  );
  if (!columns.length) return [];
  const { x, y, from, visible } = plotRows(input, area);
  const membership = regions.map((region) =>
    area.series ? selectionPredicate(region, x, y) : selectionPredicate(region)
  );
  // Clustered rows take the first matching named outline in drawing order.
  const hit =
    clusterLabel === undefined
      ? membership.join(" OR ")
      : `CASE ${regions.map((region, i) => `WHEN ${membership[i]} THEN ${region.groupName === clusterLabel}`).join(" ")} ELSE false END`;
  const fields = columns.map(({ name }, i) => `observation.${identifier(name)} AS f${i}`);
  const projected = columns.map(({ type }, i) =>
    ordered.test(type)
      ? `CAST(f${i} AS VARCHAR) AS v${i}, dense_rank() OVER (ORDER BY f${i}) AS r${i}`
      : `left(CAST(f${i} AS VARCHAR), 161) AS v${i}`
  );
  // Sample the two classes separately so even a single circled outlier reaches the search.
  const sampleSQL = `WITH labeled AS MATERIALIZED (
    SELECT ${fields.join(", ")}, ${hit} AS hit FROM ${from} WHERE ${visible}
  ), sample AS (
    (SELECT * FROM (SELECT * FROM labeled WHERE hit) USING SAMPLE reservoir(${sampleSize} ROWS) REPEATABLE (42))
    UNION ALL
    (SELECT * FROM (SELECT * FROM labeled WHERE NOT hit) USING SAMPLE reservoir(${sampleSize} ROWS) REPEATABLE (42))
  )
  SELECT hit, population, ${projected.join(", ")} FROM sample
  JOIN (SELECT hit, count(*) AS population FROM labeled GROUP BY hit) counts USING (hit)`;
  const rules = await rankSample(sampleSQL, columns, axes);
  if (!rules.length) return [];
  // Keep the source columns in their own scope, including columns named "hit" or "matched".
  const flags = rules.map((r, i) => `(${r.qualified}) AS p${i}`);
  const counts = rules.map(
    (_, i) => `count(*) FILTER (WHERE visible AND hit AND p${i}) AS m${i},
    count(*) FILTER (WHERE visible AND NOT hit AND p${i}) AS e${i},
    count(*) FILTER (WHERE visible IS NOT TRUE AND p${i}) = 0 AS plottable${i}`
  );
  const [row] = await query(`SELECT count(*) FILTER (WHERE hit) AS selected, ${counts.join(", ")}
    FROM (SELECT ${hit} AS hit, (${visible}) AS visible, ${flags.join(", ")} FROM ${from}) verified`);
  const selected = Number(row.selected);
  const verified = rules
    .map((rule, i) => {
      const matched = Number(row[`m${i}`]);
      const extra = Number(row[`e${i}`]);
      const quality = matched / (selected + extra) - rule.length * clauseCost;
      return { ...rule, selected, matched, extra, quality, allMatchesPlottable: Boolean(row[`plottable${i}`]) };
    })
    .filter((rule) => rule.matched > 0);
  verified.sort(
    (a, b) =>
      Number(exactSelectionFilter(b)) - Number(exactSelectionFilter(a)) ||
      b.quality - a.quality ||
      Number(b.allMatchesPlottable) - Number(a.allMatchesPlottable) ||
      a.length - b.length ||
      a.sql.length - b.sql.length
  );
  if (verified[0] && exactSelectionFilter(verified[0])) return [verified[0]];
  const suggestions = verified.filter((rule) => verified.find((candidate) => candidate.kind === rule.kind) === rule);
  return suggestions
    .filter(
      (rule) =>
        rule.kind !== "mixed" ||
        !suggestions.some(
          (simpler) => simpler.length < rule.length && simpler.matched >= rule.matched && simpler.extra <= rule.extra
        )
    )
    .slice(0, 2);
}

export function exactSelectionFilter(rule: Explanation) {
  return rule.selected > 0 && rule.matched === rule.selected && rule.extra === 0;
}

export async function previewRule(query: Query, input: string, area: ChartSelection, rule: string) {
  const { x, y, from, visible } = plotRows(input, area);
  const rows = await query(`WITH compared AS (
    SELECT ${x} AS x, ${y} AS y, ${selectionPredicate(area, x, y)} AS hit,
      coalesce((${rule}), false) AS prediction
    FROM ${from} WHERE ${visible}
  ) SELECT x, y, hit FROM compared WHERE hit <> prediction
    QUALIFY row_number() OVER (PARTITION BY hit) <= 250`);
  return rows.map((row) => ({ x: Number(row.x), y: Number(row.y), missed: Boolean(row.hit) }));
}
