import { useCallback, useState } from "react";
import { Asterisk, Package } from "lucide-react";
import {
  BaseBoxShapeTool,
  HTMLContainer,
  Rectangle2d,
  ShapeUtil,
  T,
  createShapePropsMigrationSequence,
  resizeBox,
  useValue,
  type RecordProps,
  type TLResizeInfo,
  type TLShapeId,
} from "tldraw";
import { TldrawScrollAreaIndicator } from "../DataSource/TldrawScrollAreaIndicator";
import { useTldrawScrollArea } from "../DataSource/useTldrawScrollArea";
import { LazySQLEditor } from "../SQLTextArea/LazySQLEditor";
import { SQLTextAreaActionBar } from "../SQLTextArea/SQLTextAreaActionBar";
import { SQLTextAreaFooter } from "../SQLTextArea/SQLTextAreaFooter";
import { SQLTextAreaProps } from "../SQLTextArea/sql-text-area-props";
import { createLinkedQuery } from "../SQLTextArea/createLinkedQuery";
import { createResultChart, ensureResultTable } from "../SQLTextArea/resultShapes";
import { useData } from "../client/useLocalServer";
import { quoteIdentifier } from "../src/duckdb/sql";
import EditableText from "../util/EditableText";
import { getUniqueName } from "../util/getUniqueName";
import { disconnectShapes } from "../util/shapeConnections";
import { PythonIcon } from "./PythonIcon";
import { PythonPackages } from "./PythonPackages";
import { pythonConsole, runPython, stopPython } from "./execution";
import { pythonResultTable, type PythonShape } from "./types";

const width = 510;
const height = 340;

export class PythonShapeTool extends BaseBoxShapeTool {
  static override id = "python-text-area";
  static override initial = "idle";
  override shapeType = "python-text-area";

  override onPointerDown() {
    const { x, y } = this.editor.inputs.currentPagePoint;
    this.editor.createShape({ type: this.shapeType, x: x - width / 2, y: y - height / 2 });
    this.editor.setCurrentTool("select");
  }
}

export class PythonShapeUtil extends ShapeUtil<PythonShape> {
  static override type = "python-text-area" as const;
  static override props: RecordProps<PythonShape> = {
    ...SQLTextAreaProps,
    output: T.string.optional(),
    errorLine: T.number.nullable().optional(),
  };
  static override migrations = createShapePropsMigrationSequence({ sequence: [] });

  getDefaultProps(): PythonShape["props"] {
    return {
      w: width,
      h: height,
      name: getUniqueName(this.editor, "python"),
      text: 'import pandas as pd\n\n# Use any query by name as a DataFrame.\n# result = query.copy()\nresult = pd.DataFrame({"x": [1, 2, 3]})\nresult["y"] = result["x"] ** 2',
      linkedTableId: null,
      error: null,
      isRunning: false,
      query: null,
      downstreamShapeIds: null,
      upstreamShapeIds: null,
      stale: false,
      isDirty: true,
      queryStartTime: null,
      showTable: true,
      runnerName: null,
      lastRunStats: null,
      outputSchema: null,
      columnStats: null,
      isManuallyResized: false,
    };
  }

  getGeometry(shape: PythonShape) {
    return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: true });
  }

  component(shape: PythonShape) {
    const { editor } = this;
    const { id, props } = shape;
    const scroll = useTldrawScrollArea();
    const { cancelRemoteQuery } = useData();
    const [packagesOpen, setPackagesOpen] = useState(false);
    const [expanded, setExpanded] = useState(true);
    const { line, output } = useValue("Python output", () => pythonConsole(editor, id).get(), [editor, id]);
    const update = (changes: Partial<PythonShape["props"]>) =>
      editor.updateShape<PythonShape>({ id, type: shape.type, props: changes });
    const run = () => {
      setExpanded(true);
      void runPython(editor, id);
    };
    const validate = useCallback(
      async (code: string) => {
        if (!props.error || !line || editor.getShape<PythonShape>(id)?.props.text !== code) return null;
        return { line, message: props.error };
      },
      [props.error, line, editor, id]
    );
    const toggleTable = () => {
      const table = props.linkedTableId as TLShapeId | null;
      if (props.showTable) {
        if (table) {
          disconnectShapes(editor, id, table);
          editor.deleteShape(table);
        }
        update({ showTable: false, linkedTableId: null });
      } else {
        update({ showTable: true });
        if (props.lastRunStats) ensureResultTable(editor, id);
      }
    };
    return (
      <HTMLContainer
        id={id}
        style={{
          width: props.w,
          height: props.h,
          display: "flex",
          flexDirection: "column",
          pointerEvents: "all",
          background: "white",
          border: "4px solid #000",
          borderRadius: 12,
          overflow: "hidden",
          boxSizing: "border-box",
          fontFamily: "Inter, sans-serif",
        }}
      >
        <div
          style={{
            padding: "8px 12px",
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: "#dcfce7",
            borderBottom: "4px solid #000",
            fontWeight: 800,
            letterSpacing: "0.5px",
            textTransform: "uppercase",
          }}
        >
          <PythonIcon size={20} />
          <div className="min-w-0 flex-1 overflow-hidden">
            <EditableText editor={editor} text={props.name} shapeId={id} onSave={(name) => update({ name })} />
          </div>
          {props.isDirty && (
            <span title="Code has changed since the last run">
              <Asterisk size={14} color="#b45309" />
            </span>
          )}
          {props.stale && (
            <span className="text-xs text-amber-800" title="Run Python to refresh the result">
              Stale
            </span>
          )}
          <button
            type="button"
            aria-label="Python packages and kernel"
            title="Manage packages or restart this document’s Python kernel"
            className="flex h-6 cursor-pointer items-center gap-1 rounded border-2 border-black bg-white px-2 text-xs hover:bg-slate-200"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => setPackagesOpen(true)}
          >
            <Package size={14} /> <span className="kavla-control-label">Packages</span>
          </button>
        </div>
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="relative min-h-0 flex-1 overflow-hidden">
              <LazySQLEditor
                language="python"
                shapeId={id}
                text={props.text}
                onChange={(text) => update({ text, isDirty: true, error: null })}
                onRun={run}
                onScrollAreaChange={scroll.ref}
                validator={validate}
              />
              <TldrawScrollAreaIndicator indicator={scroll.indicator} />
            </div>
            {output && (
              <div
                className="flex shrink-0 flex-col border-t-2 border-black bg-slate-100"
                style={{ maxHeight: "42%" }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  className="cursor-pointer px-2 py-1 text-left text-xs font-bold hover:bg-slate-200"
                  onClick={() => setExpanded(!expanded)}
                >
                  {expanded ? "▾" : "▸"} Console
                </button>
                {expanded && (
                  <textarea
                    aria-label="Python console"
                    readOnly
                    value={output}
                    rows={Math.min(5, output.trimEnd().split("\n").length)}
                    className="min-h-0 resize-none bg-white p-2 font-mono text-xs"
                    onWheel={(event) => event.stopPropagation()}
                  />
                )}
              </div>
            )}
            {!props.error && !props.isRunning && !output && !pythonResultTable(shape) && (
              <div className="bg-slate-100 px-2 py-1 text-left text-[11px] text-slate-700">
                Python runs locally. Only run code and packages you trust.
              </div>
            )}
          </div>
          <SQLTextAreaActionBar
            shape={shape}
            hasFooter={Boolean(props.isRunning || props.lastRunStats || props.error)}
            isRemoteRunning
            onCancel={() => {
              stopPython(editor, id);
              cancelRemoteQuery(id, props.name);
            }}
            onChainQuery={() =>
              createLinkedQuery(editor, id, {
                text: `SELECT * FROM ${quoteIdentifier(props.name)}`,
                isDirty: true,
              })
            }
            onCreateChart={() => createResultChart(editor, id)}
            onToggleTable={toggleTable}
            onRun={run}
          />
        </div>
        <SQLTextAreaFooter shape={shape} />
        {packagesOpen && <PythonPackages close={() => setPackagesOpen(false)} />}
      </HTMLContainer>
    );
  }

  indicator(shape: PythonShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={12} ry={12} />;
  }

  override onResize(shape: PythonShape, info: TLResizeInfo<PythonShape>) {
    const resized = resizeBox(shape, info, { minWidth: 340, minHeight: 300 });
    return { ...resized, props: { ...resized.props, isManuallyResized: true } };
  }
}
