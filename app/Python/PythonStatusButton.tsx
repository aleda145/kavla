import { useRef, useState } from "react";
import { Laptop, Package } from "lucide-react";
import { useEditor, useValue } from "tldraw";
import { RuntimeButton } from "../client/local/RuntimeButton";
import { isPythonShape, resultLanguage, type PythonShape } from "../QueryNode/types";
import { sqlPageShapes } from "../SQLTextArea/sqlPageShapes";
import { ElapsedTime } from "../util/ElapsedTime";
import { pythonFormatError } from "./formatPython";
import { pythonEditorError } from "./languageService";
import { pythonTypeLabel } from "./typeLabels";
import { PythonIcon } from "./PythonIcon";
import { pythonExports, pythonWithoutTable } from "./types";
import { PythonPackages } from "./PythonPackages";

function RunStatus({ shape }: { shape: PythonShape }) {
  const { isRunning, runnerName, queryStartTime, lastRunStats, error, stale, isDirty } = shape.props;
  if (isRunning) {
    return (
      <>
        {runnerName === "Preparing Python" ? "Preparing" : "Running"}
        {queryStartTime !== null && (
          <>
            {" "}
            · <ElapsedTime startTime={queryStartTime} />
          </>
        )}
      </>
    );
  }
  if (error) return <span className="text-red-700">Failed</span>;
  if (resultLanguage(shape) === "sql") return "Previous SQL result";
  if (!lastRunStats) return "Not run";
  return (
    <>
      {stale || isDirty ? <span className="text-amber-800">{stale ? "Stale" : "Edited"} · </span> : null}
      {!pythonWithoutTable(shape) && <>{lastRunStats.rowCount.toLocaleString()} rows · </>}
      {(lastRunStats.executionTime / 1000).toFixed(2)} s
    </>
  );
}

function PythonRuns({ close }: { close: () => void }) {
  const editor = useEditor();
  const nodes = useValue("Python nodes", () => sqlPageShapes(editor).filter(isPythonShape), [editor]);
  if (!nodes.length) return null;
  return (
    <div className="divide-y divide-slate-200 border-t border-slate-300">
      {nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-slate-200 focus-visible:bg-slate-200"
          title={"Go to " + node.props.name}
          onClick={() => {
            close();
            editor.select(node.id);
            editor.zoomToSelection({ animation: { duration: 250 } });
          }}
        >
          <span className="min-w-0 text-left">
            <span className="block truncate font-bold">{node.props.name}</span>
            {pythonExports(node)?.map(({ name, type }) => (
              <span key={name} className="block break-all font-mono text-slate-700">
                {name} · {pythonTypeLabel(type)}
                {!node.meta.pythonExportVersion && " · rerun to restore"}
              </span>
            ))}
          </span>
          <span className="shrink-0 tabular-nums">
            <RunStatus shape={node} />
          </span>
        </button>
      ))}
    </div>
  );
}

export function PythonStatusButton({ lit, active }: { lit: boolean; active: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const formatError = useValue("Python formatter error", () => pythonFormatError.get(), []);
  const editorError = useValue("Python editor error", () => pythonEditorError.get(), []);
  const [packagesOpen, setPackagesOpen] = useState(false);
  return (
    <>
      <RuntimeButton
        label="Python activity and settings"
        trigger={trigger}
        icon={<PythonIcon size={12} />}
        active={lit}
        activeColor="#bbf7d0"
      >
        {(close) => (
          <div className="bg-white text-black">
            <div className="flex items-center justify-between gap-2 border-b-2 border-black bg-green-100 px-3 py-2">
              <strong className="flex items-center gap-2 text-sm">
                <PythonIcon /> Python
              </strong>
              <button
                type="button"
                title="Python packages and kernel"
                aria-label="Python packages and kernel"
                className="flex cursor-pointer items-center gap-2 rounded border-2 border-black bg-white px-2 py-1 text-xs font-bold hover:bg-slate-200"
                onClick={() => {
                  close();
                  setPackagesOpen(true);
                }}
              >
                <Package size={14} aria-hidden />
                <span className="kavla-control-label">Packages &amp; kernel</span>
              </button>
            </div>
            <div className="px-3 py-2 text-xs">
              <div className="flex items-center gap-2 font-bold">
                <Laptop size={14} aria-hidden /> Local CLI
                <span className="ml-auto" role="status">
                  {active ? "Busy" : "Idle"}
                </span>
              </div>
              {formatError && (
                <p className="mt-2 break-words text-red-700" role="alert">
                  Could not auto-format Python. {formatError}
                </p>
              )}
              {editorError && (
                <p className="mt-2 break-words text-red-700" role="alert">
                  Python language server unavailable. {editorError}
                </p>
              )}
              <p className="mt-1 text-slate-600">Only run code and install packages you trust.</p>
            </div>
            <PythonRuns close={close} />
          </div>
        )}
      </RuntimeButton>
      {packagesOpen && <PythonPackages close={() => setPackagesOpen(false)} />}
    </>
  );
}
