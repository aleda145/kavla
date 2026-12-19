import { isPythonShape, resultLanguage, type QueryNodeShape } from "./types";
import type { CSSProperties, ReactNode } from "react";
import { ElapsedTime, useDelayedRunning } from "../util/ElapsedTime";
import { ErrorPanel } from "../util/ErrorPanel";
import { getErrorMessage } from "../util/error-message";
import { formatEstimatedQueryCost, formatProcessedBytes } from "../client/queryEstimate";

const footerStyle: CSSProperties = {
  padding: 0,
  flexShrink: 0,
  fontSize: 11,
  color: "#666",
  fontWeight: "bold",
  textAlign: "left",
  borderTop: "4px solid #000",
  background: "#f3f4f6",
  borderBottomLeftRadius: 8,
  borderBottomRightRadius: 8,
};

export function QueryFooter({ shape, estimate }: { shape: QueryNodeShape; estimate?: ReactNode }) {
  const started = shape.props.isRunning ? shape.props.queryStartTime : null;
  const showProgress = useDelayedRunning(!isPythonShape(shape) && shape.meta.selectedAreaChartId ? started : null);
  const running = started !== null && (isPythonShape(shape) || !shape.meta.selectedAreaChartId || showProgress);
  const published = resultLanguage(shape);
  const stats = shape.props.lastRunStats;
  const errorContent = shape.props.error && !running && (
    <ErrorPanel
      label={isPythonShape(shape) ? "Python error" : "Query error"}
      maxRows={isPythonShape(shape) ? 5 : undefined}
      errorMessage={isPythonShape(shape) ? shape.props.error : getErrorMessage(shape.props.error)}
    />
  );

  if (!running && !errorContent && !stats && !estimate) return null;

  return (
    <div style={footerStyle}>
      {!running && published && published !== shape.props.language && (
        <div className="bg-amber-100 px-2 py-1 text-amber-900">
          Previous {published === "python" ? "Python" : "SQL"} result · Run to replace
        </div>
      )}
      {errorContent}
      {!errorContent && (running || stats || estimate) && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 12,
            padding: "6px 8px",
          }}
        >
          <span className="flex flex-wrap items-center gap-2">
            <span title={stats?.runnerName}>
              {running ? (
                <>
                  {isPythonShape(shape) && shape.props.runnerName === "Preparing Python"
                    ? "Preparing Python"
                    : "Running"}
                  {" · "}
                  <ElapsedTime startTime={shape.props.queryStartTime!} />
                </>
              ) : stats ? (
                <>
                  {stats.rowCount.toLocaleString()} rows <span aria-hidden>|</span>{" "}
                  {(stats.executionTime / 1000).toFixed(2)} s
                </>
              ) : (
                "Not run"
              )}
            </span>
            {estimate && (
              <>
                <span aria-hidden>|</span>
                <span
                  title={
                    stats?.scan?.bytesProcessed !== undefined
                      ? formatEstimatedQueryCost(stats.scan.bytesProcessed)
                      : undefined
                  }
                >
                  Scanned:{" "}
                  {stats?.scan?.bytesProcessed !== undefined ? formatProcessedBytes(stats.scan.bytesProcessed) : "—"}
                </span>
              </>
            )}
          </span>
          {estimate && <span className="ml-auto min-w-0 whitespace-nowrap">{estimate}</span>}
        </div>
      )}
    </div>
  );
}
