import type { EditorView } from "@codemirror/view";
import { atom, type Editor, type TLShapeId } from "tldraw";
import { backendRevision } from "../client/backendCompute";
import { isPythonShape, isSQLShape } from "../QueryNode/types";
import { editorRequest } from "./languageService";
import { pythonSyntaxIssue } from "./references";

export const pythonFormatError = atom<string | null>("Python formatter error", null);

// Clicking Run blurs the editor first. Share that request and remember the
// last formatted text so rerunning an unchanged script needs no round trip.
const lastFormat = new WeakMap<
  Editor,
  {
    id: TLShapeId;
    revision: number;
    code: string;
    controller: AbortController;
    request: Promise<string>;
  }
>();

async function formattedPythonCode(editor: Editor, id: TLShapeId, code: string, signal?: AbortSignal) {
  const revision = backendRevision.get();
  let job = lastFormat.get(editor);
  if (!job || job.id !== id || job.code !== code || job.revision !== revision || job.controller.signal.aborted) {
    const controller = new AbortController();
    job = {
      id,
      revision,
      code,
      controller,
      request: editorRequest<string>("format", code, undefined, controller.signal),
    };
    lastFormat.set(editor, job);
  }
  const cancel = () => job.controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = await job.request;
    job.code = result;
    pythonFormatError.set(null);
    return result;
  } catch (error) {
    if (lastFormat.get(editor) === job) lastFormat.delete(editor);
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export async function autoFormatPython(editor: Editor, id: TLShapeId, code: string, signal?: AbortSignal) {
  if (!code.trim() || pythonSyntaxIssue(code)) return code;
  try {
    return await formattedPythonCode(editor, id, code, signal);
  } catch (error) {
    if (!signal?.aborted && !(error instanceof Error && error.name === "AbortError")) {
      pythonFormatError.set(error instanceof Error ? error.message : String(error));
    }
    return code;
  }
}

export async function formatPython(editor: Editor, id: TLShapeId, view?: EditorView) {
  const shape = editor.getShape(id);
  if (!isPythonShape(shape) || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id)) return;
  const code = view?.state.doc.toString() ?? shape.props.text;
  if (!code.trim() || shape.props.isRunning || shape.props.text !== code) return;
  const revision = backendRevision.get();
  const result = view ? await formattedPythonCode(editor, id, code) : await autoFormatPython(editor, id, code);
  if (editor.isDisposed || revision !== backendRevision.get() || result === code) return;
  const current = editor.getShape(id);
  if (!current || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id)) return;
  // Switching tabs can move the Python draft before the blur request finishes.
  if (isSQLShape(current) && current.props.inactiveText === code) {
    editor.updateShape({ id, type: current.type, props: { inactiveText: result } });
    return;
  }
  if (!isPythonShape(current) || current.props.text !== code || current.props.isRunning) return;
  if (view?.dom.isConnected && view.state.doc.toString() !== code) return;
  editor.markHistoryStoppingPoint("Format Python");
  if (view?.dom.isConnected) {
    const head = view.state.selection.main.head;
    // Keep the cursor near the same token when whitespace and line breaks change.
    let remaining = code.slice(0, head).replace(/\s/g, "").length;
    let anchor = 0;
    while (remaining && anchor < result.length) {
      if (!/\s/.test(result[anchor++])) remaining--;
    }
    view.dispatch({
      changes: { from: 0, to: code.length, insert: result },
      selection: { anchor },
      scrollIntoView: true,
    });
  } else {
    editor.updateShape({ id, type: current.type, props: { text: result } });
  }
}
