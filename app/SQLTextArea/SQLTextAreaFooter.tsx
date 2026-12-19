import type { CSSProperties, ReactNode } from "react";
import { ElapsedTime, useDelayedRunning } from "../util/ElapsedTime";
import { ErrorPanel } from "../util/ErrorPanel";
import type { ComputeShape } from "../Python/types";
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

export function SQLTextAreaFooter({ shape, estimate }: { shape: ComputeShape; estimate?: ReactNode }) {
  const started = shape.props.isRunning ? shape.props.queryStartTime : null;
  const showProgress = useDelayedRunning(shape.meta.selectedAreaChartId ? started : null);
  const running = started !== null && (!shape.meta.selectedAreaChartId || showProgress);
  const stats = shape.props.lastRunStats;
  const errorContent = shape.props.error && !running && (
    <ErrorPanel
      label={shape.type === "python-text-area" ? "Python error" : "Query error"}
      maxRows={shape.type === "python-text-area" ? 5 : undefined}
      errorMessage={shape.type === "python-text-area" ? shape.props.error : getErrorMessage(shape.props.error)}
    />
  );

  if (!running && !errorContent && !stats && !estimate) return null;

  return (
    <div style={footerStyle}>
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
                  {shape.type === "python-text-area" && shape.props.runnerName === "Preparing Python"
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
