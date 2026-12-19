import { useCallback, useState } from "react";
import { useEditor, useValue } from "tldraw";
import { TldrawScrollAreaIndicator } from "../DataSource/TldrawScrollAreaIndicator";
import { useTldrawScrollArea } from "../DataSource/useTldrawScrollArea";
import { LazySQLEditor } from "../SQLTextArea/LazySQLEditor";
import { QueryFrame } from "../QueryNode/QueryFrame";
import { useData } from "../client/useLocalServer";
import { pythonConsole, runPython, stopPython } from "./execution";
import { pythonResultTable, type PythonShape } from "./types";

const pythonEngines = [
  {
    key: "query-execution-python-local",
    type: "local-python",
    active: true,
    layerZIndex: 0,
    title: "Python runs locally",
    details: ["This document’s kernel runs on the computer running the Kavla CLI."],
  },
];

export function PythonQuery({ shape }: { shape: PythonShape }) {
  const editor = useEditor();
  const { id, props } = shape;
  const scroll = useTldrawScrollArea();
  const { cancelRemoteQuery } = useData();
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
  return (
    <QueryFrame
      shape={shape}
      engines={pythonEngines}
      isRemoteRunning
      onRun={run}
      onCancel={() => {
        stopPython(editor, id);
        cancelRemoteQuery(id, props.name);
      }}
    >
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
    </QueryFrame>
  );
}
