import type { TLBaseShape, TLShape } from "tldraw";
import type { ColumnStats } from "../src/duckdb/column-stats-types";
import type { QueryScan } from "../client/localServer/types";

export type QueryLanguage = "sql" | "python";

type QueryNode<L extends QueryLanguage> = TLBaseShape<
  "query-node",
  {
    w: number;
    h: number;
    language: L;
    // Keep active text in one place for editors, agents, knobs and SQL extraction.
    text: string;
    inactiveText?: string;
    inactiveUpstreamShapeIds?: string[];
    // Older Python canvases stored these in the shape. New runs keep console output in memory.
    output?: string;
    errorLine?: number | null;
    linkedTableId: string | null;
    error: string | null;
    isRunning: boolean;
    query: string | null;
    name: string;
    downstreamShapeIds: string[] | null;
    upstreamShapeIds: string[] | null;
    stale: boolean;
    isDirty: boolean;
    queryStartTime: number | null;
    showTable: boolean;
    runnerName: string | null;
    lastRunStats: {
      scan?: QueryScan;
      executionTime: number;
      rowCount: number;
      runnerName: string;
    } | null;
    outputSchema: { name: string; type: string }[] | null;
    columnStats?: Record<string, ColumnStats> | null;
    isManuallyResized?: boolean;
  }
>;

export type SQLTextAreaShape = QueryNode<"sql">;
export type PythonShape = QueryNode<"python">;
export type QueryNodeShape = SQLTextAreaShape | PythonShape;

export function isQueryNode(shape: TLShape | undefined | null): shape is QueryNodeShape {
  return shape?.type === "query-node";
}

export function isSQLShape(shape: TLShape | undefined | null): shape is SQLTextAreaShape {
  return isQueryNode(shape) && shape.props.language === "sql";
}

export function isPythonShape(shape: TLShape | undefined | null): shape is PythonShape {
  return isQueryNode(shape) && shape.props.language === "python";
}

export function resultLanguage(shape: QueryNodeShape): QueryLanguage | null {
  const stats = shape.props.lastRunStats;
  return stats ? (stats.runnerName === "Python" ? "python" : "sql") : null;
}
