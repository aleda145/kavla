// Run make benchmark from the repo root, or npm run bench:selection in app/ for synthetic cases only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import { measureTaxiPlot, verifyTaxiSelection } from "./benchmark-taxi.ts";
import type { ChartData } from "./chart-data.ts";
import { chartHighlights } from "./geometry.ts";
import { scatterEnclosure } from "./scatter-enclosure.ts";
import type { Mark } from "./ScatterMarks.tsx";
import type { ChartSelection, Point } from "./selection.ts";

const { values } = parseArgs({
  options: { save: { type: "string" }, compare: { type: "string" }, taxi: { type: "boolean" } },
});
const offsets = [-0.08, -0.04, 0, 0.04, 0.08];
const samples = 20;

function scatter(columns: number, rows: number, density: boolean): ChartData {
  const size = columns * rows;
  const total = density ? 1_000_000 : size;
  let seed = 42;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const marks = Array.from({ length: size }, (_, i): Mark => {
    if (!density) {
      const x = random();
      const y = random();
      return { x, y, count: 1, bounds: [x, x, y, y] };
    }
    const x = ((i % columns) + 0.5) / columns;
    const y = (Math.floor(i / columns) + 0.5) / rows;
    const count = Math.floor(total / size) + Number(i < total % size);
    return {
      x,
      y,
      count,
      bounds: [x - 0.4 / columns, x + 0.4 / columns, y - 0.4 / rows, y + 0.4 / rows],
    };
  });
  return {
    kind: "scatter",
    x: { field: "x", type: "linear", domain: [0, 1] },
    y: { field: "y", type: "linear", domain: [0, 1] },
    xKind: "number",
    plan: { mode: density ? "density" : "points", columns, rows, sql: "" },
    marks,
    total,
    valid: total,
    excluded: 0,
    lineBacktracks: false,
    categories: [],
    groups: [],
    stacked: false,
    reduced: density,
  };
}

function ring(vertices: number, offset: number, radius: number): Point[] {
  return Array.from({ length: vertices }, (_, i) => {
    const angle = (2 * Math.PI * i) / vertices;
    return { x: 0.5 + offset + radius * Math.cos(angle), y: 0.5 + radius * Math.sin(angle) };
  });
}

type Scenario = {
  name: string;
  data: ChartData;
  vertices: number;
  radius?: number;
  invertedHole?: boolean;
  release?: boolean;
  outline?: (vertices: number, offset: number) => Point[];
  verify?: (data: ChartData, area: ChartSelection) => void;
};

const typical = scatter(125, 75, true);
const large = scatter(256, 256, true);
const scenarios: Scenario[] = [
  { name: "Small points", data: scatter(25, 20, false), vertices: 128 },
  { name: "Point limit", data: scatter(100, 100, false), vertices: 128 },
  { name: "Typical grid", data: typical, vertices: 128 },
  { name: "Inverted with hole", data: typical, vertices: 128, invertedHole: true },
  { name: "Small brush", data: large, vertices: 128, radius: 0.05 },
  { name: "Four edges", data: large, vertices: 4 },
  { name: "Large grid", data: large, vertices: 128 },
  { name: "Vertex limit", data: large, vertices: 512 },
  { name: "Release, typical", data: typical, vertices: 128, release: true },
  { name: "Release, large", data: large, vertices: 128, release: true },
];

// A slightly uneven, sloping outline follows the dense band of shorter trips.
function shortTrips(vertices: number, offset: number) {
  return Array.from({ length: vertices }, (_, i) => {
    const angle = (2 * Math.PI * i) / vertices;
    const dx = Math.cos(angle);
    return {
      x: 0.18 + offset + 0.16 * dx,
      y: 0.25 + 0.1 * dx + 0.13 * Math.sin(angle) + 0.008 * Math.sin(5 * angle),
    };
  });
}

function measure({ name, data, vertices, radius = 0.32, invertedHole, release, outline, verify }: Scenario) {
  const timings: number[] = [];
  const signatures: string[] = [];
  const membership = new Uint8Array(data.marks.length);
  // Give the first, sub-millisecond workload enough iterations for V8 to warm up.
  const warmup = offsets.length * (data.marks.length < 1000 ? 20 : 1);
  for (let i = 0; i < warmup + samples; i++) {
    const frame = i % offsets.length;
    const offset = offsets[frame];
    // A fresh outline includes the cost of building any edge index on each move.
    const area: ChartSelection = {
      version: 2,
      series: { kind: "scatter", xKind: "number" },
      semantics: "observations",
      policy: "live",
      sourceId: "source",
      sourceRevision: "1",
      sourceSQL: "",
      chartId: "chart",
      drawingId: "drawing",
      x: data.x,
      y: data.y,
      polygon: outline ? outline(vertices, offset) : ring(vertices, offset, radius),
      ...(invertedHole && { inverted: true, holes: [ring(32, offset, 0.15)] }),
    };
    if (i < offsets.length && offset === 0) verify?.(data, area);
    const hash = createHash("sha256");
    let elapsed: number;
    const start = performance.now();
    if (release) {
      const boxes = scatterEnclosure(data.marks, area);
      elapsed = performance.now() - start;
      hash.update(JSON.stringify(boxes));
    } else {
      const selected = chartHighlights(data, [area]).marks!;
      let rows = 0;
      for (const mark of selected) rows += mark.count;
      elapsed = performance.now() - start;
      for (let j = 0; j < data.marks.length; j++) membership[j] = Number(selected.has(data.marks[j]));
      hash.update(membership);
      hash.update(String(rows));
    }
    const signature = hash.digest("hex");
    if (i < offsets.length) signatures.push(signature);
    else {
      assert.equal(signature, signatures[frame], `${name} changed at frame ${frame}`);
      if (i >= warmup) timings.push(elapsed);
    }
  }
  return summarize(name, data.marks.length, vertices, timings, signatures.join(""));
}

function summarize(name: string, marks: number, vertices: number, timings: number[], output: string) {
  timings.sort((a, b) => a - b);
  return {
    name,
    marks,
    vertices,
    median: (timings[samples / 2 - 1] + timings[samples / 2]) / 2,
    p95: timings[Math.ceil(samples * 0.95) - 1],
    signature: createHash("sha256").update(output).digest("hex"),
  };
}

const environment = { node: process.version, cpu: cpus()[0]?.model, samples };
type Report = { environment: typeof environment; results: ReturnType<typeof measure>[] };
const baseline: Report | undefined = values.compare ? JSON.parse(readFileSync(values.compare, "utf8")) : undefined;
console.log(environment);
const loads = [];
const cacheHits = [];
if (values.taxi) {
  for (const mode of ["density", "colored", "points"] as const) {
    const { data, timings, cachedTimings } = await measureTaxiPlot(mode, samples);
    // Exclude the machine-specific SQL path from the fingerprint.
    const output = JSON.stringify({ ...data, plan: { ...data.plan, sql: "" } });
    loads.push(summarize(`Arrow, ${mode}`, data.marks.length, 0, timings, output));
    cacheHits.push(summarize(`Cached, ${mode}`, data.marks.length, 0, cachedTimings, output));
    if (mode === "density") {
      console.log(`Yellow taxi, October 2025: ${data.valid} trips in ${data.marks.length} occupied cells`);
      scenarios.push(
        { name: "Taxi, short trips", data, vertices: 128, outline: shortTrips },
        { name: "Taxi, broad lasso", data, vertices: 128 },
        { name: "Taxi, release", data, vertices: 128, outline: shortTrips, release: true, verify: verifyTaxiSelection }
      );
    }
  }
}
const results = [...scenarios.map(measure), ...loads, ...cacheHits];
if (baseline) {
  const fixture = ({ name, marks, vertices }: ReturnType<typeof measure>) => ({ name, marks, vertices });
  assert.deepEqual(baseline.results.map(fixture), results.map(fixture), "Benchmark cases changed");
  console.log("Baseline", baseline.environment);
}
console.table(
  results.map(({ name, marks, vertices, median, p95, signature }, i) => {
    const previous = baseline?.results[i];
    if (previous) assert.equal(signature, previous.signature, `${name} output differs from baseline`);
    return {
      name,
      marks,
      vertices,
      "median ms": median.toFixed(3),
      "p95 ms": p95.toFixed(3),
      ...(previous && {
        "baseline ms": previous.median.toFixed(3),
        speedup: (previous.median / median).toFixed(2) + "x",
      }),
    };
  })
);
if (values.save) writeFileSync(values.save, JSON.stringify({ environment, results }, null, 2) + "\n");
