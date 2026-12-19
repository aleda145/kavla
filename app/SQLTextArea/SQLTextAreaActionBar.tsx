import { BarChart3, Eye, EyeOff, Play, Search, Square } from "lucide-react";
import { useEditor } from "tldraw";
import { createLinkedPython } from "../Python/createLinkedPython";
import { PythonIcon } from "../Python/PythonIcon";
import type { ComputeShape } from "../Python/types";
import { useDelayedRunning } from "../util/ElapsedTime";

const buttonBaseClass =
  "h-9 px-3 border-2 border-black text-black font-bold text-xs flex items-center justify-center gap-2 rounded cursor-pointer transition-all active:translate-y-[1px]";

const buttonShadowClass = "shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)] hover:shadow-[3px_3px_0px_0px_rgba(0,0,0,1)]";

export const queryActionButtonClass = `${buttonBaseClass} ${buttonShadowClass} bg-[#fef9c3]`;

const buttonPressedClass = "shadow-[inset_2px_2px_0px_0px_rgba(0,0,0,0.1)] translate-y-[1px]";

const ctaButtonClass =
  "h-9 px-4 text-xs font-black bg-orange-100 text-black border-2 border-black hover:bg-orange-200 shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)] hover:shadow-[3px_3px_0px_0px_rgba(0,0,0,1)] transition-all tracking-tight flex items-center gap-2 justify-center rounded cursor-pointer";

interface SQLTextAreaActionBarProps {
  hasFooter: boolean;
  isRemoteRunning: boolean;
  shape: ComputeShape;
  onCancel: () => void;
  onChainQuery: () => void;
  onCreateChart: () => void;
  onRun: () => void;
  onToggleTable: () => void;
}

export function SQLTextAreaActionBar({
  hasFooter,
  isRemoteRunning,
  shape,
  onCancel,
  onChainQuery,
  onCreateChart,
  onRun,
  onToggleTable,
}: SQLTextAreaActionBarProps) {
  const editor = useEditor();
  const python = shape.type === "python-text-area";
  const chainPython = () => createLinkedPython(editor, shape.id, shape.props.name);
  const started = shape.meta.selectedAreaChartId && shape.props.isRunning ? shape.props.queryStartTime : null;
  const showProgress = useDelayedRunning(started);
  const running = shape.props.isRunning && (started === null || showProgress);
  const runOrCancel = () => {
    if (shape.props.isRunning) {
      onCancel();
    } else {
      onRun();
    }
  };

  return (
    <div
      className="kavla-shape-actions"
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        alignItems: "center",
        padding: 8,
        flexShrink: 0,
        boxSizing: "border-box",
        backgroundColor: "#f3f4f6",
        borderLeft: "4px solid #000",
        gap: 6,
        borderBottomRightRadius: hasFooter ? 0 : 8,
      }}
    >
      <button
        onClick={onCreateChart}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.pointerType === "touch") onCreateChart();
        }}
        className={`${buttonBaseClass} ${buttonShadowClass}`}
        style={{
          width: "100%",
          justifyContent: "center",
          touchAction: "none",
          backgroundColor: "#fce7f3", // Pink match (ChartUtil)
        }}
        aria-label="Create Chart"
        title="Create Chart"
      >
        <BarChart3 size={16} /> <span className="kavla-control-label">Chart</span>
      </button>

      <button
        onClick={onToggleTable}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.pointerType === "touch") onToggleTable();
        }}
        className={`${buttonBaseClass} ${shape.props.showTable ? buttonPressedClass : buttonShadowClass}`}
        style={{
          width: "100%",
          justifyContent: "center",
          touchAction: "none",
          backgroundColor: shape.props.showTable ? "#dcfce7" : "#fff",
        }}
        aria-label={shape.props.showTable ? "Hide Table" : "Show Table"}
        title={shape.props.showTable ? "Hide Table" : "Show Table"}
      >
        {shape.props.showTable ? (
          <>
            <Eye size={16} /> <span className="kavla-control-label">Table</span>
          </>
        ) : (
          <>
            <EyeOff size={16} /> <span className="kavla-control-label">Table</span>
          </>
        )}
      </button>

      <button
        onClick={onChainQuery}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.pointerType === "touch") onChainQuery();
        }}
        className={queryActionButtonClass}
        style={{
          width: "100%",
          justifyContent: "center",
          touchAction: "none",
        }}
        aria-label="Chain Query"
        title="Chain Query"
      >
        <Search size={16} /> <span className="kavla-control-label">Query</span>
      </button>

      <button
        onClick={chainPython}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.pointerType === "touch") chainPython();
        }}
        className={`${buttonBaseClass} ${buttonShadowClass}`}
        style={{ width: "100%", touchAction: "none", backgroundColor: "#dcfce7" }}
        aria-label="Chain Python"
        title="Use this result in a new Python node"
      >
        <PythonIcon /> <span className="kavla-control-label">Python</span>
      </button>

      <button
        onClick={runOrCancel}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.pointerType === "touch") runOrCancel();
        }}
        className={ctaButtonClass}
        style={{
          width: "100%",
          touchAction: "none",
          opacity: running && !isRemoteRunning ? 0.5 : 1,
          cursor: running && !isRemoteRunning ? "not-allowed" : "pointer",
        }}
        disabled={shape.props.isRunning && (!running || !isRemoteRunning)}
        aria-label={python ? (running ? "Stop Python" : "Run Python") : running ? "Cancel Query" : "Run Query"}
        title={
          python
            ? running
              ? "Stop Python"
              : "Run Python locally (Ctrl/⌘ + Enter). Only run code and packages you trust."
            : running
              ? isRemoteRunning
                ? "Cancel Query"
                : "Query is running locally"
              : "Run Query"
        }
      >
        {running ? (
          isRemoteRunning ? (
            <>
              <Square size={16} /> <span className="kavla-control-label">Stop</span>
            </>
          ) : (
            <>
              <span className="animate-spin">⏳</span> <span className="kavla-control-label">Running</span>
            </>
          )
        ) : (
          <>
            <Play size={16} /> <span className="kavla-control-label">Run</span>
          </>
        )}
      </button>
    </div>
  );
}
