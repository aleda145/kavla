import { computed, useEditor, useValue, WeakCache, type Editor, type TLShape } from "tldraw";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import type { DataSourceShape } from "../DataSource/data-source-types";

export interface SchemaRegistry {
  [nodeId: string]: {
    tableName: string;
    columns: Array<{ name: string; type: string }>;
    type: "sql-text-area" | "data-source";
  };
}

function createSchemaRegistry(editor: Editor) {
  const entries = editor.store.createComputedCache<SchemaRegistry[string], TLShape>(
    "Shape schema",
    (shape) => {
      if (shape.type !== "sql-text-area" && shape.type !== "data-source") return;
      const node = shape as SQLTextAreaShape | DataSourceShape;
      const columns = node.type === "sql-text-area" ? node.props.outputSchema : node.props.metadata;
      if (columns?.length) return { tableName: node.props.name, columns, type: node.type };
    },
    {
      areRecordsEqual: (a, b) => a.type === b.type && a.props === b.props,
      areResultsEqual: (a, b) => a?.tableName === b?.tableName && a?.columns === b?.columns && a?.type === b?.type,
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
