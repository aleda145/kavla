import { Priority } from "@uwdata/mosaic-core";
import { loadChartData, scatterGrid, type ChartData } from "./chart-data.ts";
import { scatterZoom } from "./chart-zoom.ts";
import type { createVisualizationSession } from "./coordinator.ts";
import { linkedRowCount, linkedScatter } from "./linked-scatter.ts";
import { linkedLineCoordinates } from "./scatter-coordinates.ts";
import { readOnlyTable } from "./scatter-plot.ts";
import type { PlotRequest, VizTransport } from "./viz-session.ts";

// Keep at most the last overview and zoom detail per mounted chart. The
// coordinate LRU owns the rows separately, so a displayed plot can't pin them.
type Slot = { id: number; data: ChartData };
export function createVizRuntime(session: ReturnType<typeof createVisualizationSession>): VizTransport {
  const { coordinator, chartCache, coordinateCache } = session;
  const overviews = new Map<string, Slot>();
  const details = new Map<string, Slot>();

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
      if (task.kind === "linkCount") {
        const parent = overviews.get(task.parent);
        if (parent?.id !== task.plotId) return { count: undefined };
        const { data } = parent;
        const count =
          data.kind === "line"
            ? task.relation.kind === "clustered"
              ? data.total
              : coordinateCache.lineSelection(data, task)?.count
            : linkedRowCount(data, task.relation, task.regions);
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
          const { width, height, color, chartType } = task;
          if (parent.data.kind === "line") {
            if (color === null)
              data = linkedLineCoordinates(
                coordinateCache,
                parent.data,
                task,
                scatterGrid(width, height),
                chartType === "line" ? width : undefined
              );
          } else {
            data = linkedScatter(
              parent.data,
              task.relation,
              task.regions,
              color,
              width,
              height,
              coordinateCache,
              chartType === "line"
            );
          }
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
        if (data.kind === "scatter" || data.kind === "line") slots.set(task.chartId, { id, data });
        else slots.delete(task.chartId);
      }
      return { plot: { ...data, plotId: id } };
    },
    release(chartId) {
      overviews.delete(chartId);
      details.delete(chartId);
    },
    dispose() {
      overviews.clear();
      details.clear();
      session.dispose();
    },
  };
}
