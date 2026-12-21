import { runPython } from "../Python/execution";
import { pythonDependencyPlan } from "../Python/dependencies";
import { isSQLShape, isPythonShape, isQueryNode, type QueryNodeShape } from "../QueryNode/types.ts";
import { useEffect, useRef } from "react";
import { useEditor, useValue, type TLShapeId } from "tldraw";
import { useData } from "../client/useLocalServer";
import { createChartSelectionRuntime } from "../Chart/native/ChartSelectionRuntime";
import { useVisualizationSession } from "../Chart/native/VisualizationProvider";
import { createKnobRuntime } from "../Knob/KnobRuntime";
import { isBizMode } from "../client/canvas/bizMode";
import { executeSQLShape } from "./executeSQLShape";
import { getOrderedDependenciesForSQL, hasBigQueryDependency } from "./sqlDependencies";
import { sqlPageShapes } from "./sqlPageShapes";

// Mounted at canvas level: queries keep reacting even when their shapes are offscreen.
export function QueryScheduler() {
  const editor = useEditor();
  const data = useData();
  const dataRef = useRef(data);
  dataRef.current = data;
  const viz = useVisualizationSession();
  const vizRef = useRef(viz);
  vizRef.current = viz;
  const pageId = useValue("Query scheduler page", () => editor.getCurrentPageId(), [editor]);
  const readonly = useValue("Query scheduler readonly", () => editor.getInstanceState().isReadonly, [editor]);

  useEffect(() => {
    if (readonly) return;
    let disposed = false;
    let refreshInputs = true;
    let selectionEdited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Map<TLShapeId, "knob" | "area" | "python">();
    const running = new Map<TLShapeId, AbortController>();
    const knobs = createKnobRuntime(editor, () => dataRef.current, scheduleRefresh);
    const charts = createChartSelectionRuntime(editor, pageId);

    function scheduleRefresh(delay?: number) {
      refreshInputs = true;
      schedule(delay);
    }

    function schedule(delay = 80) {
      if (disposed) return;
      // Allow a selection to advance a retry timer. Keep an active knob
      // batch together so a shared query runs once with both inputs.
      if (timer !== undefined && (delay > 0 || knobs.hasPendingChanges())) return;
      clearTimeout(timer);
      timer = setTimeout(flush, delay);
    }

    function reconcile() {
      const queries = sqlPageShapes(editor).filter(isQueryNode);
      const queryIds = new Set(queries.map((query) => query.id));
      for (const [id, controller] of running) {
        if (!queryIds.has(id)) controller.abort();
      }
      // Rewiring a chart can change inherited knobs. A drag on its own cannot.
      const knobEdited = knobs.hasEdits();
      const knobInputsChanged = refreshInputs ? knobs.reconcile(queries) : undefined;
      refreshInputs = false;
      const chartInputsChanged = charts.reconcile(queries.filter(isSQLShape));
      const plans = new Map<
        TLShapeId,
        ReturnType<typeof getOrderedDependenciesForSQL> | ReturnType<typeof pythonDependencyPlan>
      >();
      const changed = new Set<TLShapeId>();
      for (const query of queries) {
        const plan = isPythonShape(query)
          ? pythonDependencyPlan(editor, query)
          : getOrderedDependenciesForSQL(editor, query.props.text, query.id);
        plans.set(query.id, plan);
        // One entry per query, even when both inputs change in the same batch.
        const direct = "pythonKnobs" in plan ? plan.pythonKnobs : undefined;
        if (knobInputsChanged?.(query, plan.orderedDependencies, direct)) {
          pending.set(query.id, "knob");
          if (knobEdited) changed.add(query.id);
        } else if (chartInputsChanged(query.id, plan.areaInputs) && (isSQLShape(query) || selectionEdited)) {
          pending.set(query.id, "area");
          if (selectionEdited) changed.add(query.id);
        }
      }
      selectionEdited = false;
      // SQL plans already include nested SQL. Follow each materialized Python
      // output across the remaining boundaries, including shared variables.
      const consumers = new Map<TLShapeId, TLShapeId[]>();
      for (const [id, plan] of plans) {
        for (const input of plan.orderedDependencies) {
          if (!isPythonShape(input)) continue;
          const ids = consumers.get(input.id) ?? [];
          ids.push(id);
          consumers.set(input.id, ids);
        }
      }
      for (const id of changed) {
        for (const child of consumers.get(id) ?? []) {
          if (!pending.has(child)) pending.set(child, "python");
          changed.add(child);
        }
      }
      // A branch may also need another Python result lost on document close.
      // Add these prerequisites once per edit, never retry a failed batch.
      for (const id of changed) {
        for (const source of plans.get(id)?.orderedDependencies ?? []) {
          if (!isPythonShape(source) || source.props.isRunning || pending.has(source.id)) continue;
          if (!source.meta.nativeQueryRevision || source.props.stale || source.props.isDirty) {
            pending.set(source.id, "python");
            changed.add(source.id);
          }
        }
      }
      return { plans, consumers };
    }

    function flush() {
      timer = undefined;
      if (disposed || editor.isDisposed) return;
      const { plans, consumers } = reconcile();
      // Take the whole batch before dispatch so canvas order doesn't affect which charts are waiting.
      const scheduled = new Set(pending.keys());
      // When a chart is about to replot, its next selection update queues
      // the entire branch. Defer consumers too, so they cannot read the old
      // Python table while the new drawing coordinates are still pending.
      const awaitingPlot = new Set<TLShapeId>();
      for (const id of scheduled) {
        const plan = plans.get(id);
        if (plan && charts.waitingForPlot(id, plan.areaInputs, scheduled)) awaitingPlot.add(id);
      }
      for (const id of awaitingPlot) {
        pending.delete(id);
        for (const child of consumers.get(id) ?? []) awaitingPlot.add(child);
      }
      for (const [id, input] of pending) {
        const query = editor.getShape<QueryNodeShape>(id);
        const plan = plans.get(id);
        if (!plan || !isQueryNode(query) || (isPythonShape(query) && editor.isShapeOrAncestorLocked(id))) {
          pending.delete(id);
          continue;
        }
        // Finish the current run, then execute with the latest input.
        if (query.props.isRunning || running.has(id)) continue;
        const { orderedDependencies: dependencies, areaInputs } = plan;
        if (input === "area" && !areaInputs.length) {
          pending.delete(id);
          continue;
        }
        if (isSQLShape(query) && isBizMode(editor, id) && hasBigQueryDependency(dependencies)) {
          pending.delete(id);
          continue;
        }
        if (knobs.waitingForKnobs(query, dependencies)) continue;
        if ("pythonKnobs" in plan && plan.pythonKnobs.some((knob) => knob.props.inferenceStatus === "loading"))
          continue;
        const waiting = dependencies.filter(
          (dep) =>
            isQueryNode(dep) &&
            (isPythonShape(dep) || isPythonShape(query)) &&
            (scheduled.has(dep.id) || running.has(dep.id) || dep.props.isRunning)
        );
        if (waiting.length) {
          const seen = new Set<TLShapeId>();
          const reachesQuery = (source: TLShapeId): boolean => {
            if (source === id) return true;
            if (seen.has(source)) return false;
            seen.add(source);
            return plans.get(source)?.orderedDependencies.some((dep) => reachesQuery(dep.id)) ?? false;
          };
          if (waiting.some((dep) => reachesQuery(dep.id))) {
            pending.delete(id);
            editor.updateShape({ id, type: query.type, props: { error: "Dependency cycle between queries." } });
          }
          continue;
        }
        pending.delete(id);
        const controller = new AbortController();
        running.set(id, controller);
        const history = input === "area" ? "ignore" : undefined;
        const run = isPythonShape(query)
          ? runPython(editor, id, controller.signal, true)
          : executeSQLShape(editor, dataRef.current, id, query.props.text, controller.signal, {
              createMissingKnobs: false,
              chartSession: input === "area" ? vizRef.current : undefined,
              history,
            });
        void run
          .catch((error: unknown) => {
            if (disposed || controller.signal.aborted || !isQueryNode(editor.getShape(id))) return;
            editor.run(
              () =>
                editor.updateShape<QueryNodeShape>({
                  id,
                  type: "query-node",
                  props: { error: error instanceof Error ? error.message : String(error), isDirty: true },
                }),
              { history }
            );
          })
          .finally(() => {
            running.delete(id);
            if (pending.get(id) === "area" || (pending.size && isPythonShape(query))) schedule(0);
            else if (pending.size) schedule();
          });
      }
      if (pending.size) schedule();
    }

    reconcile();
    const unlisten = editor.store.listen(
      ({ changes }) => {
        knobs.onChange(changes);
        const { linksChanged, selectionChanged } = charts.onChange(changes);
        if (linksChanged) scheduleRefresh();
        if (selectionChanged) {
          selectionEdited = true;
          schedule(0);
        }
      },
      { scope: "document" }
    );
    if (pending.size) schedule();
    return () => {
      disposed = true;
      clearTimeout(timer);
      unlisten();
      knobs.dispose();
      for (const controller of running.values()) controller.abort();
    };
  }, [editor, pageId, readonly]);
  return null;
}
