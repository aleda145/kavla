import { useState } from "react";
import { Package, Asterisk, BriefcaseBusiness, Code2, Scan } from "lucide-react";
import { type Editor, useToasts } from "tldraw";
import EditableText from "../util/EditableText";
import { PythonPackages } from "../Python/PythonPackages";
import { isPythonShape, type QueryNodeShape } from "./types";
import { setQueryBizMode, useBizMode } from "../client/canvas/bizMode";
import { fitQueryNodes } from "../client/canvas/fitQueryNodes";

interface QueryHeaderProps {
  editor: Editor;
  canEdit: boolean;
  shape: QueryNodeShape;
  onNameChange: (name: string) => void;
}

export function QueryHeader({ editor, shape, onNameChange, canEdit }: QueryHeaderProps) {
  const python = isPythonShape(shape);
  const [packagesOpen, setPackagesOpen] = useState(false);
  const bizMode = useBizMode(editor, shape.id);
  const { addToast } = useToasts();
  return (
    <div
      style={{
        padding: "8px 12px",
        fontWeight: 800,
        borderBottom: "4px solid #000",
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        backgroundColor: python ? "#dcfce7" : "#fef9c3",
        gap: 6,
        textTransform: "uppercase",
        letterSpacing: "0.5px",
      }}
    >
      <div className="min-w-0 flex-1 overflow-hidden">
        <EditableText text={shape.props.name} onSave={onNameChange} editor={editor} shapeId={shape.id} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: "5px", flexShrink: 0 }}>
        {shape.props.isDirty && (
          <span
            title="Query has been updated and not yet run"
            style={{ color: "#d97706", fontSize: 12, fontWeight: "bold" }}
          >
            <Asterisk size={12} />
          </span>
        )}
        {shape.props.stale && (
          <span
            title="Run this draft to refresh the result"
            style={{ color: "#d97706", fontSize: 12, fontWeight: "bold" }}
          >
            STALE
          </span>
        )}
        <button
          type="button"
          aria-label="Fit this query to its content"
          title="Fit this query to its content"
          disabled={!canEdit}
          onClick={() => {
            if (!canEdit) return;
            try {
              fitQueryNodes(editor, [shape.id]);
            } catch (error) {
              addToast({
                title: "Could not resize query",
                description: error instanceof Error ? error.message : String(error),
                severity: "error",
              });
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          className="flex h-6 w-7 items-center justify-center rounded border-2 border-black bg-white p-0 text-black shadow-none cursor-pointer enabled:hover:bg-slate-200 disabled:cursor-default disabled:opacity-40 active:translate-x-px active:translate-y-px active:shadow-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black"
        >
          <Scan size={14} aria-hidden />
        </button>
        {python ? (
          <button
            type="button"
            aria-label="Python packages and kernel"
            title="Manage packages or restart this document’s Python kernel"
            className="flex h-6 w-7 cursor-pointer items-center justify-center rounded border-2 border-black bg-white hover:bg-slate-200"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => setPackagesOpen(true)}
          >
            <Package size={14} />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Biz mode for this query"
            aria-pressed={bizMode}
            title={bizMode ? "Biz mode · click to show SQL" : "SQL mode · click to show Biz flow"}
            onClick={() => setQueryBizMode(editor, shape.id, !bizMode)}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            className="flex h-6 w-7 items-center justify-center rounded border-2 border-black bg-white p-0 text-black shadow-none cursor-pointer enabled:hover:bg-slate-200 active:translate-x-px active:translate-y-px active:shadow-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black"
          >
            {bizMode ? <BriefcaseBusiness size={14} aria-hidden /> : <Code2 size={14} aria-hidden />}
          </button>
        )}
      </div>
      {python && packagesOpen && <PythonPackages close={() => setPackagesOpen(false)} />}
    </div>
  );
}
