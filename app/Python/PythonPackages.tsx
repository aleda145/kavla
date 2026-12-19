import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Package, RotateCcw, X } from "lucide-react";
import { useEditor } from "tldraw";
import { useEscapeKey } from "../util/useEscapeKey";
import { pythonSnapshots } from "./previews";
import { isPythonShape } from "../QueryNode/types";
import { invalidatePython, pythonRequest, type PythonConfig } from "./execution";

interface Environment {
  config: PythonConfig;
  external: boolean;
}

export function PythonPackages({ close }: { close: () => void }) {
  const editor = useEditor();
  const [environment, setEnvironment] = useState<Environment>();
  const [packages, setPackages] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"install" | "restart" | null>(null);
  const [restarted, setRestarted] = useState(false);
  const saving = busy !== null;
  const startedOutside = useRef(false);
  const request = useRef<AbortController | null>(null);
  useEscapeKey(close, !saving);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    pythonRequest<Environment>("", "GET", controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setEnvironment(value);
        setPackages((value.config.requirements ?? []).join("\n"));
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => request.current?.abort();
  }, []);

  const apply = async (action: "install" | "restart") => {
    if (saving || !environment || editor.getIsReadonly() || (action === "install" && environment.external)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(action);
    setRestarted(false);
    setError("");
    try {
      if (action === "restart") {
        await pythonRequest("/restart", "POST", controller.signal);
        if (controller.signal.aborted || editor.isDisposed) return;
        pythonSnapshots(editor).set(new Map());
        editor.run(
          () => {
            for (const shape of editor.store.allRecords()) {
              if (shape.typeName === "shape" && isPythonShape(shape) && shape.meta.pythonExportVersion)
                editor.updateShape({ id: shape.id, type: shape.type, meta: { pythonExportVersion: null } });
            }
          },
          { history: "ignore" }
        );
        setRestarted(true);
        return;
      }
      const requirements = packages
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      await pythonRequest<PythonConfig>("", "PUT", controller.signal, { requirements });
      if (controller.signal.aborted || editor.isDisposed) return;
      pythonSnapshots(editor).set(new Map());
      editor.run(() => invalidatePython(editor), { history: "ignore" });
      window.dispatchEvent(new Event("kavla:python-environment-changed"));
      close();
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted) setBusy(null);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center p-5 text-sm text-black"
      style={{ backgroundColor: "rgba(15, 23, 42, 0.32)", pointerEvents: "all" }}
      onPointerDown={(event) => {
        event.stopPropagation();
        startedOutside.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (!saving && startedOutside.current && event.target === event.currentTarget) close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div
        role="dialog"
        aria-label="Python packages and kernel"
        aria-modal="true"
        className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-xl border-2 border-black bg-white"
        style={{ boxShadow: "4px 4px 0px 0px #000" }}
      >
        <header className="flex items-center gap-2 border-b-2 border-black bg-green-100 px-4 py-3 font-black">
          <Package size={18} /> Python packages and kernel
          <button
            type="button"
            className="ml-auto cursor-pointer rounded p-1 hover:bg-slate-200"
            disabled={saving}
            onClick={close}
            aria-label="Close packages"
          >
            <X size={18} />
          </button>
        </header>
        <div className="flex flex-col gap-3 overflow-y-auto p-4">
          {!environment && !error && <span>Loading environment…</span>}
          {environment?.external ? (
            <p>
              This session uses KAVLA_PYTHON. Manage pandas, NumPy, PyArrow and any other packages in that environment.
            </p>
          ) : (
            environment && (
              <>
                <p>
                  All Python nodes in this document share Python {environment.config.version} and these packages. Kavla
                  uses uv to install them locally. pandas, NumPy and PyArrow are always included.
                </p>
                <label className="flex flex-col gap-1 font-bold">
                  One package per line
                  <textarea
                    autoFocus
                    spellCheck={false}
                    rows={6}
                    disabled={saving}
                    className="w-full rounded border-2 border-black bg-white p-2 font-mono text-sm font-normal"
                    placeholder="scipy>=1.14"
                    value={packages}
                    onChange={(event) => setPackages(event.target.value)}
                  />
                </label>
                {environment.config.lock && (
                  <details>
                    <summary className="cursor-pointer font-bold">Pinned versions</summary>
                    <pre className="mt-1 max-h-36 overflow-auto rounded bg-slate-100 p-2 text-xs">
                      {environment.config.lock}
                    </pre>
                  </details>
                )}
                <p className="text-xs">Only install packages you trust. Versions are saved in the .kavla file.</p>
              </>
            )
          )}
          {environment && (
            <div className="flex items-center gap-3 border-t border-slate-300 pt-3">
              <p className="flex-1 text-xs" role="status">
                {restarted
                  ? "Result tables are still available. Rerun nodes to restore returned Python values."
                  : "Restart to clear returned Python values, imported modules and library settings. DuckDB keeps result tables."}
              </p>
              <button
                type="button"
                disabled={saving || editor.getIsReadonly()}
                onClick={() => apply("restart")}
                className="flex cursor-pointer items-center gap-1 rounded border-2 border-black bg-white px-2 py-1 text-xs font-bold hover:bg-slate-200 disabled:opacity-60"
              >
                <RotateCcw size={14} /> {busy === "restart" ? "Restarting…" : "Restart kernel"}
              </button>
            </div>
          )}
          {error && (
            <pre
              role="alert"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-words bg-red-50 p-2 text-xs text-red-800"
            >
              {error}
            </pre>
          )}
        </div>
        {environment && !environment.external && (
          <footer className="flex justify-end gap-3 border-t-2 border-black bg-slate-50 p-3 font-bold">
            <button
              type="button"
              disabled={saving}
              className="cursor-pointer rounded px-3 py-1 hover:bg-slate-200"
              onClick={close}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || editor.getIsReadonly()}
              onClick={() => apply("install")}
              className="cursor-pointer rounded border-2 border-black bg-yellow-300 px-3 py-1 shadow-[2px_2px_0_#000] disabled:opacity-60"
            >
              {busy === "install" ? "Installing…" : "Install packages"}
            </button>
          </footer>
        )}
      </div>
    </div>,
    document.body
  );
}
