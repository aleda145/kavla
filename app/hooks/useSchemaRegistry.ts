import { computed, useEditor, useValue, WeakCache, type Editor, type TLShape } from "tldraw";
import { isQueryNode, type QueryNodeShape } from "../QueryNode/types";
import { pythonExports, pythonWithoutTable, type PythonExport } from "../Python/types";
import type { DataSourceShape } from "../DataSource/data-source-types";

export interface SchemaRegistry {
  [nodeId: string]: {
    tableName: string;
    columns: Array<{ name: string; type: string }>;
    type: QueryNodeShape["type"] | "data-source";
    language?: QueryNodeShape["props"]["language"];
    pythonExports?: PythonExport[];
    pythonWithoutTable?: boolean;
  };
}

const noColumns: SchemaRegistry[string]["columns"] = [];

function createSchemaRegistry(editor: Editor) {
  const entries = editor.store.createComputedCache<SchemaRegistry[string], TLShape>(
    "Shape schema",
    (shape) => {
      if (!isQueryNode(shape) && shape.type !== "data-source") return;
      const node = shape as QueryNodeShape | DataSourceShape;
      const columns = node.type === "data-source" ? node.props.metadata : node.props.outputSchema;
      return {
        tableName: node.props.name,
        columns: columns ?? noColumns,
        type: node.type,
        pythonExports: node.type === "query-node" ? pythonExports(node) : undefined,
        pythonWithoutTable: node.type === "query-node" && pythonWithoutTable(node),
        language: node.type === "query-node" ? node.props.language : undefined,
      };
    },
    {
      areRecordsEqual: (a, b) =>
        a.type === b.type && a.props === b.props && a.meta.pythonExports === b.meta.pythonExports,
      areResultsEqual: (a, b) =>
        a?.tableName === b?.tableName &&
        a?.columns === b?.columns &&
        a?.type === b?.type &&
        a?.pythonExports === b?.pythonExports &&
        a?.pythonWithoutTable === b?.pythonWithoutTable &&
        a?.language === b?.language,
    }
  );

  return computed("Current page schemas", () => {
    const registry: SchemaRegistry = {};
    for (const id of editor.getCurrentPageShapeIds()) {
      const entry = entries.get(id);
      if (entry) registry[id] = entry;
    }
    return registry;
  });
}

const registries = new WeakCache<Editor, ReturnType<typeof createSchemaRegistry>>();

export function useSchemaRegistry() {
  const editor = useEditor();
  return useValue(registries.get(editor, createSchemaRegistry));
}
