import { isPythonShape, type QueryNodeShape } from "./types";
import { BarChart3, Eye, EyeOff, Play, Plus, Square } from "lucide-react";
import {
  TldrawUiDropdownMenuRoot,
  TldrawUiDropdownMenuTrigger,
  TldrawUiDropdownMenuContent,
  TldrawUiDropdownMenuItem,
  useEditor,
} from "tldraw";
import { createLinkedQuery } from "./createLinkedQuery";
import { quoteIdentifier } from "../src/duckdb/sql";
import { createLinkedPython } from "../Python/createLinkedPython";
import { pythonExports, pythonWithoutTable } from "../Python/types";
import { PythonIcon } from "../Python/PythonIcon";
import { useDelayedRunning } from "../util/ElapsedTime";

const buttonBaseClass =
  "h-9 px-3 border-2 border-black text-black font-bold text-xs flex items-center justify-center gap-2 rounded cursor-pointer transition-all active:translate-y-[1px]";

const buttonShadowClass = "shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)] hover:shadow-[3px_3px_0px_0px_rgba(0,0,0,1)]";

export const queryActionButtonClass = `${buttonBaseClass} ${buttonShadowClass} bg-[#fef9c3]`;

const buttonPressedClass = "shadow-[inset_2px_2px_0px_0px_rgba(0,0,0,0.1)] translate-y-[1px]";

const ctaButtonClass =
  "h-9 px-4 text-xs font-black bg-orange-100 text-black border-2 border-black hover:bg-orange-200 shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)] hover:shadow-[3px_3px_0px_0px_rgba(0,0,0,1)] transition-all tracking-tight flex items-center gap-2 justify-center rounded cursor-pointer";

interface QueryActionBarProps {
  hasFooter: boolean;
  isRemoteRunning: boolean;
  shape: QueryNodeShape;
  onCancel: () => void;
  onCreateChart: () => void;
  onRun: () => void;
  onToggleTable: () => void;
}

export function QueryActionBar({
  hasFooter,
  isRemoteRunning,
  shape,
  onCancel,
  onCreateChart,
  onRun,
  onToggleTable,
}: QueryActionBarProps) {
  const editor = useEditor();
  const python = isPythonShape(shape);
  const noTable = pythonWithoutTable(shape);
  const values = pythonExports(shape) ?? [];
  const chainSQL = () =>
    createLinkedQuery(editor, shape.id, {
      text: "SELECT * FROM " + quoteIdentifier(shape.props.name),
      isDirty: true,
    });
  const chainPython = () => {
    if (!noTable) return createLinkedPython(editor, shape.id, shape.props.name);
    return createLinkedQuery(editor, shape.id, {
      language: "python",
      text: "print(" + values.map((value) => value.name).join(", ") + ")",
    });
  };
  const started =
    !python && shape.meta.selectedAreaChartId && shape.props.isRunning ? shape.props.queryStartTime : null;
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
          display: noTable ? "none" : "flex",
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
          display: noTable && !shape.props.linkedTableId ? "none" : "flex",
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

      <div hidden={noTable && !values.length} className="w-full" onPointerDown={(event) => event.stopPropagation()}>
        <TldrawUiDropdownMenuRoot id={"chain-" + shape.id}>
          <TldrawUiDropdownMenuTrigger>
            <button
              type="button"
              className={queryActionButtonClass + " w-full"}
              aria-label="Chain query"
              title="Use this result in a new query"
            >
              <Plus size={16} /> <span className="kavla-control-label">Chain</span>
            </button>
          </TldrawUiDropdownMenuTrigger>
          <TldrawUiDropdownMenuContent alignOffset={0} sideOffset={4}>
            {!noTable && (
              <TldrawUiDropdownMenuItem>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-sm font-bold hover:bg-yellow-100"
                  onClick={chainSQL}
                >
                  SQL query
                </button>
              </TldrawUiDropdownMenuItem>
            )}
            <TldrawUiDropdownMenuItem>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-sm font-bold hover:bg-green-100"
                onClick={chainPython}
              >
                <PythonIcon /> Python transformation
              </button>
            </TldrawUiDropdownMenuItem>
          </TldrawUiDropdownMenuContent>
        </TldrawUiDropdownMenuRoot>
      </div>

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
