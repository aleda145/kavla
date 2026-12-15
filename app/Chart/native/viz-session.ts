import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import type { ChartData, loadChartData } from "./chart-data.ts";
import type { ChartZoom } from "./chart-zoom.ts";
import type { ChartSelection } from "./selection.ts";

// Plot IDs are unique within one document session. They let the worker find
// the exact snapshot the user saw, even when a chart is being refreshed.
export type VizPlot = ChartData & { plotId: number };
export type ScatterSnapshot = { data: VizPlot; revision: string; color: string | null };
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
export type LinkRequest = {
  kind: "link";
  chartId: string;
  parent: string;
  plotId: number;
  resize?: number;
  relation: ChartRowsRelation;
  regions: ChartSelection[];
  color: string | null;
  width: number;
  height: number;
};
export type VizTask = PlotRequest | LinkRequest | { kind: "row"; sql: string; live: boolean };
export type VizResult = { plot: VizPlot | undefined } | { row: Record<string, number> };
export type VizBackend = { url: string; documentId: string | null; token: string | null };
export type VizMessage =
  | { kind: "open"; backend: VizBackend }
  | { kind: "run"; id: number; task: VizTask }
  | { kind: "cancel"; id: number }
  | { kind: "release"; chartId: string };
export type VizReply =
  | { id: number; result: VizResult; values?: Float64Array }
  | { id: number; error: string; repeated?: boolean; canClearColor?: boolean };

export interface VizTransport {
  run(id: number, task: VizTask, signal: AbortSignal): Promise<VizResult>;
  release(chartId: string): void;
  dispose(): void;
}

export class VizSession {
  readonly snapshots = new Map<string, ScatterSnapshot>();
  private next = 0;
  constructor(private transport: VizTransport) {}

  private async request(task: VizTask, signal: AbortSignal) {
    // Let synchronous cleanup withdraw a StrictMode mount before starting work.
    await Promise.resolve();
    signal.throwIfAborted();
    const result = await this.transport.run(++this.next, task, signal);
    signal.throwIfAborted();
    return result;
  }

  async load(task: PlotRequest, signal: AbortSignal) {
    const result = await this.request(task, signal);
    if (!("plot" in result) || !result.plot) throw new Error("Missing chart result.");
    return result.plot;
  }

  async link(task: LinkRequest, signal: AbortSignal) {
    const result = await this.request(task, signal);
    if (!("plot" in result)) throw new Error("Missing linked chart result.");
    return result.plot;
  }

  async row(sql: string, signal: AbortSignal, live = false) {
    const result = await this.request({ kind: "row", sql, live }, signal);
    if (!("row" in result)) throw new Error("Missing chart statistics.");
    return result.row;
  }

  release(chartId: string) {
    this.transport.release(chartId);
  }

  dispose() {
    this.snapshots.clear();
    this.transport.dispose();
  }
}
