import { createPlotDrag } from "./viz-drag.ts";
import { Priority } from "@uwdata/mosaic-core";
import { loadChartData, scatterGrid, type ChartData } from "./chart-data.ts";
import { scatterZoom } from "./chart-zoom.ts";
import type { createVisualizationSession } from "./coordinator.ts";
import { linkedRowCount, linkedScatter } from "./linked-scatter.ts";
import { linkedLineCoordinates } from "./scatter-coordinates.ts";
import { readOnlyTable } from "./scatter-plot.ts";
import { pointSelectionRegion } from "./geometry.ts";
import type { ChainPlot, ChainRequest, LinkInput, LinkRequest, PlotRequest, VizTransport } from "./viz-session.ts";

// Keep at most the last overview and zoom detail per mounted chart. The
// coordinate LRU owns the rows separately, so a displayed plot can't pin them.
type Slot = { id: number; data: ChartData };
export function createVizRuntime(session: ReturnType<typeof createVisualizationSession>): VizTransport {
  const { coordinator, chartCache, coordinateCache } = session;
  const overviews = new Map<string, Slot>();
  const details = new Map<string, Slot>();
  // Only the latest primary-pointer gesture can reuse its fixed selections.
  let drag: { chartId: string; id: number; run: ReturnType<typeof createPlotDrag> } | undefined;

  // Speculative results never displace a confirmed plot on failure or cancellation.
  const staged = new Map<string, Slot>();

  function link(parent: ChartData, task: LinkRequest) {
    const { width, height, color, chartType } = task;
    if (parent.kind === "line") {
      if (color !== null) return;
      return linkedLineCoordinates(
        coordinateCache,
        parent,
        task,
        scatterGrid(width, height),
        chartType === "line" ? width : undefined
      );
    }
    return linkedScatter(
      parent,
      task.relation,
      task.regions,
      color,
      width,
      height,
      coordinateCache,
      chartType === "line"
    );
  }

  function countRows(data: ChartData, input: LinkInput) {
    if (data.kind !== "line") return linkedRowCount(data, input.relation, input.regions);
    if (input.relation.kind === "clustered") return data.total;
    return coordinateCache.lineSelection(data, input)?.count;
  }

  function chain(id: number, task: ChainRequest) {
    const root = overviews.get(task.parent);
    const results: ChainPlot[] = [];
    if (root?.id !== task.plotId) return results;
    const parents = new Map([[task.parent, { ...root, regions: task.regions }]]);
    for (const step of task.steps) {
      const parent = parents.get(step.parent);
      if (!parent) continue;
      const data = link(parent.data, { ...step, kind: "link", plotId: parent.id, regions: parent.regions });
      // A split bin can be useful for one preview, but never feed it into a chain.
      if (!data || data.approximate) continue;
      const regions = step.regions.map((area) => ({
        ...area,
        ...pointSelectionRegion(
          data,
          area.polygon,
          area.inverted,
          area.holes,
          area.series?.kind === "scatter" && area.series.boxes ? { drawingId: area.drawingId } : undefined
        ),
      }));
      parents.set(step.chartId, { id, data, regions });
      staged.set(step.chartId, { id, data });
      const selected = regions.length
        ? countRows(data, {
            parent: step.chartId,
            plotId: id,
            regions,
            relation: { kind: "selection", name: "" },
          })
        : undefined;
      results.push({ chartId: step.chartId, plot: { ...data, plotId: id }, regions, selected });
    }
    return results;
  }

  async function load(task: PlotRequest, signal: AbortSignal) {
    const { chartId, source, props, options, zoom } = task;
    const full = overviews.get(chartId);
    let viewport = options.viewport;
    if (zoom && viewport && full?.id === zoom.full && full.data.kind === "line") {
      const { width, height } = task.options;
      const line = coordinateCache.resize(full.data, scatterGrid(width, height), width, viewport);
      if (line) return line;
    } else if (zoom && viewport && full?.id === zoom.full && full.data.kind === "scatter") {
      const previous = details.get(chartId);
      const detail = previous && previous.id === zoom.previous ? previous.data : undefined;
      const scatter = scatterZoom(full.data, zoom.view, detail, coordinateCache);
      if (scatter.plot) return scatter.plot;
      viewport = { ...viewport, density: scatter.density };
    }
    return loadChartData((sql) => coordinator.queryPlot(sql, signal), source, props, {
      ...options,
      viewport,
      chartCache,
      coordinateCache,
    });
  }

  return {
    async run(id, task, signal) {
      if (task.kind === "drag") {
        const { chartId, start, move } = task;
        if (typeof start === "number") {
          if (drag?.id !== start || drag.chartId !== chartId) return { drag: undefined };
        } else {
          const full = overviews.get(chartId);
          const detail = start.detail && details.get(chartId);
          if (full?.id !== start.plotId || detail?.id !== start.detail?.plotId) return { drag: undefined };
          drag = { chartId, id, run: createPlotDrag(start, full.data, detail?.data) };
        }
        const current = drag;
        if ("release" in move) drag = undefined;
        return { drag: { id: current.id, value: current.run(move) } };
      }
      if (task.kind === "chain") return { chain: chain(id, task) };
      if (task.kind === "linkCount") {
        const parent = overviews.get(task.parent);
        if (parent?.id !== task.plotId) return { count: undefined };
        const { data } = parent;
        const count = countRows(data, task);
        if (count !== undefined && task.attachedTable) {
          // Mosaic caches the catalog check across selections in this session.
          const axes = { x: parent.data.x.field, y: parent.data.y.field };
          const table = await readOnlyTable((sql) => coordinator.queryPlot(sql, signal), task.attachedTable, axes);
          if (!table || overviews.get(task.parent) !== parent) return { count: undefined };
        }
        return { count };
      }
      if (task.kind === "row") {
        const table = task.live
          ? await coordinator.query(task.sql, { cache: false, priority: Priority.High, signal })
          : await coordinator.queryPlot(task.sql, signal);
        const row: Record<string, number> = {};
        for (const field of table.schema.fields) row[field.name] = Number(table.getChild(field.name).get(0));
        return { row };
      }
      let data: ChartData | undefined;
      // Prefer this chart's own rows on resize, including for linked plots.
      const current = overviews.get(task.chartId);
      if (current && current.id === task.resize) {
        const { width, height } = task.kind === "link" ? task : task.options;
        data = coordinateCache.resize(current.data, scatterGrid(width, height), width);
      }
      if (!data && task.kind === "link") {
        const parent = overviews.get(task.parent);
        if (parent?.id === task.plotId) {
          data = link(parent.data, task);
        }
      } else if (!data && task.kind === "plot") {
        data = await load(task, signal);
      }
      signal.throwIfAborted();
      if (!data) return { plot: undefined };
      const detail = task.kind === "plot" && task.options.viewport;
      const slots = detail ? details : overviews;
      if (!data.approximate && (slots.get(task.chartId)?.id ?? 0) < id) {
        if (!detail) details.delete(task.chartId);
        if (drag?.chartId === task.chartId) drag = undefined;
        slots.set(task.chartId, { id, data });
      }
      return { plot: { ...data, plotId: id } };
    },
    settle(chartId, plotId, accepted) {
      const slot = staged.get(chartId);
      if (slot?.id !== plotId) return;
      staged.delete(chartId);
      if (!accepted || (overviews.get(chartId)?.id ?? 0) >= plotId) return;
      details.delete(chartId);
      if (drag?.chartId === chartId) drag = undefined;
      overviews.set(chartId, slot);
    },
    release(chartId) {
      if (drag?.chartId === chartId) drag = undefined;
      staged.delete(chartId);
      overviews.delete(chartId);
      details.delete(chartId);
    },
    dispose() {
      drag = undefined;
      staged.clear();
      overviews.clear();
      details.clear();
      session.dispose();
    },
  };
}
