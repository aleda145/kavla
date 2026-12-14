// Run make benchmark from the repo root, or npm run bench:selection in app/ for synthetic cases only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import { createGroupColors, pointStyle } from "./appearance.ts";
import { measureDrawingQueries } from "./benchmark-subscriptions.ts";
import {
  measureTaxiPlot,
  measureTaxiSQL,
  sqlSamples,
  taxiBars,
  taxiLine,
  verifyTaxiSelection,
} from "./benchmark-taxi.ts";
import type { ChartData } from "./chart-data.ts";
import { chartGeometry, chartHighlights, selectionRegion } from "./geometry.ts";
import { createScatterPainter } from "./scatter-canvas.ts";
import { scatterEnclosure } from "./scatter-enclosure.ts";
import type { Mark } from "./ScatterMarks.tsx";
import { ringHitTest, type ChartSelection, type Point } from "./selection.ts";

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
    inView: total,
    excluded: 0,
    lineBacktracks: false,
    categories: [],
    groups: [],
    stacked: false,
    reduced: density,
  };
}

function bars(slots: number, series = 1, stacked = false): ChartData {
  const marks: Mark[] = [];
  const groups = series === 1 ? [] : Array.from({ length: series }, (_, i) => String(i));
  let total = 0;
  for (let i = 0; i < slots; i++) {
    let up = 0.5,
      down = 0.5;
    for (let j = 0; j < series; j++) {
      const count = 1 + ((i + j) % 17);
      total += count;
      const value = ((i * 73 + j * 41) % 101) / 100;
      const positive = j % 2 === 0;
      const y0 = stacked ? (positive ? up : down) : 0;
      const y = stacked ? y0 + (positive ? value : -value) / series : value;
      if (positive) up = y;
      else down = y;
      marks.push({
        x: (i + 0.5) / slots,
        y,
        y0,
        count,
        xValue: i === 0 ? null : String(i),
        colorValue: groups[j] ?? null,
      });
    }
  }
  return {
    kind: "bar",
    x: { field: "category", type: "linear", domain: [-0.5, slots - 0.5] },
    y: { field: "value", type: "linear", domain: [stacked ? -1 : 0, 1] },
    xKind: "category",
    plan: { mode: "points", columns: 232, rows: 136, sql: "" },
    marks,
    total,
    valid: marks.length,
    inView: total,
    excluded: 0,
    lineBacktracks: false,
    categories: [],
    groups,
    stacked,
    barAggregation: "sum",
    reduced: false,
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
  color?: string;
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
  { name: "Bars, small", data: bars(500), vertices: 128 },
  { name: "Bars, limit", data: bars(10000), vertices: 128 },
  { name: "Bars, grouped", data: bars(2500, 4), vertices: 128, color: "color" },
  { name: "Bars, signed stacks", data: bars(2500, 4, true), vertices: 128, color: "color", invertedHole: true },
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

function measure({ name, data, vertices, radius = 0.32, invertedHole, color, release, outline, verify }: Scenario) {
  const timings: number[] = [];
  const signatures: string[] = [];
  const membership = new Uint8Array(data.marks.length);
  const geometry = chartGeometry(1018, 608, data.x, data.y);
  // Give the first, sub-millisecond workload enough iterations for V8 to warm up.
  const warmup = offsets.length * (data.marks.length < 1000 ? 20 : 1);
  for (let i = 0; i < warmup + samples; i++) {
    const frame = i % offsets.length;
    const offset = offsets[frame];
    // A fresh outline includes the cost of building any edge index on each move.
    let area: ChartSelection = {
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
    const hash = createHash("sha256");
    let elapsed: number;
    const start = performance.now();
    if (release) {
      const bound = selectionRegion(data, geometry, area.polygon, null, area.inverted, area.holes, {
        drawingId: area.drawingId,
      });
      elapsed = performance.now() - start;
      if (bound.series?.kind !== "scatter") throw new Error("Expected a scatter drawing.");
      hash.update(JSON.stringify(bound.series.boxes));
      area = { ...area, ...bound };
    } else {
      if (data.kind === "bar") {
        area = {
          ...area,
          ...selectionRegion(data, geometry, area.polygon, color ?? null, area.inverted, area.holes),
        };
      }
      const { marks: selectedMarks, mask } = chartHighlights(data, [area]);
      const selected = selectedMarks!;
      let rows = 0;
      for (const mark of selected) rows += mark.count;
      elapsed = performance.now() - start;
      if (area.series?.kind === "bar") hash.update(JSON.stringify(area.series.keys));
      for (let j = 0; j < data.marks.length; j++) membership[j] = Number(selected.has(data.marks[j]));
      if (data.kind === "scatter") assert.deepEqual(mask, membership);
      hash.update(membership);
      hash.update(String(rows));
    }
    if (i < offsets.length && offset === 0) verify?.(data, area);
    const signature = hash.digest("hex");
    if (i < offsets.length) signatures.push(signature);
    else {
      assert.equal(signature, signatures[frame], `${name} changed at frame ${frame}`);
      if (i >= warmup) timings.push(elapsed);
    }
  }
  return summarize(name, data.marks.length, vertices, timings, signatures.join(""));
}

// Refresh after a commit reparses the drawing metadata, so object identity changes.
function measureRefresh(name: string, data: ChartData) {
  const drawings = [
    { drawingId: "a", polygon: ring(128, -0.15, 0.25) },
    { drawingId: "b", polygon: ring(128, 0, 0.32), holes: [ring(32, 0, 0.15)] },
    { drawingId: "c", polygon: ring(128, 0.15, 0.25), inverted: true },
  ];
  const geometry = chartGeometry(1018, 608, data.x, data.y);
  const original = drawings.map(({ polygon, inverted, holes, drawingId }) => {
    const { series } = selectionRegion(data, geometry, polygon, null, inverted, holes, { drawingId });
    assert.ok(series?.kind === "scatter" && series.boxes);
    return series.boxes;
  });
  const expected = JSON.stringify(original);
  const serialized = JSON.stringify(drawings);
  const timings = [];
  for (let i = 0; i < samples + 3; i++) {
    const parsed: typeof drawings = JSON.parse(serialized);
    const start = performance.now();
    // Inverted continuous drawings store the inside boxes and exclude them at query time.
    const boxes = parsed.map((area) => scatterEnclosure(data.marks, { ...area, inverted: false }));
    const elapsed = performance.now() - start;
    boxes.forEach((result, index) => assert.equal(result, original[index], "Expected reused drawing boxes"));
    assert.equal(JSON.stringify(boxes), expected);
    if (i >= 3) timings.push(elapsed);
  }
  return summarize(name, data.marks.length, 128, timings, expected);
}

// Record the actual canvas commands separately so hashing isn't part of the redraw time.
function measureCanvas(mode: string, data: ChartData) {
  const { marks, plan } = data;
  const geometry = chartGeometry(1018, 608, data.x, data.y, plan.mode === "points");
  const colors = createGroupColors(data.groups, mode === "colored" ? "payment_type" : null, null);
  const maximum = marks.reduce((max, mark) => Math.max(max, mark.count), 1);
  const dpr = 1.5;
  const prepare = () => createScatterPainter(marks, geometry, plan, maximum, colors, dpr);
  const selections = offsets.map((offset) => {
    const hit = ringHitTest(shortTrips(128, offset), true);
    return new Set(marks.filter(hit));
  });
  let fills = 0;
  const hash = createHash("sha256");
  let checksum = 0;
  const ctx = {
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    rect() {},
    clip() {},
    clearRect() {},
    beginPath() {},
    fill() {},
    stroke() {},
    arc(x: number, y: number, r: number) {
      fills++;
      checksum += (x + y + r) * this.globalAlpha + this.fillStyle.length;
    },
    fillRect(x: number, y: number, w: number, h: number) {
      fills++;
      checksum += (x + y + w + h) * this.globalAlpha + this.fillStyle.length;
    },
  };
  const recorder = {
    ...ctx,
    fillRect(x: number, y: number, w: number, h: number) {
      hash.update(JSON.stringify([x, y, w, h, this.fillStyle, this.globalAlpha]));
    },
    arc(x: number, y: number, r: number, start: number, end: number) {
      hash.update(
        JSON.stringify([x, y, r, start, end, this.fillStyle, this.globalAlpha, this.strokeStyle, this.lineWidth])
      );
    },
  };
  const paint = prepare();
  paint(recorder, null, false);
  for (const selection of selections) paint(recorder, selection, true);
  const output = hash.digest("hex");
  const first: number[] = [];
  const redraw: number[] = [];
  for (let i = 0; i < samples + offsets.length; i++) {
    const selection = selections[i % offsets.length];
    const start = performance.now();
    prepare()(ctx, null, false);
    const middle = performance.now();
    paint(ctx, selection, true);
    const end = performance.now();
    if (i >= offsets.length) {
      first.push(middle - start);
      redraw.push(end - middle);
    }
  }
  assert.ok(Number.isFinite(checksum) && checksum > 0);
  const frames = selections.map((selected) => ({
    selected,
    mask: Uint8Array.from(marks, (mark) => Number(selected.has(mark))),
  }));
  const drag: number[] = [];
  fills = 0;
  for (let i = 0; i < samples + frames.length * 5; i++) {
    const frame = frames[i % frames.length];
    const previous = frames[(i + frames.length - 1) % frames.length];
    if (i === frames.length * 5) fills = 0;
    const start = performance.now();
    paint(ctx, frame.selected, false, { previous: previous.mask, current: frame.mask });
    const elapsed = performance.now() - start;
    if (i >= frames.length * 5) drag.push(elapsed);
  }
  console.log(`Taxi ${mode} drag, ${fills / samples} fills per frame`);
  const dragHash = createHash("sha256");
  type Rect = [number, number, number, number];
  const clears: Rect[] = [];
  const clips: Rect[] = [];
  const commands: string[] = [];
  const dragRecorder = {
    ...ctx,
    clearRect(...bounds: Rect) {
      clears.push(bounds);
    },
    rect(...bounds: Rect) {
      clips.push(bounds);
    },
    fillRect(x: number, y: number, w: number, h: number) {
      commands.push(JSON.stringify([x, y, w, h, this.fillStyle, this.globalAlpha]));
    },
    arc(x: number, y: number, r: number) {
      commands.push(JSON.stringify([x, y, r, this.fillStyle, this.globalAlpha]));
    },
  };
  // Compare incremental commands to the corresponding part of the full drawing.
  // Every changed point must fit in the clip, including its stroke.
  for (const [i, { selected, mask }] of frames.entries()) {
    const previous = frames[(i + frames.length - 1) % frames.length].mask;
    commands.length = 0;
    paint(dragRecorder, selected, false);
    const full = commands.splice(0);
    for (const command of full) dragHash.update(command);
    clears.length = clips.length = 0;
    paint(dragRecorder, selected, false, { previous, current: mask });
    const expected: string[] = [];
    if (plan.mode === "points") {
      assert.equal(clears.length, 1);
      assert.deepEqual(clears[0], clips[0]);
      const [left, top, width, height] = clears[0];
      const { radius, stroke } = pointStyle(marks.length);
      const pad = radius + stroke / 2 + 1 / dpr;
      marks.forEach((mark, j) => {
        const { x, y } = geometry.fromAnalytical(mark);
        if (previous[j] !== mask[j]) {
          assert.ok(x - pad >= left && x + pad <= left + width);
          assert.ok(y - pad >= top && y + pad <= top + height);
        }
        if (x + pad >= left && x - pad <= left + width && y + pad >= top && y - pad <= top + height)
          expected.push(full[j]);
      });
    } else {
      let offset = 0;
      const erased: Rect[] = [];
      const snap = (value: number) => Math.round(value * dpr) / dpr;
      const dx = geometry.plot.width / plan.columns / 2;
      const dy = geometry.plot.height / plan.rows / 2;
      marks.forEach((mark, j) => {
        const count = mark.groups?.length ?? 1;
        if (previous[j] !== mask[j]) {
          expected.push(...full.slice(offset, offset + count));
          if (mark.groups) {
            const { x, y } = geometry.fromAnalytical(mark);
            const left = snap(x - dx),
              top = snap(y - dy);
            erased.push([left, top, snap(x + dx) - left, snap(y + dy) - top]);
          }
        }
        offset += count;
      });
      assert.deepEqual(clears, erased);
    }
    assert.deepEqual(commands, expected);
  }
  return [
    summarize(`First draw, ${mode}`, marks.length, 0, first, output),
    summarize(`Redraw, ${mode}`, marks.length, 128, redraw, output),
    summarize(`Drag, ${mode}`, marks.length, 128, drag, dragHash.digest("hex")),
  ];
}

function summarize(name: string, marks: number, vertices: number, timings: number[], output: string) {
  timings.sort((a, b) => a - b);
  const n = timings.length;
  return {
    name,
    marks,
    vertices,
    median: (timings[Math.floor((n - 1) / 2)] + timings[Math.floor(n / 2)]) / 2,
    p95: timings[Math.ceil(n * 0.95) - 1],
    signature: createHash("sha256").update(output).digest("hex"),
  };
}

const environment = { node: process.version, cpu: cpus()[0]?.model, samples, ...(values.taxi && { sqlSamples }) };
type Report = { environment: typeof environment; results: ReturnType<typeof measure>[] };
const baseline: Report | undefined = values.compare ? JSON.parse(readFileSync(values.compare, "utf8")) : undefined;
console.log(environment);
const loads = [];
const cacheHits = [];
const canvas = [];
const drags = [];
const sqlPlots = new Map<string, ChartData>();
let taxiDensity: ChartData | undefined;
if (values.taxi) {
  const stacked = await taxiBars();
  sqlPlots.set("stacked bars", stacked);
  scenarios.push({
    name: "Taxi, stacked bars",
    data: stacked,
    vertices: 128,
    color: "payment_type",
    verify: verifyTaxiSelection,
  });
  for (const mode of ["density", "colored", "points"] as const) {
    const { data, timings, cachedTimings } = await measureTaxiPlot(mode, samples);
    if (mode !== "points") sqlPlots.set(mode, data);
    // Exclude the machine-specific SQL path from the fingerprint.
    const output = JSON.stringify({ ...data, plan: { ...data.plan, sql: "" } });
    loads.push(summarize(`Arrow, ${mode}`, data.marks.length, 0, timings, output));
    cacheHits.push(summarize(`Cached, ${mode}`, data.marks.length, 0, cachedTimings, output));
    const [first, redraw, drag] = measureCanvas(mode, data);
    canvas.push(first, redraw);
    drags.push(drag);
    if (mode === "density") {
      taxiDensity = data;
      console.log(`Yellow taxi, October 2025: ${data.valid} trips in ${data.marks.length} occupied cells`);
      scenarios.push(
        { name: "Taxi, short trips", data, vertices: 128, outline: shortTrips },
        { name: "Taxi, broad lasso", data, vertices: 128 },
        { name: "Taxi, release", data, vertices: 128, outline: shortTrips, release: true, verify: verifyTaxiSelection }
      );
    }
  }
}
const results = [
  ...scenarios.map(measure),
  ...loads,
  ...cacheHits,
  ...canvas,
  measure({ name: "Release, points", data: scatter(100, 100, false), vertices: 128, release: true }),
  measure({ name: "Release, inverted", data: typical, vertices: 128, release: true, invertedHole: true }),
  measureRefresh("Refresh, large", large),
];
if (taxiDensity) results.push(measureRefresh("Taxi, refresh", taxiDensity));
for (const editQuery of [false, true]) {
  const { timings, output, shapes } = measureDrawingQueries(samples, editQuery);
  results.push(summarize(editQuery ? "Linked query edit" : "Unrelated drawing", shapes, 0, timings, output));
}
results.push(...drags);
if (values.taxi) sqlPlots.set("line", await taxiLine());
for (const [name, data] of sqlPlots) {
  const output = JSON.stringify({ ...data, plan: { ...data.plan, sql: "" } });
  results.push(summarize(`DuckDB, ${name}`, data.marks.length, 0, measureTaxiSQL(data), output));
}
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
