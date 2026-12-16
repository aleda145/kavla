import type { DragCommit, DragFrame, DragRequest } from "./viz-drag.ts";
import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import type { ChartData, loadChartData } from "./chart-data.ts";
import type { ChartZoom } from "./chart-zoom.ts";
import type { ChartSelection } from "./selection.ts";

// Plot IDs identify a request within the session. A batch shares its ID across charts. They let the worker find
// the exact snapshot the user saw, even when a chart is being refreshed.
export type VizPlot = ChartData & { plotId: number };
export type ChainPreview = { plot: VizPlot; current: () => boolean };
export type PlotSnapshot = {
  data: VizPlot;
  revision: string;
  color: string | null;
  width: number;
  height: number;
  preview: (value: ChainPreview | null) => void;
};
type Load = Parameters<typeof loadChartData>;
export type PlotRequest = {
  kind: "plot";
  chartId: string;
  source: Load[1];
  props: Load[2];
  options: Omit<Load[3], "coordinateCache" | "chartCache">;
  resize?: number;
  zoom?: { full: number; view: ChartZoom; previous?: number };
};
export type LinkInput = {
  parent: string;
  plotId: number;
  relation: ChartRowsRelation;
  regions: ChartSelection[];
};
type LinkCountInput = LinkInput & { attachedTable?: string };
export type LinkRequest = LinkInput & {
  kind: "link";
  chartType: "line" | "scatter";
  chartId: string;
  resize?: number;
  color: string | null;
  width: number;
  height: number;
};
// Parent-before-child order. Each step carries its own drawings, which
// must be rebound to the new plot before its children can use them.
export type ChainStep = Omit<LinkRequest, "kind" | "resize" | "plotId">;
export type ChainRequest = Pick<LinkInput, "parent" | "plotId" | "regions"> & {
  kind: "chain";
  steps: ChainStep[];
};
export type ChainPlot = {
  chartId: string;
  plot: VizPlot;
  regions: ChartSelection[];
  selected?: number;
  values?: Float64Array;
};
export type VizTask =
  | DragRequest
  | ChainRequest
  | PlotRequest
  | LinkRequest
  | (LinkCountInput & { kind: "linkCount" })
  | { kind: "row"; sql: string; live: boolean };
export type VizResult =
  | { drag: { id: number; value: DragFrame | DragCommit } | undefined }
  | { chain: ChainPlot[] }
  | { plot: VizPlot | undefined }
  | { row: Record<string, number> }
  | { count: number | undefined };
export type VizBackend = { url: string; documentId: string | null; token: string | null };
export type VizMessage =
  | { kind: "open"; backend: VizBackend }
  | { kind: "run"; id: number; task: VizTask }
  | { kind: "cancel"; id: number }
  | { kind: "settle"; chartId: string; plotId: number; accepted: boolean }
  | { kind: "release"; chartId: string };
export type VizReply =
  | { id: number; result: VizResult; values?: Float64Array }
  | { id: number; error: string; repeated?: boolean; canClearColor?: boolean };

export interface VizTransport {
  run(id: number, task: VizTask, signal: AbortSignal): Promise<VizResult>;
  settle(chartId: string, plotId: number, accepted: boolean): void;
  release(chartId: string): void;
  dispose(): void;
}

// Source revisions change as the CLI registers each view. Compare the
// actual membership inputs and the parent plot ID across that boundary.
function linkKey(input: LinkInput) {
  return JSON.stringify([
    input.parent,
    input.plotId,
    input.relation,
    input.regions.map((r) => [r.drawingId, r.groupName, r.x, r.y, r.polygon, r.holes, r.inverted, r.series]),
  ]);
}

type Prepared = {
  step: ChainStep;
  input: string;
  plot: VizPlot;
  current: () => boolean;
  preview: PlotSnapshot["preview"];
};

export class VizSession {
  readonly snapshots = new Map<string, PlotSnapshot>();
  private next = 0;
  private preparing = new Map<string, { parent: string; ready: Promise<void> }>();
  private prepared = new Map<string, Prepared>();
  readonly rebound = new WeakMap<VizPlot, { before: ChartSelection[]; after: ChartSelection[]; selected?: number }>();
  constructor(private transport: VizTransport) {}

  private async request(task: VizTask, signal: AbortSignal) {
    // Let synchronous cleanup withdraw a StrictMode mount before starting work.
    await Promise.resolve();
    signal.throwIfAborted();
    const result = await this.transport.run(++this.next, task, signal);
    signal.throwIfAborted();
    return result;
  }

  // Compute a whole branch ahead of the normal SQL lifecycle. Only the
  // regular verified link path can adopt a result and publish its snapshot.
  prepareChain(task: ChainRequest, current: Map<string, () => boolean>, signal: AbortSignal) {
    const targets = new Map(task.steps.map((s) => [s.chartId, this.snapshots.get(s.chartId)]));
    const ready = this.request(task, signal)
      .then((result) => {
        if (!("chain" in result)) throw new Error("Missing chart chain.");
        const rootCurrent = this.snapshots.get(task.parent)?.data.plotId === task.plotId;
        const parents = new Map([[task.parent, { plotId: task.plotId, regions: task.regions }]]);
        const plots = new Map(result.chain.map((item) => [item.chartId, item]));
        for (const step of task.steps) {
          const { chartId } = step;
          const target = targets.get(chartId);
          const parent = parents.get(step.parent);
          const item = plots.get(chartId);
          const valid = current.get(chartId);
          if (!item) continue;
          if (!rootCurrent || !parent || !target || this.preparing.get(chartId)?.ready !== ready || !valid?.()) {
            this.transport.settle(chartId, item.plot.plotId, false);
            continue;
          }
          const { plot, regions } = item;
          const input = linkKey({ ...step, ...parent });
          parents.set(chartId, { plotId: plot.plotId, regions });
          this.rebound.set(plot, { before: step.regions, after: regions, selected: item.selected });
          this.prepared.set(chartId, { step, input, plot, current: valid, preview: target.preview });
          target.preview({ plot, current: valid });
        }
      })
      .catch((error) => {
        if (!signal.aborted) console.warn("Chart chain preview failed. Retrying individual plots.", error);
      })
      .finally(() => {
        for (const { chartId } of task.steps) {
          if (this.preparing.get(chartId)?.ready === ready) this.preparing.delete(chartId);
        }
      });
    for (const { chartId, parent } of task.steps) {
      this.clearPreview(chartId);
      this.preparing.set(chartId, { parent, ready });
    }
  }

  hasPreview(chartId: string) {
    return this.preparing.has(chartId) || this.prepared.get(chartId)?.current();
  }

  discardPreview(chartId: string, plot: VizPlot) {
    if (this.prepared.get(chartId)?.plot === plot) this.clearPreview(chartId);
  }

  clearPreview(chartId: string, accepted?: VizPlot) {
    this.preparing.delete(chartId);
    const item = this.prepared.get(chartId);
    if (!item) return;
    this.transport.settle(chartId, item.plot.plotId, item.plot === accepted);
    this.prepared.delete(chartId);
    item.preview(null);
    if (item.plot !== accepted) {
      // A fallback or edit on one branch invalidates only its descendants.
      for (const [child, next] of this.prepared) {
        if (next.step.parent === chartId && next.plot.plotId === item.plot.plotId) this.clearPreview(child);
      }
    }
  }

  async drag(task: DragRequest, signal: AbortSignal) {
    const result = await this.request(task, signal);
    if (!("drag" in result)) throw new Error("Missing chart drag result.");
    return result.drag;
  }

  async load(task: PlotRequest, signal: AbortSignal) {
    const result = await this.request(task, signal);
    if (!("plot" in result) || !result.plot) throw new Error("Missing chart result.");
    return result.plot;
  }

  async link(task: LinkRequest, signal: AbortSignal) {
    const pending = this.preparing.get(task.chartId);
    if (pending) await pending.ready;
    signal.throwIfAborted();
    const item = this.prepared.get(task.chartId);
    if (item) {
      const { step } = item;
      if (
        item.current() &&
        step.width === task.width &&
        step.height === task.height &&
        step.chartType === task.chartType &&
        step.color === task.color &&
        item.input === linkKey(task)
      )
        return item.plot;
      this.clearPreview(task.chartId);
    }
    const result = await this.request(task, signal);
    if (!("plot" in result)) throw new Error("Missing linked chart result.");
    return result.plot;
  }

  async linkCount(input: LinkCountInput, signal: AbortSignal) {
    signal.throwIfAborted();
    // The first SQL registration normally asks while the batch is in flight.
    // Reuse the exact result instead of queueing a second classification.
    if (!input.attachedTable) {
      for (const pending of this.preparing.values()) {
        if (pending.parent !== input.parent) continue;
        await pending.ready;
        signal.throwIfAborted();
        break;
      }
    }
    // Attachments still require the worker's catalog check.
    if (!input.attachedTable && this.snapshots.get(input.parent)?.data.plotId === input.plotId) {
      for (const item of this.prepared.values()) {
        if (item.step.parent === input.parent && item.current() && item.input === linkKey(input))
          return item.plot.total;
      }
    }
    const result = await this.request({ kind: "linkCount", ...input }, signal);
    if (!("count" in result)) throw new Error("Missing linked chart count.");
    if (this.snapshots.get(input.parent)?.data.plotId === input.plotId) return result.count;
  }

  async row(sql: string, signal: AbortSignal, live = false) {
    const result = await this.request({ kind: "row", sql, live }, signal);
    if (!("row" in result)) throw new Error("Missing chart statistics.");
    return result.row;
  }

  release(chartId: string) {
    this.clearPreview(chartId);
    this.transport.release(chartId);
  }

  dispose() {
    this.preparing.clear();
    this.prepared.clear();
    this.snapshots.clear();
    this.transport.dispose();
  }
}
