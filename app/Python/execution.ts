import { atom, type Editor, type TLShape, type TLShapeId } from "tldraw";
import { backendRequest, backendRevision, withBackendActivity } from "../client/backendCompute";
import { setQueryFirstPage } from "../client/localServer/queryFirstPage";
import { prepareRemoteQuery } from "../client/queryEstimate";
import { pythonKnob } from "./knobs";
import { getSQLKnobs } from "../Knob/knobSQL";
import type { KnobShape } from "../Knob/knob-types";
import { pythonRegistry } from "../hooks/useSchemaRegistry";
import { pythonChartInputs } from "./references";
import { chartRowsSQL, type ChartRowsRelation } from "../SQLTextArea/selected-area";
import type { ChartShape } from "../Chart/chart-shape-types";
import type { DataSourceShape } from "../DataSource/data-source-types";
import { clearRestoredRemoteQueryMetadata, supportsChartSelections } from "../SQLTextArea/restoreRemoteQueryView";
import { ensureResultTable } from "../QueryNode/resultShapes";
import { getOrderedDependenciesForSQL, type SQLDependencyShape } from "../SQLTextArea/sqlDependencies";
import { sqlPageShapes } from "../SQLTextArea/sqlPageShapes";
import { buildRemoteSQLFromDag, walkSQLDag } from "../SQLTextArea/walkSQLDag";
import { quoteIdentifier } from "../src/duckdb/sql";
import { setShapeUpstreamConnections } from "../util/shapeConnections";
import { pythonSnapshots, setPythonSnapshot, type VariablePreview } from "./previews";
import { autoFormatPython } from "./formatPython";
import { hasPythonInput, pythonExports, pythonWithoutTable, type PythonExport, type PythonShape } from "./types";
import { isPythonShape, isSQLShape, isQueryNode, resultLanguage } from "../QueryNode/types";

export interface PythonConfig {
  version: string;
  requirements: string[];
  lock?: string;
}

interface Analysis {
  dependencies: string[];
  liveVersions?: string[];
  environment: string;
  error?: string;
  line?: number;
}

interface PythonResult {
  table?: string;
  exports?: PythonExport[];
  previews?: VariablePreview[];
  version: string;
  schema: { name: string; type: string }[] | null;
  rowCount: number;
  output?: string;
  traceback?: string;
  error?: string;
  line?: number;
}

export async function pythonRequest<T>(
  path: string,
  method: "GET" | "POST" | "PUT",
  signal: AbortSignal,
  body?: unknown
) {
  return withBackendActivity(async () => {
    const response = await backendRequest(`/api/session/python${path}`, {
      method,
      signal,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return (await response.json()) as T;
  }, "python");
}

// Keep process handles and console text out of both the document and its undo history.
const runs = new WeakMap<Editor, Map<TLShapeId, AbortController>>();
const consoles = new WeakMap<Editor, Map<TLShapeId, ReturnType<typeof createConsole>>>();
function createConsole() {
  return atom("Python console", { output: "", line: 0 });
}

export function pythonConsole(editor: Editor, id: TLShapeId) {
  let page = consoles.get(editor);
  if (!page) consoles.set(editor, (page = new Map()));
  let console = page.get(id);
  if (!console) page.set(id, (console = createConsole()));
  return console;
}

export function stopPython(editor: Editor, id: TLShapeId) {
  runs.get(editor)?.get(id)?.abort();
}

function isTable(shape: TLShape): shape is SQLDependencyShape {
  return isQueryNode(shape) || shape.type === "data-source";
}

function pageInputs(editor: Editor, id: TLShapeId, includeChartRows = true) {
  type PageInput = {
    shape: SQLDependencyShape | KnobShape | ChartShape;
    variable: boolean;
    row?: ChartRowsRelation;
  };
  const sources = new Map<string, PageInput | null>();
  function add(name: string, shape: SQLDependencyShape | KnobShape, variable: boolean) {
    // A conflicting name can appear after a paste or a tab switch.
    sources.set(name, sources.has(name) ? null : { shape, variable });
  }
  for (const shape of sqlPageShapes(editor)) {
    if (shape.type === "knob") {
      const knob = shape as KnobShape;
      add(knob.props.name, knob, false);
      continue;
    }
    if (!isTable(shape)) continue;
    if (shape.id === id) continue;
    if (!isPythonShape(shape) || !pythonWithoutTable(shape)) add(shape.props.name, shape, false);
    if (isPythonShape(shape)) {
      for (const value of pythonExports(shape) ?? []) add(value.name, shape, true);
    }
  }
  // Chart aliases are inputs, but they do not reserve names for published outputs.
  if (!includeChartRows) return sources;
  // As in SQL, real tables take priority over generated chart names.
  for (const [name, { chartId, row }] of pythonChartInputs(pythonRegistry(editor).get(), id)) {
    const chart = editor.getShape<ChartShape>(chartId as TLShapeId);
    if (chart?.type === "chart-shape" && !sources.has(name)) sources.set(name, { shape: chart, row, variable: false });
  }
  return sources;
}

function prepareInputs(editor: Editor, id: TLShapeId, names: string[]) {
  const sources = pageInputs(editor, id);
  const inputIds = new Set<TLShapeId>();
  const direct = new Set<TLShapeId>();
  const revisions = new Map<TLShapeId, string>();
  const variables: Record<string, { id: TLShapeId; owner: string; version: string }> = Object.create(null);
  const knobs: Record<string, ReturnType<typeof pythonKnob>> = Object.create(null);
  const chartInputs: (ChartRowsRelation & { chartId: TLShapeId })[] = [];
  const inputs = [];

  function track(dependency: SQLDependencyShape, name: string) {
    if (
      dependency.id === id ||
      (isPythonShape(dependency) &&
        Array.isArray(dependency.meta.pythonInputIds) &&
        dependency.meta.pythonInputIds.includes(id))
    )
      throw new Error(`Dependency cycle through "${name}". A Python node cannot read its own output.`);
    inputIds.add(dependency.id);
    if (typeof dependency.meta.nativeQueryRevision === "string")
      revisions.set(dependency.id, dependency.meta.nativeQueryRevision);
    if (isPythonShape(dependency) && Array.isArray(dependency.meta.pythonInputIds)) {
      for (const ancestor of dependency.meta.pythonInputIds)
        if (typeof ancestor === "string") inputIds.add(ancestor as TLShapeId);
    }
    if (isSQLShape(dependency)) {
      for (const knob of getSQLKnobs(editor, dependency.props.text)) inputIds.add(knob.id);
    }
  }

  for (const name of names) {
    const source = sources.get(name);
    if (source === null) throw new Error(`Multiple nodes publish "${name}". Rename one of them first.`);
    if (!source) throw new Error(`Input "${name}" was renamed or removed. Check the Python code.`);
    direct.add(source.shape.id);
    if (source.shape.type === "knob") {
      inputIds.add(source.shape.id);
      knobs[name] = pythonKnob(source.shape);
      if (knobs[name].value === undefined) throw new Error(`Choose a value for knob ${name}.`);
      continue;
    }
    if (source.variable && isPythonShape(source.shape)) {
      const owner = source.shape;
      track(owner, name);
      const version = owner.meta.pythonExportVersion;
      const { isRunning, isDirty, stale, error } = owner.props;
      if (isRunning) throw new Error(`Python node "${owner.props.name}" is running. Wait for it to finish.`);
      if (isDirty || stale || error || !owner.meta.nativeQueryRevision || typeof version !== "string")
        throw new Error(`Run Python node "${owner.props.name}" to refresh "${name}" first.`);
      variables[name] = { id: owner.id, owner: owner.props.name, version };
      continue;
    }
    // SQL stretches stay as CTEs. A returned DataFrame is a materialized leaf.
    let tableName = name;
    let selectedRows: string | undefined;
    if (source.shape.type === "chart-shape" && source.row) {
      const chart = source.shape;
      const upstream = chart.props.sourceShapeId && editor.getShape(chart.props.sourceShapeId as TLShapeId);
      if (!upstream || !isQueryNode(upstream)) throw new Error(`Connect the chart for "${name}" to a query.`);
      if (upstream.id === id) throw new Error("A Python node cannot read its own chart selection.");
      inputIds.add(chart.id);
      chartInputs.push({ ...source.row, chartId: chart.id });
      tableName = upstream.props.name;
      selectedRows = chartRowsSQL(editor, chart, upstream)(source.row);
    }
    const text = `SELECT * FROM ${quoteIdentifier(tableName)}`;
    const { orderedDependencies, areaInputs } = getOrderedDependenciesForSQL(editor, text);
    for (const dependency of orderedDependencies) track(dependency, name);
    for (const area of areaInputs) if (area.chart) inputIds.add(area.chart.id);
    const dag = walkSQLDag(editor, text);
    if (!dag.ok) throw new Error(`Input "${name}": ${dag.error.message}`);
    const { sourceName, sourceType, sourceNativePreview } = dag.plan.executionState;
    const sql = buildRemoteSQLFromDag(selectedRows ?? text, dag.plan.orderedDependencies, editor);
    if (selectedRows && !supportsChartSelections(sql, dag.plan.orderedDependencies))
      throw new Error(`The chart for "${name}" does not support selections on this source.`);
    inputs.push({
      name,
      sourceName,
      ...prepareRemoteQuery({ sql, sourceName, sourceType, sourceNative: sourceNativePreview }),
    });
  }
  return {
    inputs,
    variables,
    knobs,
    chartInputs,
    direct: [...direct],
    inputIds: [...inputIds],
    revisions: [...revisions],
  };
}

// SQL is expanded inline, while Python must publish a current snapshot first.
// Re-read each producer after earlier runs, since branches can share ancestors.
export async function refreshPythonInputs(
  editor: Editor,
  dependencies: SQLDependencyShape[],
  signal: AbortSignal,
  restore = new Set<TLShapeId>()
) {
  for (const dependency of dependencies) {
    if (!isPythonShape(dependency)) continue;
    signal.throwIfAborted();
    const node = editor.getShape(dependency.id);
    if (!isPythonShape(node)) throw new Error("A Python input changed during the run.");
    const { name, isRunning, isDirty, stale, error } = node.props;
    if (isRunning) throw new Error(`Python input "${name}" is already running. Check for a dependency cycle.`);
    const missingExports =
      restore.has(node.id) && node.meta.pythonExportVersion === dependency.meta.pythonExportVersion;
    if (!isDirty && !stale && !error && node.meta.nativeQueryRevision && !missingExports) continue;
    await runPython(editor, node.id, signal);
    signal.throwIfAborted();
    const latest = editor.getShape(node.id);
    if (
      !isPythonShape(latest) ||
      latest.props.error ||
      latest.props.stale ||
      latest.props.isDirty ||
      !latest.meta.nativeQueryRevision
    )
      throw new Error(
        `Could not refresh Python input "${name}". ${(isPythonShape(latest) && latest.props.error) || "Check the upstream node."}`
      );
  }
}

export async function runPython(editor: Editor, id: TLShapeId, parentSignal?: AbortSignal, scheduled = false) {
  const shape = editor.getShape<PythonShape>(id);
  if (!isPythonShape(shape) || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id) || shape.props.isRunning)
    return;
  let active = runs.get(editor);
  if (!active) runs.set(editor, (active = new Map()));
  if (active.has(id)) return;
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
  active.set(id, controller);
  const revision = backendRevision.get();
  const started = Date.now();
  const { name, text } = shape.props;
  const output = pythonConsole(editor, id);
  const current = () => {
    if (editor.isDisposed || revision !== backendRevision.get() || active.get(id) !== controller) return;
    const node = editor.getShape(id);
    return isPythonShape(node) ? node : undefined;
  };
  const update = (props: Partial<PythonShape["props"]>, meta?: PythonShape["meta"]) => {
    if (current())
      editor.run(
        () => {
          editor.updateShape<PythonShape>({ id, type: "query-node", props, ...(meta ? { meta } : {}) });
        },
        { history: "ignore" }
      );
  };
  update({ isRunning: true, queryStartTime: started, runnerName: "Preparing Python", error: null });
  output.set({ output: "", line: 0 });
  try {
    if (!text.trim()) throw new Error("Write some Python first. Use return to share a DataFrame or variable.");
    const code = await autoFormatPython(editor, id, text, signal);
    signal.throwIfAborted();
    const draft = current();
    if (!draft || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id)) return;
    if (draft.props.text !== text || draft.props.name !== name) throw new Error("This node changed. Run it again.");
    if (code !== text) {
      editor.markHistoryStoppingPoint("Format Python");
      editor.updateShape<PythonShape>({ id, type: "query-node", props: { text: code } });
    }
    const names = [...pageInputs(editor, id).keys()];
    const analysis = await pythonRequest<Analysis>("/analyze", "POST", signal, { shapeId: id, code, names });
    signal.throwIfAborted();
    if (analysis.error) {
      output.set({ output: "", line: analysis.line ?? 0 });
      throw new Error(analysis.error);
    }
    const analyzed = current();
    if (!analyzed || analyzed.props.text !== code || analyzed.props.name !== name)
      throw new Error("This node changed. Run it again.");
    // Scheduled batches already ran affected producers. A clean variable
    // producer can still need restoring after the kernel's idle timeout.
    const sources = pageInputs(editor, id);
    const restore = new Set<TLShapeId>();
    const dependencies = analysis.dependencies.flatMap((name): SQLDependencyShape[] => {
      const source = sources.get(name);
      const shape = source?.shape;
      const input =
        shape?.type === "chart-shape" && shape.props.sourceShapeId
          ? editor.getShape(shape.props.sourceShapeId as TLShapeId)
          : shape;
      if (isPythonShape(input)) {
        const version = input.meta.pythonExportVersion;
        if (
          source?.variable &&
          (typeof version !== "string" || (analysis.liveVersions && !analysis.liveVersions.includes(version)))
        ) {
          restore.add(input.id);
        }
        if (scheduled && (!restore.has(input.id) || input.props.error || input.props.stale || input.props.isDirty))
          return [];
        return [input];
      }
      if (!scheduled && isSQLShape(input))
        return getOrderedDependenciesForSQL(editor, input.props.text, input.id).orderedDependencies;
      return [];
    });
    await refreshPythonInputs(editor, dependencies, signal, restore);
    signal.throwIfAborted();
    const before = current();
    if (!before) return;
    if (before.props.text !== code || before.props.name !== name) throw new Error("This node changed. Run it again.");
    const plan = prepareInputs(editor, id, analysis.dependencies);
    setShapeUpstreamConnections(editor, id, plan.direct);
    update({ runnerName: "Python" });
    const result = await pythonRequest<PythonResult>("/run", "POST", signal, {
      shapeId: id,
      name,
      code,
      inputs: plan.inputs,
      variables: plan.variables,
      knobs: plan.knobs,
      occupied: [...pageInputs(editor, id, false).keys()],
      environment: analysis.environment,
    });
    signal.throwIfAborted();
    const latest = current();
    if (!latest) return;
    output.set({ output: [result.output, result.traceback].filter(Boolean).join("\n"), line: result.line ?? 0 });
    if (result.error) throw new Error(result.error);
    // Two queued runs may have sent the same list of available names.
    // Recheck synchronously before publishing either kind of output to the page.
    const occupied = pageInputs(editor, id, false);
    const conflict = result.exports?.find((value) => occupied.has(value.name))?.name;
    if (conflict || (result.table && occupied.has(latest.props.name)))
      throw new Error(`Another node just published "${conflict ?? latest.props.name}". Choose another name and rerun.`);
    const changed = latest.props.text !== code || latest.props.name !== name;
    let stale = changed;
    try {
      stale ||= JSON.stringify(plan) !== JSON.stringify(prepareInputs(editor, id, analysis.dependencies));
    } catch {
      // An input may have disappeared while its exported data was in Python.
      stale = true;
    }
    // A previous SQL run on this same node can still own the streaming preview.
    setQueryFirstPage(id);
    clearRestoredRemoteQueryMetadata(id);
    update(
      {
        stale,
        isDirty: changed,
        outputSchema: result.table ? result.schema : null,
        columnStats: null,
        lastRunStats: { executionTime: Date.now() - started, rowCount: result.rowCount, runnerName: "Python" },
      },
      {
        ...latest.meta,
        nativeQueryRevision: result.table ?? result.version,
        lastQueryResult: null,
        pythonInputIds: plan.inputIds,
        pythonChartInputs: plan.chartInputs,
        pythonExports: result.exports ?? [],
        pythonExportVersion: result.exports?.length ? result.version : null,
      }
    );
    if (result.previews?.length && !stale) {
      setPythonSnapshot(editor, id, { revision: result.table ?? result.version, previews: result.previews });
    } else setPythonSnapshot(editor, id);
    if (result.table) ensureResultTable(editor, id);
  } catch (error) {
    update({
      stale: !!shape.props.lastRunStats,
      error: signal.aborted ? null : error instanceof Error ? error.message : String(error),
    });
  } finally {
    update({ isRunning: false, runnerName: null, queryStartTime: null });
    if (active.get(id) === controller) active.delete(id);
  }
}

function inputChanged(before: TLShape, after: TLShape) {
  if (isQueryNode(before) && isQueryNode(after))
    return (
      before.props.language !== after.props.language ||
      before.props.text !== after.props.text ||
      before.props.name !== after.props.name ||
      before.meta.nativeQueryRevision !== after.meta.nativeQueryRevision ||
      (isPythonShape(after) && !before.props.stale && after.props.stale)
    );
  if (before.type === "data-source" && after.type === "data-source") {
    const a = (before as DataSourceShape).props,
      b = (after as DataSourceShape).props;
    return (
      a.name !== b.name ||
      a.remoteTableRef !== b.remoteTableRef ||
      a.samplePercent !== b.samplePercent ||
      a.sourceName !== b.sourceName ||
      a.sourceType !== b.sourceType
    );
  }
  if (before.type === "knob" && after.type === "knob") {
    const a = (before as KnobShape).props,
      b = (after as KnobShape).props;
    return (
      a.name !== b.name ||
      a.value !== b.value ||
      a.kind !== b.kind ||
      a.temporalType !== b.temporalType ||
      a.categoryType !== b.categoryType ||
      a.categoryValue !== b.categoryValue ||
      a.categoryAll !== b.categoryAll
    );
  }
  if (before.type === "chart-shape" && after.type === "chart-shape") {
    const a = (before as ChartShape).props,
      b = (after as ChartShape).props;
    return (
      a.sourceShapeId !== b.sourceShapeId ||
      a.limit !== b.limit ||
      a.name !== b.name ||
      before.meta.nativeSelection !== after.meta.nativeSelection
    );
  }
  return false;
}

export function invalidatePython(editor: Editor, dependency?: TLShapeId) {
  const shapes = dependency
    ? sqlPageShapes(editor)
    : editor.store.allRecords().filter((record) => record.typeName === "shape");
  for (const shape of shapes) {
    if (!dependency && isSQLShape(shape) && hasPythonInput(shape)) {
      editor.updateShape({ id: shape.id, type: shape.type, props: { stale: true } });
    }
    if (!isPythonShape(shape) || shape.id === dependency) continue;
    const python = shape as PythonShape;
    if (python.props.stale || !python.props.lastRunStats) continue;
    if (dependency && !(Array.isArray(shape.meta.pythonInputIds) && shape.meta.pythonInputIds.includes(dependency)))
      continue;
    editor.updateShape<PythonShape>({ id: shape.id, type: "query-node", props: { stale: true } });
  }
}

export function registerPythonLifecycle(editor: Editor) {
  const abort = () => {
    runs.get(editor)?.forEach((controller) => controller.abort());
    runs.get(editor)?.clear();
    pythonSnapshots(editor).set(new Map());
    consoles.get(editor)?.forEach((output) => output.set({ output: "", line: 0 }));
  };
  const reset = () => {
    abort();
    editor.run(
      () => {
        for (const shape of editor.store.allRecords()) {
          if (shape.typeName !== "shape" || !isQueryNode(shape)) continue;
          if (isPythonShape(shape) || resultLanguage(shape) === "python") {
            editor.updateShape({
              id: shape.id,
              type: shape.type,
              meta: { nativeQueryRevision: null, pythonExportVersion: null },
              props: { stale: !!shape.props.lastRunStats, isRunning: false, queryStartTime: null, runnerName: null },
            });
          } else if (hasPythonInput(shape)) {
            editor.updateShape({ id: shape.id, type: shape.type, props: { stale: true } });
          }
        }
      },
      { history: "ignore" }
    );
  };
  window.addEventListener("kavla:backend-reset", reset);
  const invalidate = (shape: TLShape) => {
    invalidatePython(editor, shape.id);
    if (!isPythonShape(shape)) return;
    for (const query of sqlPageShapes(editor)) {
      if (!isSQLShape(query) || query.props.stale) continue;
      if (hasPythonInput(query, shape.id))
        editor.updateShape({ id: query.id, type: query.type, props: { stale: true } });
    }
  };
  // A name on a different page can resolve to an unrelated table.
  const pageChanged = editor.sideEffects.registerAfterChangeHandler("instance", (before, after) => {
    if (before.currentPageId !== after.currentPageId) runs.get(editor)?.forEach((controller) => controller.abort());
  });
  const changed = editor.sideEffects.registerAfterChangeHandler("shape", (before, after) => {
    if (inputChanged(before, after)) invalidate(before);
  });
  const deleted = editor.sideEffects.registerAfterDeleteHandler("shape", (shape) => {
    if (isQueryNode(shape)) {
      stopPython(editor, shape.id);
      runs.get(editor)?.delete(shape.id);
      setPythonSnapshot(editor, shape.id);
      consoles.get(editor)?.delete(shape.id);
    }
    if (isTable(shape) || shape.type === "knob" || shape.type === "chart-shape") invalidate(shape);
  });
  return () => {
    window.removeEventListener("kavla:backend-reset", reset);
    pageChanged();
    changed();
    deleted();
    abort();
  };
}
