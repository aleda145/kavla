import { atom, type Editor, type TLShapeId } from "tldraw";

export type Distribution = {
  size: number;
  dtype?: string;
  sample?: number;
  missing?: number;
  infinite?: number;
  distinct?: number;
  min?: string;
  max?: string;
  median?: string;
  mean?: string;
  counts?: number[];
  edges?: string[];
  top?: { value: string; count: number }[];
};

export type PreviewDetails = {
  value?: string | null;
  shape?: number[] | null;
  stats?: Distribution;
  columns?: (Distribution & { name: string })[];
  entries?: { key: string; value: string; type?: string; detail?: PreviewDetails }[];
  size?: number;
};

export type VariablePreview = PreviewDetails & {
  name: string;
  type: string;
  role: "input" | "local" | "export" | "table";
};

// Samples can contain private data. Never put them into shape metadata, history,
// local storage or a .kavla file. Match each snapshot to a single successful run.
type Snapshot = { revision: string; previews: VariablePreview[] };
const createSnapshots = () => atom("Python run previews", new Map<TLShapeId, Snapshot>());
const snapshots = new WeakMap<Editor, ReturnType<typeof createSnapshots>>();

export function pythonSnapshots(editor: Editor) {
  let state = snapshots.get(editor);
  if (!state) snapshots.set(editor, (state = createSnapshots()));
  return state;
}

export function setPythonSnapshot(editor: Editor, id: TLShapeId, snapshot?: Snapshot) {
  const state = pythonSnapshots(editor);
  if (!snapshot && !state.get().has(id)) return;
  const next = new Map(state.get());
  if (snapshot) next.set(id, snapshot);
  else next.delete(id);
  state.set(next);
}

export type VariableFocus = { owner: TLShapeId; nodes: Set<TLShapeId>; table: boolean };
const createFocus = () => atom<VariableFocus | null>("Python variable lineage", null);
const focus = new WeakMap<Editor, ReturnType<typeof createFocus>>();

export function variableFocus(editor: Editor) {
  let state = focus.get(editor);
  if (!state) focus.set(editor, (state = createFocus()));
  return state;
}
