import { useEffect } from "react";
import { atom, react, unsafe__withoutCapture, useEditor, type Editor, type TLShapeId } from "tldraw";
import { backendRevision } from "../client/backendCompute";
import type { LocalServerContextType } from "../client/localServer/types";
import { useData } from "../client/useLocalServer";
import { executeSQLShape } from "../SQLTextArea/executeSQLShape";
import { invalidateRemoteColumnStats } from "../SQLTextArea/remote-column-stats";
import { getOrderedDependenciesForSQL } from "../SQLTextArea/sqlDependencies";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import type { DataSourceShape } from "./data-source-types";
import { getRemoteSourceMetadata, readSourceMetadata } from "./remote-source-metadata";
import { loadSampleRowCount } from "./sample-row-count";

type RefreshStatus = {
  nextAt: number | null;
  lastSuccess: number | null;
  running: boolean;
  error: string | null;
};

type RefreshQueries = Map<TLShapeId, ReturnType<typeof executeSQLShape>>;

async function refreshSource(
  editor: Editor,
  data: LocalServerContextType,
  source: DataSourceShape,
  signal: AbortSignal,
  activeQueries: RefreshQueries
) {
  const remote = getRemoteSourceMetadata(source);
  if (!remote) throw new Error("Choose a table to refresh.");
  const { metadata, rowCount } = await readSourceMetadata(data, remote.remoteTableRef, signal);
  signal.throwIfAborted();
  const current = editor.getShape<DataSourceShape>(source.id);
  if (!current || current.props.remoteTableRef !== source.props.remoteTableRef) return;

  const columnNames = new Set([...(current.props.metadata ?? []), ...metadata].map((column) => column.name));
  for (const name of columnNames) {
    invalidateRemoteColumnStats(remote.sourceName, remote.remoteTableRef, name);
  }
  const previous = current.props.metadata;
  const schemaChanged =
    !previous ||
    previous.length !== metadata.length ||
    metadata.some((column, i) => column.name !== previous[i].name || column.type !== previous[i].type);
  if (schemaChanged || rowCount !== current.props.rowCount || current.props.columnStats || current.props.error) {
    editor.run(
      () => {
        editor.updateShape<DataSourceShape>({
          id: source.id,
          type: "data-source",
          props: { metadata, rowCount, columnStats: null, error: null },
        });
      },
      { history: "ignore" }
    );
  }

  const failures: string[] = [];
  if ((current.props.samplePercent ?? 100) < 100) {
    try {
      await loadSampleRowCount(editor, current, data.runRemoteQuery, true);
    } catch (error) {
      failures.push(`Sample count: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Each compiled query includes its upstream SQL. Resolve the current graph so edits
  // made during the refresh cannot accidentally run a draft or an unrelated query.
  for (const id of editor.getCurrentPageShapeIds()) {
    signal.throwIfAborted();
    const query = editor.getShape<SQLTextAreaShape>(id);
    const sharedRun = activeQueries.get(id);
    if (
      query?.type !== "sql-text-area" ||
      !query.props.lastRunStats ||
      (query.props.isRunning && !sharedRun) ||
      query.props.isDirty ||
      editor.isShapeOrAncestorLocked(query)
    )
      continue;
    const { orderedDependencies } = getOrderedDependenciesForSQL(editor, query.props.text, query.id);
    if (!orderedDependencies.some((dependency) => dependency.id === source.id)) continue;
    if (orderedDependencies.some((dependency) => dependency.type === "sql-text-area" && dependency.props.isDirty))
      continue;
    // Two refreshing sources can feed the same join.
    const run =
      sharedRun ??
      executeSQLShape(editor, data, id, query.props.text, signal, {
        sourceRefresh: true,
        createMissingKnobs: false,
      });
    activeQueries.set(id, run);
    try {
      const result = await run;
      if (!result.success) throw new Error(result.error ?? "Query failed");
    } catch (error) {
      signal.throwIfAborted();
      failures.push(`${query.props.name}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (activeQueries.get(id) === run) activeQueries.delete(id);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

// Only the interval belongs to the document. Deadlines, requests and errors
// belong to the open editor, including when the canvas culls the source shape.
function createSchedule(
  editor: Editor,
  data: LocalServerContextType,
  id: TLShapeId,
  tableRef: string,
  activeQueries: RefreshQueries
) {
  const status = atom<RefreshStatus>("Source refresh", {
    nextAt: null,
    lastSuccess: null,
    running: false,
    error: null,
  });
  let seconds = 0;
  let timer: ReturnType<typeof setTimeout>;
  let request: AbortController | null = null;
  let disposed = false;

  function schedule() {
    clearTimeout(timer);
    const nextAt = seconds ? Date.now() + seconds * 1000 : null;
    status.update((value) => ({ ...value, nextAt, running: false }));
    if (nextAt === null) return;
    const wait = () => {
      const remaining = nextAt - Date.now();
      if (remaining <= 0) void run();
      else timer = setTimeout(wait, Math.min(remaining, 2_147_483_647));
    };
    wait();
  }

  async function run() {
    const source = editor.getShape<DataSourceShape>(id);
    if (
      disposed ||
      request ||
      !source ||
      source.props.remoteTableRef !== tableRef ||
      source.props.isRunning ||
      editor.isShapeOrAncestorLocked(source) ||
      editor.getIsReadonly()
    )
      return;
    clearTimeout(timer);
    request = new AbortController();
    status.update((value) => ({ ...value, running: true, nextAt: null, error: null }));
    try {
      await refreshSource(editor, data, source, request.signal, activeQueries);
      if (!disposed) status.update((value) => ({ ...value, lastSuccess: Date.now() }));
    } catch (error) {
      if (!disposed)
        status.update((value) => ({ ...value, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      request = null;
      if (!disposed) schedule();
    }
  }

  return {
    tableRef,
    status,
    run,
    setInterval(secondsFromShape: number) {
      if (seconds === secondsFromShape) return;
      seconds = secondsFromShape;
      if (!request) schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      request?.abort();
    },
  };
}

type Schedules = Map<TLShapeId, ReturnType<typeof createSchedule>>;
function createRegistry() {
  return atom<Schedules>("Source refresh schedules", new Map());
}
const registries = new WeakMap<Editor, ReturnType<typeof createRegistry>>();
function registryFor(editor: Editor) {
  let registry = registries.get(editor);
  if (!registry) {
    registry = createRegistry();
    registries.set(editor, registry);
  }
  return registry;
}

export function getSourceSchedule(editor: Editor, id: TLShapeId) {
  return registryFor(editor).get().get(id);
}

export function SourceRefreshRuntime() {
  const editor = useEditor();
  const data = useData();
  useEffect(() => {
    const jobs: Schedules = new Map();
    const activeQueries: RefreshQueries = new Map();
    const registry = registryFor(editor);
    const sourceRecords = editor.store.query.records("shape", () => ({ type: { eq: "data-source" } }));
    let revision = backendRevision.get();
    const stop = react("Schedule source refreshes", () => {
      const pageId = editor.getCurrentPageId();
      const currentRevision = backendRevision.get();
      const sources = editor.getIsReadonly()
        ? []
        : sourceRecords
            .get()
            .filter(
              (shape): shape is DataSourceShape =>
                shape.type === "data-source" &&
                editor.getAncestorPageId(shape) === pageId &&
                !editor.isShapeOrAncestorLocked(shape)
            );
      unsafe__withoutCapture(() => {
        let changed = false;
        const active = new Set<TLShapeId>();
        for (const source of sources) {
          const tableRef = source.props.remoteTableRef;
          if (!tableRef || source.props.isRunning) continue;
          active.add(source.id);
          let job = jobs.get(source.id);
          if (!job || job.tableRef !== tableRef || revision !== currentRevision) {
            job?.dispose();
            job = createSchedule(editor, data, source.id, tableRef, activeQueries);
            jobs.set(source.id, job);
            changed = true;
          }
          job.setInterval(source.props.refreshIntervalSeconds ?? 0);
        }
        for (const [id, job] of jobs) {
          if (active.has(id)) continue;
          job.dispose();
          jobs.delete(id);
          changed = true;
        }
        revision = currentRevision;
        if (changed) registry.set(new Map(jobs));
      });
    });
    return () => {
      stop();
      for (const job of jobs.values()) job.dispose();
      registry.set(new Map());
    };
  }, [editor, data]);
  return null;
}
