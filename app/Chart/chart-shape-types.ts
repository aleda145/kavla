import type { TLBaseShape } from "tldraw";

export const barAggregations = ["none", "sum", "average", "count", "first"] as const;
export type BarAggregation = (typeof barAggregations)[number];
export const barAggregationLabels: Record<BarAggregation, string> = {
  none: "Query values",
  sum: "Sum",
  average: "Average",
  count: "Count rows",
  first: "First value",
};

export type ChartShape = TLBaseShape<
  "chart-shape",
  {
    sourceShapeId: string | null;
    chartType: string | null;
    mapLayer: "points" | "hexagons";
    x: string | null;
    y: string | null;
    color: string | null;
    yAxisScale: string;
    isStacked: boolean;
    barAggregation: BarAggregation;
    limit: number | null;
    w: number;
    h: number;
    name: string;
  }
>;
