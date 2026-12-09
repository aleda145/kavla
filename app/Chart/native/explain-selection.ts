import { quoteSqlString } from "../../src/duckdb/quoting.ts";
import {
  chartValueSQL,
  hasSelectableArea,
  identifier,
  normalizedSQL,
  observationCoordinates,
  selectionPredicate,
  type ChartSelection,
} from "./selection.ts";
import { ordered, clauseCost, type Column, type Candidate } from "./selection-ranking.ts";

export type Query = (sql: string) => Promise<Record<string, unknown>[]>;
export type FilterBounds = { left: number; right: number; bottom: number; top: number };

export function drawingFromFilter(regions: ChartSelection[], bounds: FilterBounds | null): ChartSelection | null {
  if (regions.length !== 1 || !bounds) return null;
  const { left, right, bottom, top } = bounds;
  if (!(left < right && bottom < top)) return null;
  const polygon = [
    { x: left, y: bottom },
    { x: right, y: bottom },
    { x: right, y: top },
    { x: left, y: top },
  ];
  if (!hasSelectableArea(polygon)) return null;
  return { ...regions[0], polygon, holes: undefined, inverted: undefined, strokeBand: undefined };
}

export type Explanation = {
  sql: string;
  qualified: string;
  allMatchesPlottable: boolean;
  selected: number;
  matched: number;
  extra: number;
  bounds: FilterBounds | null;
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

function membershipSQL({ regions, clusterLabel }: SelectionSearch, x: string, y: string) {
  const area = regions[0];
  const membership = regions.map((region) =>
    area.series ? selectionPredicate(region, x, y) : selectionPredicate(region)
  );
  // Clustered rows take the first matching named outline in drawing order.
  return clusterLabel === undefined
    ? membership.join(" OR ")
    : `CASE ${regions.map((region, i) => `WHEN ${membership[i]} THEN ${region.groupName === clusterLabel}`).join(" ")} ELSE false END`;
}

// Project literal cuts with the same DuckDB casts and scales used to plot observations.
function boundsSQL(rule: Candidate, area: ChartSelection) {
  if (!rule.ranges) return null;
  const bounds = ["0", "1", "0", "1"];
  for (const [i, axis] of [area.x, area.y].entries()) {
    const range = rule.ranges.find((part) => part.field === axis.field);
    if (!range) continue;
    const kind = i === 0 && area.series && area.series.kind !== "bar" ? area.series.xKind : "number";
    if ("category" in range) {
      if (i !== 0 || !area.series || area.series.kind === "bar" || area.series.xKind !== "category") return null;
      const index = area.series.categories.indexOf(range.category);
      if (index < 0) return null;
      const left = axis.domain[0] + index;
      bounds[0] = normalizedSQL(axis, String(left));
      bounds[1] = normalizedSQL(axis, String(left + 1));
      continue;
    }
    if (kind === "category" || (kind === "time") !== /^(DATE|TIMESTAMP)/i.test(range.type)) return null;
    if (range.low !== null) bounds[2 * i] = normalizedSQL(axis, chartValueSQL(range.low, kind));
    if (range.high !== null) bounds[2 * i + 1] = normalizedSQL(axis, chartValueSQL(range.high, kind));
  }
  return bounds;
}

export async function explainSelection(query: Query, search: SelectionSearch, rankSample: RankSample) {
  const { input, regions, schema } = search;
  const area = regions[0];
  if (!area) return [];
  const axes = [area.x.field, area.y.field];
  const columns = schema.filter(
    ({ type }) => !type.includes("[") && (ordered.test(type) || /^(VARCHAR|CHAR|TEXT|BOOL|ENUM|UUID)/i.test(type))
  );
  if (!columns.length) return [];
  const { x, y, from, visible } = plotRows(input, area);
  const hit = membershipSQL(search, x, y);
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
  const bounds = rules.map((rule) => boundsSQL(rule, area));
  const projections = bounds.flatMap((cuts, i) => cuts?.map((cut, j) => `${cut} AS bound${i}_${j}`) ?? []);
  const [row] = await query(`SELECT count(*) FILTER (WHERE hit) AS selected, ${[...counts, ...projections].join(", ")}
    FROM (SELECT ${hit} AS hit, (${visible}) AS visible, ${flags.join(", ")} FROM ${from}) verified`);
  const selected = Number(row.selected);
  const verified = rules
    .map((rule, i) => {
      const matched = Number(row[`m${i}`]);
      const extra = Number(row[`e${i}`]);
      const quality = matched / (selected + extra) - rule.length * clauseCost;
      const cuts = bounds[i]?.map((_, j) => Number(row[`bound${i}_${j}`] ?? NaN));
      const projected = cuts?.every(Number.isFinite)
        ? {
            left: Math.max(0, cuts[0]),
            right: Math.min(1, cuts[1]),
            bottom: Math.max(0, cuts[2]),
            top: Math.min(1, cuts[3]),
          }
        : null;
      return {
        ...rule,
        selected,
        matched,
        extra,
        quality,
        bounds: projected,
        allMatchesPlottable: Boolean(row[`plottable${i}`]),
      };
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

export async function previewRule(query: Query, search: SelectionSearch, rule: Explanation) {
  const { x, y, from, visible } = plotRows(search.input, search.regions[0]);
  // A geometric overlay already shows all predictions. Other filters need their actual marks.
  if (rule.bounds && exactSelectionFilter(rule)) return [];
  const exact = exactSelectionFilter(rule);
  const hit = exact ? "TRUE" : membershipSQL(search, x, y);
  const include = exact ? "prediction" : rule.bounds ? "hit <> prediction" : "hit OR prediction";
  // Bound the overlay size without discarding isolated matches on large plots.
  const markCount = rule.extra + rule.selected - (rule.bounds ? rule.matched : 0);
  const group = markCount > 4096;
  const coordinates = group
    ? "min(x) AS x0, max(x) AS x1, min(y) AS y0, max(y) AS y1"
    : "x AS x0, x AS x1, y AS y0, y AS y1";
  const rows = await query(`WITH compared AS (
    SELECT ${x} AS x, ${y} AS y, ${hit} AS hit, coalesce((${rule.qualified}), false) AS prediction
    FROM ${from} WHERE ${visible}
  ) SELECT ${coordinates}, hit, prediction
    FROM compared WHERE ${include}
    ${group ? "GROUP BY least(63, floor(x * 64)), least(63, floor(y * 64)), hit, prediction" : ""}`);
  return rows.map((row) => ({
    x0: Number(row.x0),
    x1: Number(row.x1),
    y0: Number(row.y0),
    y1: Number(row.y1),
    kind: !row.prediction ? ("missed" as const) : row.hit ? ("match" as const) : ("extra" as const),
  }));
}
