import { isPythonShape, isSQLShape, type QueryNodeShape } from "../QueryNode/types.ts";
import type { Editor, RecordsDiff, TLRecord, TLShapeId } from "tldraw";
import type { LocalServerContextType } from "../client/localServer/types";
import type { PythonShape } from "../Python/types";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import {
  getOrderedDependenciesForSQL,
  hasBigQueryDependency,
  type SQLDependencyShape,
} from "../SQLTextArea/sqlDependencies";
import { sqlPageShapes } from "../SQLTextArea/sqlPageShapes";
import { isBizMode } from "../client/canvas/bizMode";
import { connectShapes, disconnectShapes } from "../util/shapeConnections";
import { getKnobNames, getSQLKnobs } from "./knobSQL";
import type { KnobShape } from "./knob-types";
import { ensureQueryKnobs } from "./createKnobs";
import { getKnobInferenceContext, inferKnob } from "./inferKnob";
import { isKnobQueryConnected } from "./knobUpstream";

const knobBatchMs = 80;

export function createKnobRuntime(
  editor: Editor,
  getData: () => LocalServerContextType,
  requestBatch: (delay: number) => void
) {
  let disposed = false;
  let knobsChanged = false;
  const editedKnobs = new Set<string>();
  const signatures = new Map<TLShapeId, string>();
  const inferences = new Map<TLShapeId, { key: string; controller: AbortController }>();
  const inferred = new Map<TLShapeId, string>();
  const creationTimers = new Map<TLShapeId, ReturnType<typeof setTimeout>>();

  function schedule() {
    requestBatch(knobBatchMs);
  }

  const scheduleCreation = (id: TLShapeId) => {
    clearTimeout(creationTimers.get(id));
    creationTimers.set(
      id,
      setTimeout(() => {
        creationTimers.delete(id);
        if (disposed || editor.isDisposed || editor.getInstanceState().isReadonly) return;
        const query = editor.getShape<SQLTextAreaShape>(id);
        if (isSQLShape(query)) ensureQueryKnobs(editor, query, query.props.text);
        schedule();
      }, 1000)
    );
  };

  const inferOptions = (knobs: KnobShape[], queries: SQLTextAreaShape[]) => {
    for (const [id, request] of inferences) {
      if (!knobs.some((knob) => knob.id === id && knob.props.kind !== "text" && knob.props.inferFromColumn !== false)) {
        request.controller.abort();
        inferences.delete(id);
      }
    }
    for (const knob of knobs) {
      if (knob.props.kind === "text" || knob.props.inferFromColumn === false) {
        inferred.delete(knob.id);
        continue;
      }
      const candidates = queries.filter((query) => isKnobQueryConnected(knob, query));
      candidates.sort(
        (a, b) => Number(b.id === knob.props.inferenceQueryId) - Number(a.id === knob.props.inferenceQueryId)
      );
      const context = getKnobInferenceContext(editor, knob, candidates);
      if (!context?.sql) {
        inferences.get(knob.id)?.controller.abort();
        inferences.delete(knob.id);
        inferred.delete(knob.id);
        if (knob.props.inferenceColumn) {
          const inferenceError = "The selected column is no longer available upstream.";
          if (knob.props.inferenceError !== inferenceError)
            editor.updateShape<KnobShape>({
              id: knob.id,
              type: "knob",
              props: { inferenceStatus: "error", inferenceError },
            });
        } else if (knob.props.inferenceStatus === "loading")
          editor.updateShape<KnobShape>({ id: knob.id, type: "knob", props: { inferenceStatus: "ready" } });
        continue;
      }
      const dependencies = getOrderedDependenciesForSQL(editor, context.sql, context.query.id).orderedDependencies;
      if (isBizMode(editor, context.query.id) && hasBigQueryDependency(dependencies)) {
        inferences.get(knob.id)?.controller.abort();
        inferences.delete(knob.id);
        if (knob.props.inferenceStatus === "loading") {
          editor.updateShape<KnobShape>({ id: knob.id, type: "knob", props: { inferenceStatus: "ready" } });
        }
        continue;
      }
      const key = JSON.stringify([
        context.query.id,
        context.sql,
        knob.props.inferenceColumn ? knob.props.kind : null,
        dependencies.map((dependency) => [
          dependency.id,
          dependency.type === "data-source"
            ? dependency.props.remoteTableRef
            : isPythonShape(dependency)
              ? dependency.meta.nativeQueryRevision
              : dependency.props.text,
        ]),
      ]);
      if (inferences.get(knob.id)?.key === key || inferred.get(knob.id) === key) continue;
      inferences.get(knob.id)?.controller.abort();
      const controller = new AbortController();
      inferences.set(knob.id, { key, controller });
      editor.updateShape<KnobShape>({
        id: knob.id,
        type: "knob",
        props: { inferenceStatus: "loading", inferenceError: null },
      });
      void inferKnob(editor, getData(), knob, context.sql, controller.signal, context.query.id)
        .then((props) => {
          const current = editor.getShape<KnobShape>(knob.id);
          if (disposed || controller.signal.aborted || !current || current.props.inferFromColumn === false) return;
          const query = editor.getShape<SQLTextAreaShape>(context.query.id);
          if (
            !isSQLShape(query) ||
            !isKnobQueryConnected(current, query) ||
            getKnobInferenceContext(editor, current, [query])?.sql !== context.sql
          )
            return;
          if (current.props.inferenceColumn && props.kind !== current.props.kind)
            throw new Error("This column no longer matches the knob's control type. Choose another column.");
          // Keep a user's selection if they adjusted the knob during inference.
          if ((props.kind === "numeric" || props.kind === "timestamp") && current.props.value !== knob.props.value) {
            props.value = Math.max(props.min!, Math.min(props.max!, current.props.value));
          }
          if (
            (props.kind === "category" || props.kind === "boolean") &&
            current.props.categoryValue !== knob.props.categoryValue &&
            props.options?.includes(current.props.categoryValue ?? "")
          ) {
            props.categoryValue = current.props.categoryValue;
          }
          inferred.set(knob.id, key);
          editor.updateShape<KnobShape>({
            id: knob.id,
            type: "knob",
            props: { ...props, inferenceStatus: "ready", inferenceError: null },
          });
        })
        .catch((error: unknown) => {
          const current = editor.getShape<KnobShape>(knob.id);
          if (disposed || controller.signal.aborted || !current || current.props.inferFromColumn === false) return;
          inferred.set(knob.id, key);
          editor.updateShape<KnobShape>({
            id: knob.id,
            type: "knob",
            props: {
              inferenceStatus: "error",
              inferenceError: error instanceof Error ? error.message : String(error),
            },
          });
        })
        .finally(() => {
          if (inferences.get(knob.id)?.controller === controller) inferences.delete(knob.id);
          schedule();
        });
    }
  };

  function onChange(changes: RecordsDiff<TLRecord>) {
    let relevant = false;
    for (const record of [...Object.values(changes.added), ...Object.values(changes.removed)]) {
      if (record.typeName !== "shape") continue;
      if (record.type === "knob") {
        knobsChanged = true;
        relevant = true;
      }
      if (isSQLShape(record)) {
        if (editor.getShape(record.id)) scheduleCreation(record.id);
        else {
          clearTimeout(creationTimers.get(record.id));
          creationTimers.delete(record.id);
        }
        relevant = true;
      }
      if (record.type === "data-source" || isPythonShape(record)) relevant = true;
    }
    for (const [before, after] of Object.values(changes.updated)) {
      if (before.typeName !== "shape" || after.typeName !== "shape") continue;
      if (before.type === "knob" && after.type === "knob") {
        const a = before as KnobShape;
        const b = after as KnobShape;
        if (
          a.props.name !== b.props.name ||
          a.props.value !== b.props.value ||
          a.props.kind !== b.props.kind ||
          a.props.categoryValue !== b.props.categoryValue ||
          a.props.categoryAll !== b.props.categoryAll ||
          a.props.categoryType !== b.props.categoryType ||
          a.props.temporalType !== b.props.temporalType
        ) {
          // Initial column inference can populate a slider while a canvas opens.
          // Only an actual control edit should start a local Python script.
          if (!(a.props.inferenceStatus === "loading" && b.props.inferenceStatus === "ready"))
            editedKnobs.add(b.props.name.toUpperCase());
          knobsChanged = true;
          relevant = true;
        }
        if (
          a.props.inferFromColumn !== b.props.inferFromColumn ||
          a.props.inferenceColumn !== b.props.inferenceColumn ||
          a.props.inferenceQueryId !== b.props.inferenceQueryId ||
          a.props.inferenceSourceId !== b.props.inferenceSourceId
        )
          relevant = true;
      }
      if (isSQLShape(before) !== isSQLShape(after)) {
        clearTimeout(creationTimers.get(after.id));
        creationTimers.delete(after.id);
        if (isSQLShape(after)) scheduleCreation(after.id);
        relevant = true;
      }
      if (isSQLShape(before) && isSQLShape(after)) {
        const a = before as SQLTextAreaShape;
        const b = after as SQLTextAreaShape;
        if (a.props.text !== b.props.text) {
          scheduleCreation(b.id);
          relevant = true;
        }
        if (!a.props.isRunning && b.props.isRunning) {
          clearTimeout(creationTimers.get(b.id));
          creationTimers.delete(b.id);
        }
        if (a.props.name !== b.props.name || a.props.upstreamShapeIds !== b.props.upstreamShapeIds) relevant = true;
      }
      if (isPythonShape(before) && isPythonShape(after)) {
        const a = before as PythonShape;
        const b = after as PythonShape;
        if (
          a.props.name !== b.props.name ||
          a.props.text !== b.props.text ||
          a.meta.nativeQueryRevision !== b.meta.nativeQueryRevision
        )
          relevant = true;
      }
      if (after.type === "data-source") relevant = true;
    }
    if (relevant) schedule();
  }

  function reconcile(queries: QueryNodeShape[]) {
    const rerun = knobsChanged;
    const edits = new Set(editedKnobs);
    editedKnobs.clear();
    knobsChanged = false;
    const knobs = sqlPageShapes(editor).filter((shape): shape is KnobShape => shape.type === "knob");
    const queryIds = new Set(queries.map((query) => query.id));
    inferOptions(knobs, queries.filter(isSQLShape));
    for (const id of signatures.keys()) {
      if (!queryIds.has(id)) signatures.delete(id);
    }

    return function knobInputsChanged(
      query: QueryNodeShape,
      orderedDependencies: SQLDependencyShape[],
      pythonKnobs?: KnobShape[]
    ) {
      const directKnobs = pythonKnobs ?? getSQLKnobs(editor, query.props.text);
      const directIds = new Set(directKnobs.map((knob) => knob.id));
      editor.run(
        () => {
          for (const knob of knobs) {
            const connected =
              query.props.upstreamShapeIds?.includes(knob.id) || knob.props.downstreamShapeIds?.includes(query.id);
            if (connected && !directIds.has(knob.id)) disconnectShapes(editor, knob.id, query.id);
            if (directIds.has(knob.id) && !connected) connectShapes(editor, knob.id, query.id);
          }
        },
        { history: "ignore" }
      );
      const names = [
        ...new Set([
          ...directKnobs.map((knob) => knob.props.name.toUpperCase()),
          ...[query, ...orderedDependencies].flatMap((dependency) =>
            isSQLShape(dependency) ? getKnobNames(dependency.props.text) : []
          ),
        ]),
      ].sort();
      const signature = JSON.stringify(
        names.map((name) => [
          name,
          knobs
            .filter((knob) => knob.props.name.toUpperCase() === name)
            .map((knob) => [
              knob.id,
              knob.props.kind ?? "numeric",
              knob.props.categoryType,
              knob.props.categoryAll,
              knob.props.temporalType,
              knob.props.kind === "category" || knob.props.kind === "boolean" || knob.props.kind === "text"
                ? knob.props.categoryValue
                : knob.props.value,
            ]),
        ])
      );
      const previous = signatures.get(query.id);
      signatures.set(query.id, signature);
      if (isPythonShape(query) && !names.some((name) => edits.has(name))) return false;
      return rerun && previous !== undefined && previous !== signature;
    };
  }

  function waitingForKnobs(query: QueryNodeShape, dependencies: SQLDependencyShape[]) {
    return [query, ...dependencies].some(
      (dependency) =>
        creationTimers.has(dependency.id) ||
        (isSQLShape(dependency) &&
          getSQLKnobs(editor, dependency.props.text).some((knob) => knob.props.inferenceStatus === "loading"))
    );
  }

  const refreshInference = (event: Event) => {
    const id = (event as CustomEvent<{ shapeId?: TLShapeId }>).detail?.shapeId;
    for (const [knobId, request] of inferences) {
      if (!id || id === knobId) {
        request.controller.abort();
        inferences.delete(knobId);
      }
    }
    if (id) inferred.delete(id);
    else inferred.clear();
    schedule();
  };
  window.addEventListener("kavla:infer-knob", refreshInference);
  window.addEventListener("kavla:uploads-changed", refreshInference);
  window.addEventListener("kavla:backend-reset", refreshInference);
  function dispose() {
    disposed = true;
    for (const creationTimer of creationTimers.values()) clearTimeout(creationTimer);
    window.removeEventListener("kavla:infer-knob", refreshInference);
    window.removeEventListener("kavla:uploads-changed", refreshInference);
    window.removeEventListener("kavla:backend-reset", refreshInference);
    for (const request of inferences.values()) request.controller.abort();
  }

  return {
    onChange,
    reconcile,
    waitingForKnobs,
    dispose,
    hasPendingChanges: () => knobsChanged,
    hasEdits: () => editedKnobs.size > 0,
  };
}
