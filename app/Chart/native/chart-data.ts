import { barAggregationLabels, type BarAggregation, type ChartShape } from "../chart-shape-types.ts";
import { domain, pointBudget, type ScatterPlan } from "./planner.ts";
import { chartValueSQL, identifier, normalize, type Axis } from "./selection.ts";
import type { Mark } from "./ScatterMarks";
import type { decodeIPC } from "@uwdata/mosaic-core";
import type { Query } from "@uwdata/mosaic-sql";
import { barPlot, maxBars } from "./bar-plot.ts";
import { mapPlot } from "./map-plot.ts";
import { maxHexRadiusMeters, type HexWindow } from "./hex-grid.ts";
import { linePlot } from "./line-plot.ts";
import { readOnlyTable, scatterPlot } from "./scatter-plot.ts";
import { coordinateLimit, loadPlotCoordinates, type ScatterCoordinates } from "./scatter-coordinates.ts";
import type { PlotInput } from "./plot-query.ts";

export class RepeatedBarKeysError extends Error {}
export class TooManyBarsError extends Error {
  constructor(readonly canClearColor: boolean) {
    super(`More than ${maxBars.toLocaleString()} bars`);
  }
}
export class ChartConfigurationError extends Error {}

export type ChartKind = "scatter" | "line" | "bar" | "map";
export type XKind = "number" | "time" | "category";
// Undefined is the shared Other color. SQL NULL remains a distinct color value.
export type ColorGroup = string | null | undefined;
export type ChartData = {
  // Session-only identity of the verified base table behind this overview.
  reusableTable?: string;
  x: Axis;
  y: Axis;
  marks: Mark[];
  // Cached numeric points can regenerate labels from their original doubles.
  numericPoints?: boolean;
  // Temporary preview only. Never publish this plot as a source for linked charts.
  approximate?: boolean;
  plan: ScatterPlan;
  hexRadiusMeters?: number;
  total: number;
  valid: number;
  // Source rows inside the axes. Unknown while previewing a reduced plot.
  inView: number | null;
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
type PlotTable = ReturnType<typeof decodeIPC>;
// Mosaic owns the revision-qualified Arrow tables. Evicting a table also lets its
// processed marks be collected, without retaining a history of chart sizes.
export type ChartDataCache = WeakMap<PlotTable, { key: string; data: ChartData }>;
export type ChartQuery = (sql: Query) => PromiseLike<PlotTable>;
export const isNumericColumn = (type: string) =>
  /^(U?INT|U?BIGINT|HUGEINT|SMALLINT|TINYINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test(type);
export const isCoordinateColumn = (type: string) =>
  /^(?:U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|INT\d*)|FLOAT\d*|DOUBLE(?: PRECISION)?|REAL|(?:DECIMAL|NUMERIC)(?:\([\d, ]+\))?)$/i.test(
    type
  );
export function mapCoordinates(schema: { name: string; type: string }[]) {
  const numeric = schema.filter((column) => isCoordinateColumn(column.type));
  return {
    x: numeric.find((column) => /^(lon|lng|long|longitude)$/i.test(column.name))?.name,
    y: numeric.find((column) => /^(lat|latitude)$/i.test(column.name))?.name,
  };
}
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
  if (kind === "map") return "number";
  if (kind === "bar") return "category";
  if (/^(DATE|TIMESTAMP|DATETIME)/i.test(type)) return "time";
  if (isNumericColumn(type)) return "number";
  if (!type && /(date|timestamp|created_at|updated_at)/i.test(field)) return "time";
  return "category";
}

export function scatterGrid(width: number, height: number) {
  const bins = (pixels: number) => Math.max(1, Math.min(256, Math.floor(pixels / 4)));
  return { columns: bins(width), rows: bins(height) };
}

export async function loadChartData(
  query: ChartQuery,
  source: {
    sql: string;
    revision?: string;
    rowCount?: number;
    reuse?: { table: string; useView: boolean; sql?: string };
    schema: { name: string; type: string }[];
  },
  props: ChartShape["props"],
  options: {
    xLog: boolean;
    yLog: boolean;
    width: number;
    height: number;
    hexColumns?: number;
    hexRadiusMeters?: number;
    hexWindow?: HexWindow;
    chartCache?: ChartDataCache;
    coordinateCache?: ScatterCoordinates;
    viewport?: PlotInput["viewport"];
  }
): Promise<ChartData> {
  const kind = props.chartType ?? "scatter";
  if (!["scatter", "line", "bar", "map"].includes(kind))
    throw new ChartConfigurationError(`Unsupported chart type: ${kind}. Choose another chart type.`);
  const map = kind === "map";
  const hexagons = map && props.mapLayer === "hexagons";
  if (hexagons && props.color) props = { ...props, color: null };
  const barAggregation = kind === "bar" ? (props.barAggregation ?? "sum") : undefined;
  const countRows = barAggregation === "count";
  const yField = countRows ? props.x : props.y;
  if (!props.x || !yField) throw new ChartConfigurationError("Choose X and Y columns below.");
  for (const field of [props.x, yField, props.color].filter((v): v is string => v !== null)) {
    if (!source.schema.some((column) => column.name === field))
      throw new ChartConfigurationError(`Column “${field}” is no longer available. Choose a new column.`);
  }
  const xType = source.schema.find((c) => c.name === props.x)!.type;
  const yType = source.schema.find((c) => c.name === yField)?.type ?? "";
  if (map && (!isCoordinateColumn(xType) || !isCoordinateColumn(yType)))
    throw new ChartConfigurationError("Choose numeric longitude and latitude columns in degrees.");
  const colorField = source.schema.find((c) => c.name === props.color);
  const xKind = xKindFor(props.x, xType, kind as ChartKind);
  const stacked = Boolean(props.color && props.isStacked && kind === "bar");
  const xLog = !map && options.xLog && xKind === "number",
    yLog = !map && options.yLog && kind !== "bar";
  const limit = props.limit === null ? "" : ` LIMIT ${Math.max(1, Math.floor(props.limit))}`;
  if (props.limit !== null && !Number.isFinite(props.limit))
    throw new ChartConfigurationError("The saved row limit must be a finite number.");
  const rawX = `s.${identifier(props.x)}`,
    rawY = countRows ? "1" : `s.${identifier(yField)}`;
  const valueX = chartValueSQL(rawX, xKind === "time" ? "time" : "number");
  const rawGroup = props.color ? `s.${identifier(props.color)}` : undefined;
  const integer = /^U?(TINYINT|SMALLINT|INTEGER|BIGINT)$/i;
  const eligible = map
    ? "vx BETWEEN -180 AND 180 AND vy BETWEEN -90 AND 90"
    : `isfinite(vx) AND isfinite(vy)${xLog ? " AND vx > 0" : ""}${yLog ? " AND vy > 0" : ""}`;
  const grid = scatterGrid(options.width, options.height);
  const columns = hexagons ? (options.hexColumns ?? 24) : grid.columns;
  const rows = grid.rows;
  const radius = options.hexRadiusMeters;
  if (hexagons && (!Number.isInteger(columns) || columns < 4 || columns > 192))
    throw new ChartConfigurationError("Invalid hexagon column count.");
  if (hexagons && radius !== undefined && (!Number.isFinite(radius) || radius < 1 || radius > maxHexRadiusMeters))
    throw new ChartConfigurationError(`Hexagon radius must be between 1 and ${maxHexRadiusMeters} meters.`);
  // The recorded row count is only a planning hint. The SQL checks the current snapshot.
  const smallScatter =
    kind === "scatter" && Math.min(source.rowCount ?? Infinity, props.limit ?? Infinity) <= pointBudget;
  const includeZero = !map && !yLog && yBaseline(props) === "zero";
  // Mosaic caches by SQL. The bounds query is independent of plot dimensions and color.
  const stamp = source.revision === undefined ? "" : `/* kavla-view ${encodeURIComponent(source.revision)} */\n`;
  const input: PlotInput = {
    source: `${stamp}SELECT * FROM (${source.sql})${limit}`,
    rawX,
    integerX: integer.test(xType),
    rawY,
    valueX,
    group: rawGroup ? `CAST(${rawGroup} AS VARCHAR)` : "NULL::VARCHAR",
    integerGroup:
      !map && !options.viewport && !smallScatter && colorField && integer.test(colorField.type) ? rawGroup : undefined,
    color: Boolean(props.color),
    xKind,
    xLog,
    yLog,
    includeZero,
    eligible,
    width: options.width,
    columns,
    rows,
    viewport: options.viewport,
  };
  // Only use the projected doubles as point labels when they preserve the
  // source values. DECIMAL, BIGINT, text and time need the original strings.
  const numericLabel = /^(DOUBLE|U?(TINYINT|SMALLINT|INTEGER))$/i;
  const pointLabels = numericLabel.test(xType) && numericLabel.test(yType);
  const lineNumber = (type: string) => numericLabel.test(type) || /^U?BIGINT$/i.test(type);
  const lineLabels =
    lineNumber(yType) && (lineNumber(xType) || /^(DATE|TIMESTAMP|TIMESTAMP_MS|TIMESTAMP_S)$/i.test(xType));
  // Document uploads are immutable. For attachments, verify the physical
  // table once for the overview, before caching rows or allowing any links.
  const reuse = !map && !options.viewport && props.limit === null && xKind !== "category" ? source.reuse : undefined;
  const upload = reuse?.table.startsWith("uploaded_files.");
  const physical =
    reuse && !upload ? await readOnlyTable(query, reuse.table, { x: props.x, y: yField }, input.source) : null;
  const reusableTable = upload || physical ? reuse?.table : undefined;
  if (
    (kind === "scatter" || (kind === "line" && lineLabels)) &&
    options.coordinateCache &&
    reusableTable &&
    !props.color &&
    xKind !== "category" &&
    !xLog &&
    !yLog &&
    !includeZero &&
    source.rowCount !== undefined &&
    source.rowCount > 0 &&
    (kind === "line" || source.rowCount > pointBudget || pointLabels) &&
    source.rowCount <= coordinateLimit
  ) {
    const plot = await loadPlotCoordinates(
      query,
      options.coordinateCache,
      input.source,
      valueX,
      rawY,
      { x: props.x, y: yField, xKind },
      { columns, rows },
      pointLabels,
      kind === "line"
        ? {
            width: options.width,
            rawX,
            date: xType.toUpperCase() === "DATE",
            bigintX: /^U?BIGINT$/i.test(xType),
            bigintY: /^U?BIGINT$/i.test(yType),
          }
        : undefined
    );
    if (plot) {
      plot.reusableTable = reusableTable;
      return plot;
    }
  }
  let plotQuery: Query;
  let table: PlotTable;
  let stats: Record<string, unknown>;
  if (kind === "scatter") {
    ({ table, stats, plotQuery } = await scatterPlot(
      query,
      input,
      reuse?.useView ? null : physical,
      stamp,
      reuse?.sql,
      colorField
    ));
  } else {
    if (kind === "bar") {
      const nativeMeasure = isNumericColumn(yType) && !yType.includes("[") && !/^INTERVAL/i.test(yType);
      plotQuery = barPlot(input, barAggregation!, stacked, nativeMeasure);
    } else {
      plotQuery = map
        ? mapPlot(input, hexagons, radius, options.hexColumns === undefined, options.hexWindow)
        : linePlot(input);
    }
    table = await query(plotQuery);
    stats = table.get(0);
  }
  if (stats.bar_overflow) {
    throw new TooManyBarsError(
      Boolean(props.color && props.color !== props.x && Number(stats.category_count) <= maxBars)
    );
  }
  if (stats.repeated_bar_keys) throw new RepeatedBarKeysError("Multiple source rows per bar.");
  const total = Number(stats.total);
  const valid = Number(stats.valid);
  const categoryCount = Number(stats.category_count);
  const density = (kind === "scatter" || (map && !hexagons)) && valid > pointBudget;
  const x: Axis = options.viewport?.x ?? {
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
  const y: Axis = options.viewport?.y ?? {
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
  // The same marks query can be paired with separate scatter stats. Check the
  // resulting axes and counts as well as the chart settings before reusing it.
  const excluded = Number(stats.excluded);
  const lineBacktracks = stats.line_backtracks === true;
  const cacheKey = JSON.stringify([
    reusableTable,
    kind,
    hexagons,
    barAggregation,
    stacked,
    props.color,
    xKind,
    x,
    y,
    total,
    valid,
    excluded,
    lineBacktracks,
  ]);
  const cached = options.chartCache?.get(table);
  if (cached?.key === cacheKey) {
    const { data } = cached;
    // A resize can reuse the same table. Keep the previous chart's plan intact.
    if (data.plan.columns !== columns || data.plan.rows !== rows) {
      cached.data = { ...data, plan: { ...data.plan, columns, rows } };
    }
    return cached.data;
  }
  // plotQuery orders by part, then ord. Direct table scatter supplies stats separately,
  // so its first row can already be a mark. Leave unused Arrow columns untouched.
  const column = (name: string): ArrayLike<unknown> => table.getChild(name).toArray();
  const part = column("part");
  let start = Number(part[0]) === 0 ? 1 : 0;
  const categories: ChartData["categories"] = [];
  const labels = start < table.numRows && (xKind === "category" || (!density && !hexagons)) ? column("label_x") : [];
  if (Number(part[start]) === 1) {
    const ord = column("ord");
    for (; Number(part[start]) === 1; start++) {
      const key = labels[start] === null ? null : String(labels[start]);
      categories.push({ value: Number(ord[start]), label: key ?? "(null)", key });
    }
  }
  let end = table.numRows;
  while (end > start && Number(part[end - 1]) === 3) end--;
  // Palette records arrive in color_id order, so bins carry only counts over Arrow.
  const palette: (string | null)[] = [];
  for (let i = end; i < table.numRows; i++) {
    const value = table.getChild("g").get(i);
    palette.push(value === null ? null : String(value));
  }
  const groups = new Set<ColorGroup>(palette);
  const marks: Mark[] = [];
  const nx = start < end ? column("nx") : [];
  const ny = start < end ? column("ny") : [];
  if (hexagons && start < end) {
    const counts = column("count");
    for (let i = start; i < end; i++) {
      marks.push({ x: Number(nx[i]), y: Number(ny[i]), count: Number(counts[i]) });
    }
  } else if (density && start < end) {
    const counts = column("count");
    const xmin = column("x_min"),
      xmax = column("x_max");
    const ymin = column("y_min"),
      ymax = column("y_max");
    const colors = palette.map((_, index) => column(`color_${index + 1}`));
    for (let i = start; i < end; i++) {
      const mark: Mark = {
        x: Number(nx[i]),
        y: Number(ny[i]),
        count: Number(counts[i]),
        bounds: [Number(xmin[i]), Number(xmax[i]), Number(ymin[i]), Number(ymax[i])],
      };
      if (props.color) {
        mark.groups = [];
        let other = mark.count;
        for (let j = 0; j < colors.length; j++) {
          const count = Number(colors[j][i]);
          if (count) mark.groups.push({ key: palette[j], count });
          other -= count;
        }
        if (other) {
          mark.groups.push({ key: undefined, count: other });
          groups.add(undefined);
        }
      }
      marks.push(mark);
    }
  } else if (start < end) {
    const xs = kind === "scatter" ? column("x_min") : null;
    const ys = kind === "scatter" ? column("y_min") : null;
    const yLabels = column("label_y");
    const colors = props.color ? column("g") : null;
    const contributors = table.getChild("contributors")?.toArray();
    const runs = column("run");
    const baselines = column("y0");
    for (let i = start; i < end; i++) {
      const value = colors && colors[i] !== null ? String(colors[i]) : null;
      const group = props.color && !groups.has(value) ? undefined : value;
      if (props.color) groups.add(group);
      const xValue = Number(xs?.[i]),
        yValue = Number(ys?.[i]);
      const base = Number(baselines[i]);
      marks.push({
        bounds: kind === "scatter" ? [xValue, xValue, yValue, yValue] : undefined,
        x: Number(nx[i]),
        y: Number(ny[i]),
        count: Number(contributors?.[i] ?? 1),
        xValue: labels[i] === null ? null : String(labels[i]),
        yValue: yLabels[i] === null ? "(null)" : String(yLabels[i]),
        group,
        colorValue: value,
        run: Number(runs[i]),
        y0: normalize(yLog ? Math.max(y.domain[0], base) : base, y),
      });
    }
  }
  const data: ChartData = {
    reusableTable,
    x,
    y,
    marks,
    ...(hexagons && stats.hex_radius_m != null && { hexRadiusMeters: Number(stats.hex_radius_m) }),
    plan: { sql: String(plotQuery), mode: hexagons ? "hexagons" : density ? "density" : "points", columns, rows },
    total,
    valid,
    // Lines retain offscreen neighbors and omit intermediate points. Scatter
    // already filters to the viewport before counting and binning.
    inView: kind === "bar" ? marks.reduce((n, mark) => n + mark.count, 0) : Number(stats.in_window ?? valid),
    lineBacktracks,
    excluded,
    kind: kind as ChartKind,
    xKind,
    categories,
    groups: [...groups].sort((a, b) => String(a).localeCompare(String(b))),
    stacked,
    barAggregation,
    reduced: hexagons || density || (kind === "line" && valid > pointBudget),
  };
  options.chartCache?.set(table, { key: cacheKey, data });
  return data;
}
