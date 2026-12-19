import { useCallback, useState } from "react";
import { useEditor, useValue } from "tldraw";
import { TldrawScrollAreaIndicator } from "../DataSource/TldrawScrollAreaIndicator";
import { useTldrawScrollArea } from "../DataSource/useTldrawScrollArea";
import { LazySQLEditor } from "../SQLTextArea/LazySQLEditor";
import { QueryFrame } from "../QueryNode/QueryFrame";
import { useData } from "../client/useLocalServer";
import { formatPython } from "./formatPython";
import { VariableHover } from "./VariableHover";
import { pythonSyntaxIssue } from "./references";
import { pythonConsole, runPython, stopPython } from "./execution";
import type { PythonShape } from "./types";

export function PythonQuery({ shape }: { shape: PythonShape }) {
  const editor = useEditor();
  const { id, props } = shape;
  const scroll = useTldrawScrollArea();
  const { cancelRemoteQuery } = useData();
  const [expanded, setExpanded] = useState(true);
  const { line, output } = useValue("Python output", () => pythonConsole(editor, id).get(), [editor, id]);
  const changeText = useCallback(
    (text: string) => {
      editor.updateShape<PythonShape>({ id, type: "query-node", props: { text, isDirty: true, error: null } });
    },
    [editor, id]
  );
  const formatOnBlur = useCallback(() => {
    void formatPython(editor, id);
  }, [editor, id]);
  const run = useCallback(() => {
    setExpanded(true);
    return runPython(editor, id);
  }, [editor, id]);
  const validate = useCallback(
    async (code: string) => {
      if (props.error && line && editor.getShape<PythonShape>(id)?.props.text === code) {
        return { line, message: props.error };
      }
      return pythonSyntaxIssue(code);
    },
    [props.error, line, editor, id]
  );
  return (
    <QueryFrame
      shape={shape}
      isRemoteRunning
      onRun={run}
      onCancel={() => {
        stopPython(editor, id);
        cancelRemoteQuery(id, props.name);
      }}
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <VariableHover id={id}>
            <LazySQLEditor
              language="python"
              shapeId={id}
              text={props.text}
              onChange={changeText}
              onFormat={formatOnBlur}
              onRun={run}
              onScrollAreaChange={scroll.ref}
              validator={validate}
            />
          </VariableHover>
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
      </div>
    </QueryFrame>
  );
}
