import assert from "node:assert/strict";
import { atom, computed, react } from "@tldraw/state";
import type { Editor, TLShapeId } from "tldraw";
import { drawingQueryId } from "../../SQLTextArea/selected-area.ts";

// Use the same computed signal and subscription as useValue without mounting React.
export function measureDrawingQueries(samples: number, editQuery: boolean) {
  const charts = Array.from({ length: 20 }, (_, i) => ({
    id: `shape:chart_${i}` as TLShapeId,
    type: "chart-shape",
    props: { name: `chart_${i}` },
    meta: {},
  }));
  const queries = charts.map((chart, i) => ({
    id: `shape:query_${i}`,
    type: "query-node",
    props: { language: "sql", text: `SELECT * FROM ${chart.props.name}_selected` },
    meta: {
      selectedAreaChartId: chart.id,
      chartRows: { kind: "selection", name: `${chart.props.name}_selected` },
    },
  }));
  const drawings = Array.from({ length: 960 }, (_, i) => ({ id: `shape:draw_${i}`, type: "draw", x: i }));
  const page = atom("page shapes", [...queries, ...charts, ...drawings]);
  const editor = {
    getCurrentPageShapes: () => page.get(),
    getShape: (id: TLShapeId) => charts.find((chart) => chart.id === id),
    getCurrentPage: () => ({ meta: {} }),
  } as unknown as Editor;
  const ids = new Array<TLShapeId | undefined>(charts.length);
  let updates = 0;
  const stops = charts.map((chart, i) => {
    const value = computed("chart drawing query", () => drawingQueryId(editor, chart.id, "selection"));
    return react("chart footer", () => {
      ids[i] = value.get();
      updates++;
    });
  });
  const timings = [];
  const output = [];
  try {
    for (let i = 0; i < samples + 10; i++) {
      const next = page.get().slice();
      if (editQuery) {
        next[0] = { ...queries[0], props: { text: i % 2 ? queries[0].props.text : "SELECT 1" } };
      } else {
        next[next.length - 1] = { ...drawings[drawings.length - 1], x: i };
      }
      if (i === 10) updates = 0;
      const start = performance.now();
      page.set(next);
      const elapsed = performance.now() - start;
      const expected = queries.map((query, j) => (editQuery && j === 0 && i % 2 === 0 ? undefined : query.id));
      assert.deepEqual(ids, expected);
      if (i >= 10) {
        timings.push(elapsed);
        output.push(JSON.stringify(ids));
      }
    }
  } finally {
    stops.forEach((stop) => stop());
  }
  assert.equal(updates, editQuery ? samples : 0, "Only the edited chart's footer should update");
  console.log(`Chart footer updates during ${samples} ${editQuery ? "query edits" : "drawing moves"}: ${updates}`);
  return { timings, output: output.join(""), shapes: page.get().length };
}
