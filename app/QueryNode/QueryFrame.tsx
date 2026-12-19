import type { ReactNode } from "react";
import { HTMLContainer, useEditor, useValue, type TLShapeId } from "tldraw";
import { getLayoutInProgress } from "../client/canvas/layoutActions";
import { InheritedSourceSample } from "../DataSource/InheritedSourceSample";
import { ShapeEngineTabs, type ShapeEngineTab } from "../util/ShapeEngineTabs";
import { switchLanguage } from "./switchLanguage";
import { createResultChart, ensureResultTable } from "./resultShapes";
import { disconnectShapes } from "../util/shapeConnections";
import { QueryHeader } from "./QueryHeader";
import { QueryActionBar } from "./QueryActionBar";
import { QueryFooter } from "./QueryFooter";
import { isPythonShape, isSQLShape, type QueryNodeShape } from "./types";

interface QueryFrameProps {
  shape: QueryNodeShape;
  engines?: ShapeEngineTab[];
  beforeEditor?: ReactNode;
  children: ReactNode;
  estimate?: ReactNode;
  isRemoteRunning: boolean;
  onRun: () => void | Promise<unknown>;
  onCancel: () => void;
}

export function QueryFrame({
  shape,
  engines = [],
  beforeEditor,
  children,
  estimate,
  isRemoteRunning,
  onRun,
  onCancel,
}: QueryFrameProps) {
  const editor = useEditor();
  const { id, props } = shape;
  const canEdit = useValue(
    "Can edit query",
    () => !editor.getIsReadonly() && !editor.isShapeOrAncestorLocked(id) && !getLayoutInProgress(editor).get(),
    [editor, id]
  );
  const languageTabs = (["sql", "python"] as const).map((language) => {
    const active = language === props.language;
    const label = language === "sql" ? "SQL" : "Python";
    return {
      key: language,
      type: language,
      active,
      title: active ? label : "Switch to " + label,
      details: active ? undefined : ["Both drafts are saved. Switching does not run code."],
      disabled: !canEdit || props.isRunning,
      onSelect: () => switchLanguage(editor, id, language),
    };
  });
  const hasFooter = Boolean(props.error || (isSQLShape(shape) && (props.isRunning || props.lastRunStats || estimate)));
  const needsRun =
    !props.isRunning &&
    (isSQLShape(shape) ? props.isDirty && !props.stale : props.isDirty || props.stale || !props.lastRunStats);
  const toggleTable = async () => {
    const table = props.linkedTableId as TLShapeId | null;
    if (props.showTable) {
      if (table) {
        disconnectShapes(editor, id, table);
        editor.deleteShape(table);
      }
      editor.updateShape({ id, type: shape.type, props: { showTable: false, linkedTableId: null } });
    } else {
      editor.updateShape({ id, type: shape.type, props: { showTable: true } });
      if (needsRun) await onRun();
      else if (isSQLShape(shape) || props.lastRunStats) ensureResultTable(editor, id);
    }
  };
  const createChart = async () => {
    if (needsRun) await onRun();
    const latest = editor.getShape(id);
    if (isPythonShape(latest) && (!latest.props.outputSchema || latest.props.error || latest.props.stale)) return;
    if (latest) createResultChart(editor, id);
  };

  return (
    <HTMLContainer
      id={id}
      style={{
        display: "flex",
        flexDirection: "column",
        pointerEvents: "all",
        position: "relative",
        padding: 0,
        width: props.w,
        height: props.h,
        boxSizing: "border-box",
        overflow: "visible", // Allow tooltips to spill out
        fontFamily: "Inter, sans-serif",
      }}
    >
      <ShapeEngineTabs
        languageTabs={languageTabs}
        tabs={engines}
        style={{ position: "absolute", top: -46, left: 0, right: 0 }}
      >
        {isSQLShape(shape) && <InheritedSourceSample editor={editor} shapeId={id} />}
      </ShapeEngineTabs>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flex: 1,
          minHeight: 0,
          borderRadius: 12,
          backgroundColor: "#fff",
          boxSizing: "border-box",
          overflow: "hidden",
          padding: 4,
          position: "relative",
          zIndex: 1,
        }}
      >
        <QueryHeader
          editor={editor}
          canEdit={canEdit}
          shape={shape}
          onNameChange={(name) => editor.updateShape({ id, type: shape.type, props: { name } })}
        />
        {beforeEditor}
        <div className="flex min-h-0 flex-1">
          {children}
          <QueryActionBar
            shape={shape}
            hasFooter={hasFooter}
            isRemoteRunning={isRemoteRunning}
            onRun={onRun}
            onCancel={onCancel}
            onToggleTable={toggleTable}
            onCreateChart={createChart}
          />
        </div>
        {hasFooter && <QueryFooter shape={shape} estimate={estimate} />}
        <div
          style={{
            position: "absolute",
            inset: 0,
            border: "4px solid #000",
            borderRadius: 12,
            boxSizing: "border-box",
            pointerEvents: "none",
            zIndex: 10,
          }}
        />
      </div>
    </HTMLContainer>
  );
}
