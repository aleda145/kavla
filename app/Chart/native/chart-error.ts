import type { TLShapeId } from "tldraw";

export class UpstreamChartError extends Error {
  constructor(
    message: string,
    readonly queryId?: TLShapeId
  ) {
    super(message);
  }
}

export type ChartFailure =
  { origin: "chart"; message: string } | { origin: "upstream"; message: string; queryId?: TLShapeId };

export function chartFailure(error: unknown): ChartFailure {
  if (error instanceof UpstreamChartError)
    return { origin: "upstream", message: error.message, queryId: error.queryId };
  return { origin: "chart", message: error instanceof Error ? error.message : String(error) };
}
