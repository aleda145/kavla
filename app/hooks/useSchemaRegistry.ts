import { computed, useEditor, useValue, WeakCache, type Editor, type TLShape } from "tldraw";
import { pythonSnapshots, type VariablePreview } from "../Python/previews";
import { isPythonShape, isQueryNode, type QueryNodeShape } from "../QueryNode/types";
import { pythonExports, pythonWithoutTable, type PythonExport } from "../Python/types";
import type { KnobShape } from "../Knob/knob-types";
import { pythonKnob } from "../Python/knobs";
import type { ChartShape } from "../Chart/chart-shape-types";
import { chartAreaValue, readChartSelections } from "../Chart/native/chart-selection";
import { chartRowsRelations, savedPythonChartRows, type ChartRowsRelation } from "../SQLTextArea/selected-area";
import type { DataSourceShape } from "../DataSource/data-source-types";

export interface SchemaRegistry {
  [nodeId: string]: {
    tableName: string;
    columns: Array<{ name: string; type: string }>;
    type: QueryNodeShape["type"] | "data-source" | "knob" | "chart-shape";
    chartRows?: ChartRowsRelation[];
    chartSourceId?: string | null;
    savedRows?: { chartId: string; row: ChartRowsRelation }[];
    language?: QueryNodeShape["props"]["language"];
    pythonExports?: PythonExport[];
    previews?: VariablePreview[];
    previewRevision?: string;
    pythonWithoutTable?: boolean;
  };
}

const noColumns: SchemaRegistry[string]["columns"] = [];

function createSchemaRegistry(editor: Editor, includePythonInputs = false) {
  const entries = editor.store.createComputedCache<SchemaRegistry[string], TLShape>(
    "Shape schema",
    (shape) => {
      if (includePythonInputs && shape.type === "chart-shape") {
        const chart = shape as ChartShape;
        // Unsupported saved geometry is reported by the chart and by execution.
        // Keep autocomplete usable for the rest of the page in the meantime.
        let regions: ReturnType<typeof readChartSelections>;
        try {
          regions = readChartSelections(chartAreaValue(editor, chart), chart.id);
        } catch {
          regions = [];
        }
        const rows = chartRowsRelations(chart.props.name, regions);
        return {
          type: "chart-shape",
          tableName: chart.props.name,
          columns: noColumns,
          chartSourceId: chart.props.sourceShapeId,
          chartRows: [rows.selected, rows.allSelected, rows.clustered, ...rows.areas, ...rows.clusters.values()],
        };
      }
      if (includePythonInputs && shape.type === "knob") {
        const knob = shape as KnobShape;
        const { type, value } = pythonKnob(knob);
        const name = knob.props.name;
        const display =
          value === null
            ? "None"
            : typeof value === "boolean"
              ? value
                ? "True"
                : "False"
              : type === "str"
                ? JSON.stringify(value)
                : value === undefined
                  ? undefined
                  : String(value);
        return {
          tableName: name,
          type: "knob",
          columns: noColumns,
          pythonWithoutTable: true,
          pythonExports: [{ name, type }],
          previews: [{ name, type, value: display, role: "export" }],
        };
      }
      if (!isQueryNode(shape) && shape.type !== "data-source") return;
      const node = shape as QueryNodeShape | DataSourceShape;
      const columns = node.type === "data-source" ? node.props.metadata : node.props.outputSchema;
      const savedRows = includePythonInputs && isPythonShape(node) ? savedPythonChartRows(node) : [];
      return {
        tableName: node.props.name,
        savedRows: savedRows.length ? savedRows : undefined,
        columns: columns ?? noColumns,
        type: node.type,
        previewRevision:
          isPythonShape(shape) &&
          typeof shape.meta.nativeQueryRevision === "string" &&
          !shape.props.isDirty &&
          !shape.props.error &&
          !shape.props.stale &&
          !shape.props.isRunning
            ? shape.meta.nativeQueryRevision
            : undefined,
        pythonExports: node.type === "query-node" ? pythonExports(node) : undefined,
        pythonWithoutTable: node.type === "query-node" && pythonWithoutTable(node),
        language: node.type === "query-node" ? node.props.language : undefined,
      };
    },
    {
      areRecordsEqual: (a, b) =>
        a.type === b.type &&
        a.props === b.props &&
        a.meta.nativeSelection === b.meta.nativeSelection &&
        a.meta.selectedAreaChartId === b.meta.selectedAreaChartId &&
        a.meta.chartRows === b.meta.chartRows &&
        a.meta.pythonChartInputs === b.meta.pythonChartInputs &&
        a.meta.pythonExports === b.meta.pythonExports &&
        a.meta.nativeQueryRevision === b.meta.nativeQueryRevision,
      areResultsEqual: (a, b) =>
        a?.tableName === b?.tableName &&
        a?.columns === b?.columns &&
        a?.type === b?.type &&
        a?.chartRows === b?.chartRows &&
        a?.savedRows === b?.savedRows &&
        a?.pythonExports === b?.pythonExports &&
        a?.previewRevision === b?.previewRevision &&
        a?.pythonWithoutTable === b?.pythonWithoutTable &&
        a?.language === b?.language,
    }
  );

  return computed("Current page schemas", () => {
    const registry: SchemaRegistry = {};
    const snapshots = pythonSnapshots(editor).get();
    for (const id of editor.getCurrentPageShapeIds()) {
      const entry = entries.get(id);
      if (!entry) continue;
      const snapshot = snapshots.get(id);
      registry[id] =
        snapshot && snapshot.revision === entry.previewRevision ? { ...entry, previews: snapshot.previews } : entry;
    }
    return registry;
  });
}

const registries = new WeakCache<Editor, ReturnType<typeof createSchemaRegistry>>();

const pythonRegistries = new WeakCache<Editor, ReturnType<typeof createSchemaRegistry>>();

export function pythonRegistry(editor: Editor) {
  return pythonRegistries.get(editor, (editor) => createSchemaRegistry(editor, true));
}

export function useSchemaRegistry(includePythonInputs = false) {
  const editor = useEditor();
  return useValue(includePythonInputs ? pythonRegistry(editor) : registries.get(editor, createSchemaRegistry));
}
