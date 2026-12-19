import { type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { pythonLanguage } from "@codemirror/lang-python";
import { syntaxTree } from "@codemirror/language";
import { linter, type Diagnostic } from "@codemirror/lint";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import {
  hoverTooltip,
  keymap,
  showTooltip,
  ViewPlugin,
  type EditorView,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import { atom } from "tldraw";
import { backendRequest } from "../client/backendCompute";
import { pythonReference, type PythonExport } from "./types";

type Position = { line: number; character: number };
type Markup = { value: string } | string;
type Item = { label: string; detail?: string; kind?: number };
type Issue = { message: string; severity: number; code: string; range: { start: Position; end: Position } };
type Signature = { label: string; parameters?: { label: string }[]; activeParameter?: number };
type Signatures = { signatures: Signature[]; activeSignature?: number; activeParameter?: number };

export const pythonEditorError = atom<string | null>("Python language server error", null);
let retryAfter = 0;

export async function editorRequest<T>(
  action: string,
  code: string,
  position?: Position,
  signal?: AbortSignal
): Promise<T> {
  const response = await backendRequest("/api/session/python/editor", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, code, position }),
    signal,
  });
  return response.json();
}

function callArguments(state: EditorState, pos: number) {
  let node = syntaxTree(state).resolveInner(pos, -1);
  while (node.parent && node.name !== "ArgList") node = node.parent;
  return node.name === "ArgList" ? node : null;
}

function plain(markup?: Markup) {
  return typeof markup === "string" ? markup : markup?.value;
}

function tooltip(pos: number, text: string, end?: number): Tooltip {
  return {
    pos,
    end,
    above: true,
    create() {
      const dom = document.createElement("div");
      dom.className =
        "max-h-64 max-w-lg overflow-auto whitespace-pre-wrap break-words rounded border-2 border-black bg-white p-2 text-left font-mono text-xs text-black shadow-[3px_3px_0_#000]";
      dom.textContent = text;
      dom.addEventListener("wheel", (event) => event.stopPropagation());
      return { dom };
    },
  };
}

const setSignature = StateEffect.define<Tooltip | null>();
const signatureField = StateField.define<Tooltip | null>({
  create: () => null,
  update(previous, transaction) {
    for (const effect of transaction.effects) if (effect.is(setSignature)) return effect.value;
    return transaction.docChanged || transaction.selection ? null : previous;
  },
  provide: (field) => showTooltip.from(field),
});

export function closePythonSignature(view: EditorView) {
  if (view.state.field(signatureField, false) !== undefined) view.dispatch({ effects: setSignature.of(null) });
}

export function languageService(
  names: string[],
  hasCanvasReference: (state: EditorState, pos: number) => boolean,
  variables: PythonExport[] = []
) {
  // The prelude exists only in ty's virtual file. It is never saved, formatted or executed.
  const globals = names.filter((name) => pythonReference(name) === name);
  const builtinTypes = new Set(["int", "float", "str", "bool", "bytes", "complex", "list", "dict", "tuple", "set"]);
  const prelude = [
    "from typing import Any as __kavla_any, cast as __kavla_cast",
    "from pandas import DataFrame as __kavla_frame",
    "shapes = dict[str, __kavla_frame]()",
    ...globals.map((name) => name + " = __kavla_frame()"),
    ...variables.map(
      ({ name, type }) => name + " = __kavla_cast(" + (builtinTypes.has(type) ? type : "__kavla_any") + ", None)"
    ),
  ];
  const prefix = prelude.join("\n") + "\n";
  const offset = prelude.length;

  async function ask<T>(action: string, state: EditorState, pos?: number, signal?: AbortSignal) {
    if (Date.now() < retryAfter) return null;
    const line = pos === undefined ? null : state.doc.lineAt(pos);
    const position =
      line && pos !== undefined ? { line: line.number - 1 + offset, character: pos - line.from } : undefined;
    try {
      let code = state.doc.toString();
      // Keep ty positions aligned while making Kavla's final return valid module code.
      const last = syntaxTree(state).topNode.getChildren("ReturnStatement").at(-1);
      if (last) code = code.slice(0, last.from) + "_   = " + code.slice(last.from + 6);
      if (action === "signatureHelp" && pos !== undefined) {
        // ty needs a complete call even if the closing parenthesis has not been typed yet.
        const args = callArguments(state, pos);
        if (args && !args.getChild(")")) code = code.slice(0, pos) + ")" + code.slice(pos);
      }
      const result = await editorRequest<T>(action, prefix + code, position, signal);
      pythonEditorError.set(null);
      retryAfter = 0;
      return result;
    } catch (error) {
      if (!signal?.aborted) {
        pythonEditorError.set(error instanceof Error ? error.message : String(error));
        retryAfter = Date.now() + 15000;
      }
      return null;
    }
  }

  const complete = async (context: CompletionContext): Promise<CompletionResult | null> => {
    const { state, pos } = context;
    const token = syntaxTree(state).resolveInner(pos, -1);
    if (/Comment|String/.test(token.name)) return null;
    const word = context.matchBefore(/\w*/);
    if (!word) return null;
    const member = state.sliceDoc(Math.max(0, word.from - 1), word.from) === ".";
    if (!member && !context.explicit && token.parent?.name !== "ImportStatement") return null;
    const controller = new AbortController();
    context.addEventListener("abort", () => controller.abort(), { onDocChange: true });
    const data = await ask<{ items: Item[] }>("completion", state, pos, controller.signal);
    if (!data?.items?.length || context.aborted) return null;
    return {
      from: word.from,
      validFor: /^\w*$/,
      options: data.items
        .filter(
          (item) =>
            !item.label.startsWith("__kavla_") &&
            (member || (!globals.includes(item.label) && !variables.some((v) => v.name === item.label)))
        )
        .map((item) => ({
          label: item.label,
          type: item.kind === 2 || item.kind === 3 ? "function" : item.kind === 9 ? "namespace" : "variable",
          boost: -10,
          detail: item.detail?.length && item.detail.length < 45 ? item.detail : undefined,
          info: item.detail && item.detail.length >= 45 ? item.detail : undefined,
        })),
    };
  };

  const diagnostics = linter(
    async (view) => {
      const { state } = view;
      if (!state.doc.length) return [];
      const result = await ask<{ items: Issue[] }>("diagnostic", state);
      if (!result || view.state.doc !== state.doc) return [];
      function toOffset(position: Position) {
        const line = state.doc.line(Math.min(state.doc.lines, Math.max(1, position.line - offset + 1)));
        return Math.min(line.to, line.from + position.character);
      }
      const issues: Diagnostic[] = [];
      for (const issue of result.items) {
        if (issue.range.start.line < offset || issue.severity !== 1 || issue.code === "invalid-syntax") continue;
        const from = toOffset(issue.range.start);
        const to = toOffset(issue.range.end);
        if (issue.code === "unresolved-attribute" && hasCanvasReference(state, Math.max(from, to - 1))) continue;
        issues.push({ from, to, severity: "error", message: issue.message, source: "ty" });
      }
      return issues;
    },
    { delay: 500 }
  );

  const documentation = hoverTooltip(
    async (view, pos, side) => {
      const { state } = view;
      const node = syntaxTree(state).resolveInner(pos, side);
      if (!["VariableName", "PropertyName"].includes(node.name) || hasCanvasReference(state, node.from)) return null;
      const result = await ask<{ contents: Markup }>("hover", state, node.from);
      const text = plain(result?.contents);
      return text && state.doc === view.state.doc ? tooltip(node.from, text, node.to) : null;
    },
    { hoverTime: 350, hideOnChange: true }
  );

  const signatures = ViewPlugin.fromClass(
    class {
      timer?: ReturnType<typeof setTimeout>;
      controller?: AbortController;

      constructor(readonly view: EditorView) {}

      update(update: ViewUpdate) {
        if (update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setSignature) && !effect.value))) {
          this.cancel();
          return;
        }
        if (!update.docChanged && !update.selectionSet) return;
        this.cancel();
        const { state } = update;
        const pos = state.selection.main.head;
        if (!state.selection.main.empty || !/[(,]\s*$/.test(state.sliceDoc(Math.max(0, pos - 32), pos))) return;
        if (callArguments(state, pos)) this.timer = setTimeout(() => this.show(), 180);
      }

      async show() {
        this.cancel();
        this.controller = new AbortController();
        const { signal } = this.controller;
        const { state } = this.view;
        const pos = state.selection.main.head;
        const result = await ask<Signatures>("signatureHelp", state, pos, signal);
        const signature = result?.signatures[result.activeSignature ?? 0];
        if (!signature || signal.aborted || this.view.state.doc !== state.doc) return;
        const param = signature.parameters?.[signature.activeParameter ?? result?.activeParameter ?? 0]?.label;
        const text = param ? param + "\n" + signature.label : signature.label;
        this.view.dispatch({ effects: setSignature.of(tooltip(pos, text)) });
      }

      cancel() {
        clearTimeout(this.timer);
        this.controller?.abort();
      }

      destroy() {
        this.cancel();
      }
    }
  );

  return [
    pythonLanguage.data.of({ autocomplete: complete }),
    diagnostics,
    documentation,
    signatureField,
    signatures,
    keymap.of([
      {
        key: "Ctrl-Shift-Space",
        run(view) {
          void view.plugin(signatures)?.show();
          return true;
        },
      },
    ]),
  ];
}
