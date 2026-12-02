import { type RecordProps, T } from "tldraw";
import { barAggregations, type ChartShape } from "./chart-shape-types.ts";

export const ChartShapeProps: RecordProps<ChartShape> = {
  sourceShapeId: T.string.nullable(),
  chartType: T.string.nullable(),
  mapLayer: T.literalEnum("points", "hexagons"),
  x: T.string.nullable(),
  y: T.string.nullable(),
  color: T.string.nullable(),
  yAxisScale: T.string,
  isStacked: T.boolean,
  barAggregation: T.literalEnum(...barAggregations),
  limit: T.number.nullable(),
  w: T.number,
  h: T.number,
  name: T.string,
};
