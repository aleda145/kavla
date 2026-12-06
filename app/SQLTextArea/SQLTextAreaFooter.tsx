import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { ErrorPanel } from "../util/ErrorPanel";
import type { SQLTextAreaShape } from "./sql-text-area-types";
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

function Timer({ startTime }: { startTime: number }) {
  const [time, setTime] = useState(Date.now());

  useEffect(() => {
    const interval = setInterval(() => setTime(Date.now()), 100);
    return () => {
      clearInterval(interval);
    };
  }, []);

  const elapsed = (time - startTime) / 1000;
  return <span>{elapsed.toFixed(1)}s</span>;
}

export function SQLTextAreaFooter({ shape, estimate }: { shape: SQLTextAreaShape; estimate?: ReactNode }) {
  const running = shape.props.isRunning && shape.props.queryStartTime !== null;
  const stats = shape.props.lastRunStats;
  const errorContent = shape.props.error && !running && (
    <ErrorPanel label="Query error" errorMessage={getErrorMessage(shape.props.error)} />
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
                  Running · <Timer startTime={shape.props.queryStartTime!} />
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
