import { RecordProps, T } from "tldraw";
import type { QueryNodeShape } from "./types";

export const queryNodeProps: RecordProps<QueryNodeShape> = {
  language: T.literalEnum("sql", "python"),
  inactiveText: T.string.optional(),
  inactiveUpstreamShapeIds: T.arrayOf(T.string).optional(),
  output: T.string.optional(),
  errorLine: T.number.nullable().optional(),
  w: T.number,
  h: T.number,
  text: T.string,
  linkedTableId: T.string.nullable(),
  error: T.string.nullable(),
  isRunning: T.boolean,
  query: T.string.nullable(),
  name: T.string,
  downstreamShapeIds: T.arrayOf(T.string).nullable(),
  upstreamShapeIds: T.arrayOf(T.string).nullable(),
  stale: T.boolean,
  isDirty: T.boolean,
  queryStartTime: T.number.nullable(),
  showTable: T.boolean,
  runnerName: T.string.nullable(),
  lastRunStats: T.object({
    scan: T.object({
      bytesProcessed: T.string.optional(),
      error: T.string.optional(),
    }).optional(),
    executionTime: T.number,
    rowCount: T.number,
    runnerName: T.string,
  }).nullable(),
  outputSchema: T.arrayOf(
    T.object({
      name: T.string,
      type: T.string,
    })
  ).nullable(),
  columnStats: (T.any as T.Validator<Record<string, any> | null>).nullable().optional(),
  isManuallyResized: T.boolean.optional(),
};
