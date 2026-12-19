import { computed, useEditor, useValue, WeakCache, type Editor, type TLShape } from "tldraw";
import { pythonSnapshots, type VariablePreview } from "../Python/previews";
import { isPythonShape, isQueryNode, type QueryNodeShape } from "../QueryNode/types";
import { pythonExports, pythonWithoutTable, type PythonExport } from "../Python/types";
import type { KnobShape } from "../Knob/knob-types";
import { pythonKnob } from "../Python/knobs";
import type { DataSourceShape } from "../DataSource/data-source-types";

export interface SchemaRegistry {
  [nodeId: string]: {
    tableName: string;
    columns: Array<{ name: string; type: string }>;
    type: QueryNodeShape["type"] | "data-source" | "knob";
    language?: QueryNodeShape["props"]["language"];
    pythonExports?: PythonExport[];
    previews?: VariablePreview[];
    previewRevision?: string;
    pythonWithoutTable?: boolean;
  };
}

const noColumns: SchemaRegistry[string]["columns"] = [];

function createSchemaRegistry(editor: Editor, includeKnobs = false) {
  const entries = editor.store.createComputedCache<SchemaRegistry[string], TLShape>(
    "Shape schema",
    (shape) => {
      if (includeKnobs && shape.type === "knob") {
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
      return {
        tableName: node.props.name,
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
        a.meta.pythonExports === b.meta.pythonExports &&
        a.meta.nativeQueryRevision === b.meta.nativeQueryRevision,
      areResultsEqual: (a, b) =>
        a?.tableName === b?.tableName &&
        a?.columns === b?.columns &&
        a?.type === b?.type &&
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

export function useSchemaRegistry(includeKnobs = false) {
  const editor = useEditor();
  return useValue(includeKnobs ? pythonRegistry(editor) : registries.get(editor, createSchemaRegistry));
}
