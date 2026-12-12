import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { decodeIPC } from "@uwdata/mosaic-core";
import { quoteSqlString } from "../../src/duckdb/sql.ts";
import { loadChartData, type ChartData, type ChartDataCache, type ChartQuery } from "./chart-data.ts";
import { createVisualizationSession } from "./coordinator.ts";
import { chartHighlights } from "./geometry.ts";
import { scatterEnclosure } from "./scatter-enclosure.ts";
import { selectionSQL, type ChartSelection } from "./selection.ts";

const file = fileURLToPath(new URL("../../../data/yellow_taxi_2025-10.parquet", import.meta.url));
// Keep the main fare distribution visible despite extreme distance and charge outliers.
const source = `SELECT trip_distance, total_amount, payment_type FROM read_parquet(${quoteSqlString(file)}, file_row_number=true)
  WHERE trip_distance > 0 AND trip_distance <= 20 AND total_amount > 0 AND total_amount <= 120`;
const barSource = `SELECT PULocationID, payment_type FROM read_parquet(${quoteSqlString(file)})`;

function duckdb<T = Record<string, unknown>[]>(sql: string): T {
  const output = execFileSync("duckdb", ["-batch", "-bail", "-json", ":memory:", "-c", sql], {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(output);
}

type TaxiPlot = "density" | "colored" | "points";

function taxiPlot(query: ChartQuery, mode: TaxiPlot | "bars" | "line", chartCache?: ChartDataCache) {
  const bars = mode === "bars";
  const x = bars ? "PULocationID" : "trip_distance";
  const y = bars ? null : "total_amount";
  const sql = bars
    ? barSource + " ORDER BY PULocationID, payment_type"
    : mode === "points"
      ? source + " ORDER BY file_row_number LIMIT 10000"
      : mode === "line"
        ? source + " ORDER BY file_row_number"
        : source;
  return loadChartData(
    query,
    {
      sql,
      schema: [
        { name: x, type: bars ? "INTEGER" : "DOUBLE" },
        ...(bars ? [] : [{ name: "total_amount", type: "DOUBLE" }]),
        { name: "payment_type", type: "BIGINT" },
      ],
    },
    {
      x,
      y,
      name: "Yellow taxi fares",
      sourceShapeId: null,
      chartType: bars ? "bar" : mode === "line" ? "line" : "scatter",
      color: bars || mode === "colored" ? "payment_type" : null,
      yAxisScale: "default",
      isStacked: bars,
      barAggregation: bars ? "count" : "none",
      limit: null,
      w: 1082,
      h: 750,
    },
    { width: 928, height: 544, xLog: false, yLog: false, chartCache }
  );
}

function taxiArrow(sql: string) {
  const rows = duckdb(`SELECT * FROM (${sql}) ORDER BY part, ord, ny, nx`);
  const columns = Object.fromEntries(Object.keys(rows[0]).map((key) => [key, rows.map((row) => row[key])]));
  return tableToIPC(tableFromArrays(columns), "stream");
}

export async function taxiBars() {
  const data = await taxiPlot(async (sql) => decodeIPC(taxiArrow(String(sql))), "bars");
  assert.equal(
    data.marks.reduce((sum, mark) => sum + mark.count, 0),
    data.total
  );
  return data;
}

export function taxiLine() {
  return taxiPlot(async (sql) => decodeIPC(taxiArrow(String(sql))), "line");
}

export const sqlSamples = 5;

// Use DuckDB's own elapsed time so process startup and JSON transfer stay outside the sample.
export function measureTaxiSQL(data: ChartData) {
  const timings: number[] = [];
  for (let i = 0; i < sqlSamples; i++) {
    const profile = duckdb<{ query?: { total_time: number }; latency?: number }>(
      `SET threads=12; SET memory_limit='3.1GiB'; EXPLAIN (ANALYZE, FORMAT JSON) ${data.plan.sql}`
    );
    const seconds = profile.query?.total_time ?? profile.latency;
    assert.ok(seconds && Number.isFinite(seconds), "Expected a DuckDB JSON profile with elapsed time");
    timings.push(seconds * 1000);
  }
  return timings;
}

// The standalone DuckDB CLI returns JSON. Encode it once during setup, then measure
// the same decoded Mosaic cache hit and chart conversion used in NativeChart.
export async function measureTaxiPlot(mode: TaxiPlot, samples: number) {
  let queries = 0;
  const session = createVisualizationSession(async (sql) => {
    queries++;
    return taxiArrow(sql);
  });
  try {
    const signal = new AbortController().signal;
    const query: ChartQuery = (sql) => session.coordinator.queryPlot(sql, signal);
    const data = await taxiPlot(query, mode, session.chartCache);
    assert.equal(
      data.marks.reduce((sum, mark) => sum + mark.count, 0),
      data.valid
    );
    async function measure(chartCache?: ChartDataCache) {
      const timings: number[] = [];
      for (let i = 0; i < samples + 3; i++) {
        const start = performance.now();
        const result = await taxiPlot(query, mode, chartCache);
        const elapsed = performance.now() - start;
        if (chartCache) assert.equal(result, data, "Expected the same processed chart");
        else assert.notEqual(result.marks, data.marks, "Arrow benchmark must rebuild marks");
        if (i >= 3) timings.push(elapsed);
      }
      return timings;
    }
    const timings = await measure();
    const cachedTimings = await measure(session.chartCache);
    assert.equal(queries, 1, "Repeated loads should hit the Mosaic cache");
    return { data, timings, cachedTimings };
  } finally {
    session.dispose();
  }
}

// Check the linked query once, outside the timed drag and release loops.
export function verifyTaxiSelection(data: ChartData, area: ChartSelection) {
  const sql =
    data.kind === "bar"
      ? selectionSQL(barSource, area)
      : selectionSQL(source, {
          ...area,
          series: { kind: "scatter", xKind: "number", boxes: scatterEnclosure(data.marks, area) },
        });
  const [result] = duckdb(`SELECT count(*) AS trips FROM (${sql})`);
  let highlighted = 0;
  for (const mark of chartHighlights(data, [area]).marks!) highlighted += mark.count;
  assert.ok(highlighted > 0 && highlighted < data.total);
  assert.equal(Number(result.trips), highlighted, "Taxi SQL and highlighted trip counts differ");
  console.log(`Taxi ${data.kind} lasso matched ${highlighted} trips in both the chart and DuckDB`);
}
