import { barAggregationLabels, type BarAggregation, type ChartShape } from "../chart-shape-types.ts";
import { domain, pointBudget, type ScatterPlan } from "./planner.ts";
import { chartValueSQL, identifier, normalize, type Axis } from "./selection.ts";
import type { Mark } from "./ScatterMarks";
import type { Query } from "@uwdata/mosaic-sql";
import { barPlot, maxBars } from "./bar-plot.ts";
import { linePlot } from "./line-plot.ts";
import { scatterPlot, type ScatterTable } from "./scatter-plot.ts";
import type { PlotInput } from "./plot-query.ts";

export class RepeatedBarKeysError extends Error {}
export class TooManyBarsError extends Error {
  constructor(readonly canClearColor: boolean) {
    super(`More than ${maxBars.toLocaleString()} bars`);
  }
}
export class ChartConfigurationError extends Error {}

export type ChartKind = "scatter" | "line" | "bar";
export type XKind = "number" | "time" | "category";
// Undefined is the shared Other color. SQL NULL remains a distinct color value.
export type ColorGroup = string | null | undefined;
export type ChartData = {
  x: Axis;
  y: Axis;
  marks: Mark[];
  plan: ScatterPlan;
  total: number;
  valid: number;
  lineBacktracks: boolean;
  excluded: number;
  kind: ChartKind;
  xKind: XKind;
  categories: { value: number; label: string; key: string | null }[];
  groups: ColorGroup[];
  stacked: boolean;
  barAggregation?: BarAggregation;
  reduced: boolean;
};
export type ChartQuery = (sql: Query) => PromiseLike<{ numRows: number; toArray(): Record<string, unknown>[] }>;
export const isNumericColumn = (type: string) =>
  /^(U?INT|U?BIGINT|HUGEINT|SMALLINT|TINYINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test(type);
export function yBaseline(props: ChartShape["props"]) {
  const zeroByDefault = props.chartType === "bar";
  return props.yAxisScale === "zero" || (props.yAxisScale === "default" && zeroByDefault) ? "zero" : "auto";
}
export function chartYLabel(data: ChartData) {
  const aggregation = data.barAggregation;
  if (!aggregation || aggregation === "none") return data.y.field;
  return aggregation === "count" ? "Row count" : `${barAggregationLabels[aggregation]} of ${data.y.field}`;
}
export function xKindFor(field: string, type: string, kind: ChartKind): XKind {
  if (kind === "bar") return "category";
  if (/^(DATE|TIMESTAMP|DATETIME)/i.test(type)) return "time";
  if (isNumericColumn(type)) return "number";
  if (!type && /(date|timestamp|created_at|updated_at)/i.test(field)) return "time";
  return "category";
}

export async function loadChartData(
  query: ChartQuery,
  source: { sql: string; revision?: string; scatterTable?: ScatterTable; schema: { name: string; type: string }[] },
  props: ChartShape["props"],
  options: { xLog: boolean; yLog: boolean; width: number; height: number }
): Promise<ChartData> {
  const kind = props.chartType ?? "scatter";
  if (!["scatter", "line", "bar"].includes(kind))
    throw new ChartConfigurationError(`Unsupported chart type: ${kind}. Choose another chart type.`);
  const barAggregation = kind === "bar" ? (props.barAggregation ?? "sum") : undefined;
  const countRows = barAggregation === "count";
  const yField = countRows ? props.x : props.y;
  if (!props.x || !yField) throw new ChartConfigurationError("Choose X and Y columns below.");
  for (const field of [props.x, yField, props.color].filter((v): v is string => v !== null)) {
    if (!source.schema.some((column) => column.name === field))
      throw new ChartConfigurationError(`Column “${field}” is no longer available. Choose a new column.`);
  }
  const xKind = xKindFor(props.x, source.schema.find((c) => c.name === props.x)!.type, kind as ChartKind);
  const stacked = Boolean(props.color && props.isStacked && kind === "bar");
  const xLog = options.xLog && xKind === "number",
    yLog = options.yLog && kind !== "bar";
  const limit = props.limit === null ? "" : ` LIMIT ${Math.max(1, Math.floor(props.limit))}`;
  if (props.limit !== null && !Number.isFinite(props.limit))
    throw new ChartConfigurationError("The saved row limit must be a finite number.");
  const rawX = `s.${identifier(props.x)}`,
    rawY = countRows ? "1" : `s.${identifier(yField)}`;
  const valueX = chartValueSQL(rawX, xKind === "time" ? "time" : "number");
  const group = props.color ? `CAST(s.${identifier(props.color)} AS VARCHAR)` : "NULL::VARCHAR";
  const eligible = `isfinite(vx) AND isfinite(vy)${xLog ? " AND vx > 0" : ""}${yLog ? " AND vy > 0" : ""}`;
  const columns = Math.max(1, Math.min(256, Math.floor(options.width / 4)));
  const rows = Math.max(1, Math.min(256, Math.floor(options.height / 4)));
  const includeZero = !yLog && yBaseline(props) === "zero";
  // Mosaic caches by SQL. The bounds query is independent of plot dimensions and color.
  const stamp = source.revision === undefined ? "" : `/* kavla-view ${encodeURIComponent(source.revision)} */\n`;
  const input: PlotInput = {
    source: `${stamp}SELECT * FROM (${source.sql})${limit}`,
    rawX,
    rawY,
    valueX,
    group,
    color: Boolean(props.color),
    xKind,
    xLog,
    yLog,
    includeZero,
    eligible,
    width: options.width,
    columns,
    rows,
  };
  let plotQuery: Query;
  let records: Record<string, unknown>[];
  if (kind === "scatter") {
    ({ records, plotQuery } = await scatterPlot(
      query,
      input,
      props.limit === null ? source.scatterTable : undefined,
      stamp,
      { x: props.x, y: yField },
      source.schema.find((column) => column.name === props.color)
    ));
  } else {
    if (kind === "bar") {
      const yType = source.schema.find((c) => c.name === yField)!.type;
      const nativeMeasure = isNumericColumn(yType) && !yType.includes("[") && !/^INTERVAL/i.test(yType);
      plotQuery = barPlot(input, barAggregation!, stacked, nativeMeasure);
    } else {
      plotQuery = linePlot(input);
    }
    records = (await query(plotQuery)).toArray();
  }
  const stats = records[0];
  if (stats.bar_overflow) {
    throw new TooManyBarsError(
      Boolean(props.color && props.color !== props.x && Number(stats.category_count) <= maxBars)
    );
  }
  if (stats.repeated_bar_keys) throw new RepeatedBarKeysError("Multiple source rows per bar.");
  const total = Number(stats.total);
  const valid = Number(stats.valid);
  const categoryCount = Number(stats.category_count);
  const categories = records
    .filter((r) => Number(r.part) === 1)
    .map((r) => ({
      value: Number(r.ord),
      label: r.label_x === null ? "(null)" : String(r.label_x),
      key: r.label_x === null ? null : String(r.label_x),
    }));
  const plottedRows = records.filter((r) => Number(r.part) === 2);
  const density = kind === "scatter" && valid > pointBudget;
  const x: Axis = {
    field: props.x,
    type: xLog ? "log" : "linear",
    domain:
      xKind === "category"
        ? [-0.5, Math.max(0.5, categoryCount - 0.5)]
        : valid
          ? xKind === "time" && Number(stats.xmin) === Number(stats.xmax)
            ? [Number(stats.xmin) - 43200000, Number(stats.xmax) + 43200000]
            : domain(Number(stats.xmin), Number(stats.xmax), xLog)
          : xLog
            ? [1, 10]
            : [0, 1],
  };
  const y: Axis = {
    field: yField,
    type: yLog ? "log" : "linear",
    domain: valid
      ? domain(
          includeZero ? Math.min(0, Number(stats.ymin)) : Number(stats.ymin),
          includeZero ? Math.max(0, Number(stats.ymax)) : Number(stats.ymax),
          yLog
        )
      : yLog
        ? [1, 10]
        : [0, 1],
  };
  // Palette records arrive in color_id order, so bins carry only counts over Arrow.
  const palette = records.filter((r) => Number(r.part) === 3).map((r) => (r.g === null ? null : String(r.g)));
  const namedColors = new Set(palette);
  const groups = new Set<ColorGroup>(palette);
  const marks: Mark[] = plottedRows.map((r) => {
    if (density) {
      const mark: Mark = {
        x: Number(r.nx),
        y: Number(r.ny),
        count: Number(r.count),
        bounds: [Number(r.x_min), Number(r.x_max), Number(r.y_min), Number(r.y_max)],
      };
      if (props.color) {
        mark.groups = [];
        let other = mark.count;
        for (const [index, key] of palette.entries()) {
          const count = Number(r[`color_${index + 1}`]);
          if (count) mark.groups.push({ key, count });
          other -= count;
        }
        if (other) {
          mark.groups.push({ key: undefined, count: other });
          groups.add(undefined);
        }
      }
      return mark;
    }
    const value = r.g === null ? null : String(r.g);
    const group = props.color && !namedColors.has(value) ? undefined : value;
    if (props.color) groups.add(group);
    const xValue = Number(r.x_min),
      yValue = Number(r.y_min);
    return {
      bounds: kind === "scatter" ? [xValue, xValue, yValue, yValue] : undefined,
      x: Number(r.nx),
      y: Number(r.ny),
      count: Number(r.contributors ?? 1),
      xValue: r.label_x === null ? null : String(r.label_x),
      yValue: r.label_y === null ? "(null)" : String(r.label_y),
      group,
      colorValue: value,
      run: Number(r.run),
      y0: normalize(yLog ? Math.max(y.domain[0], Number(r.y0)) : Number(r.y0), y),
    };
  });
  return {
    x,
    y,
    marks,
    plan: { sql: String(plotQuery), mode: density ? "density" : "points", columns, rows },
    total,
    valid,
    lineBacktracks: stats.line_backtracks === true,
    excluded: Number(stats.excluded),
    kind: kind as ChartKind,
    xKind,
    categories,
    groups: [...groups].sort((a, b) => String(a).localeCompare(String(b))),
    stacked,
    barAggregation,
    reduced: density || (kind === "line" && valid > pointBudget),
  };
}
