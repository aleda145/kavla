import { useEffect, useRef } from "react";
import { useEditor, useValue, type TLShapeId } from "tldraw";
import { useData } from "../client/useLocalServer";
import { prepareChartChain } from "../Chart/native/source";
import { createChartSelectionRuntime } from "../Chart/native/ChartSelectionRuntime";
import { useVisualizationSession } from "../Chart/native/VisualizationProvider";
import { createKnobRuntime } from "../Knob/KnobRuntime";
import { isBizMode } from "../client/canvas/bizMode";
import { executeSQLShape } from "./executeSQLShape";
import type { SQLTextAreaShape } from "./sql-text-area-types";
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Map<TLShapeId, "knob" | "area">();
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
      const queries = sqlPageShapes(editor).filter(
        (shape): shape is SQLTextAreaShape => shape.type === "sql-text-area"
      );
      const queryIds = new Set(queries.map((query) => query.id));
      for (const [id, controller] of running) {
        if (!queryIds.has(id)) controller.abort();
      }
      // Rewiring a chart can change inherited knobs. A drag on its own cannot.
      const knobInputsChanged = refreshInputs ? knobs.reconcile(queries) : undefined;
      refreshInputs = false;
      const chartInputsChanged = charts.reconcile(queries);
      const plans = new Map<TLShapeId, ReturnType<typeof getOrderedDependenciesForSQL>>();
      for (const query of queries) {
        const plan = getOrderedDependenciesForSQL(editor, query.props.text, query.id);
        // One entry per query, even when both inputs change in the same batch.
        if (knobInputsChanged?.(query, plan.orderedDependencies)) pending.set(query.id, "knob");
        else if (chartInputsChanged(query.id, plan.areaInputs)) pending.set(query.id, "area");
        if (pending.has(query.id)) plans.set(query.id, plan);
      }
      return plans;
    }

    function flush() {
      timer = undefined;
      if (disposed || editor.isDisposed) return;
      const plans = reconcile();
      // Take the whole batch before dispatch so canvas order doesn't affect which charts are waiting.
      const scheduled = new Set(pending.keys());
      for (const [id, input] of pending) {
        const query = editor.getShape<SQLTextAreaShape>(id);
        const plan = plans.get(id);
        if (!plan || !query || query.type !== "sql-text-area") {
          pending.delete(id);
          continue;
        }
        // Finish the current run, then execute with the latest input.
        if (query.props.isRunning || running.has(id)) continue;
        const { orderedDependencies: dependencies, areaInputs } = plan;
        if ((input === "area" && !areaInputs.length) || charts.waitingForPlot(id, areaInputs, scheduled)) {
          pending.delete(id);
          continue;
        }
        if (isBizMode(editor, id) && hasBigQueryDependency(dependencies)) {
          pending.delete(id);
          continue;
        }
        if (knobs.waitingForKnobs(query, dependencies)) continue;
        pending.delete(id);
        const controller = new AbortController();
        running.set(id, controller);
        if (input === "area" && !knobs.hasPendingChanges()) {
          try {
            prepareChartChain(editor, vizRef.current, query, plans, controller.signal);
          } catch (error) {
            // A draft or broken dependency still needs its normal query error.
            console.warn("Could not prepare linked charts.", error);
          }
        }
        const history = input === "area" ? "ignore" : undefined;
        void executeSQLShape(editor, dataRef.current, id, query.props.text, controller.signal, {
          createMissingKnobs: false,
          chartSession: input === "area" ? vizRef.current : undefined,
          history,
        })
          .catch((error: unknown) => {
            if (disposed || controller.signal.aborted || !editor.getShape(id)) return;
            editor.run(
              () =>
                editor.updateShape<SQLTextAreaShape>({
                  id,
                  type: "sql-text-area",
                  props: { error: error instanceof Error ? error.message : String(error), isDirty: true },
                }),
              { history }
            );
          })
          .finally(() => {
            running.delete(id);
            if (pending.get(id) === "area") schedule(0);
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
        if (selectionChanged) schedule(0);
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
