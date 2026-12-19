import { createShapePropsMigrationIds, createShapePropsMigrationSequence } from "tldraw";

const versions = createShapePropsMigrationIds(
  // this must match the shape type in the shape definition
  "query-node",
  {
    AddError: 1,
    AddIsRunning: 2,
    AddIsDirty: 3,
    AddQueryStartTime: 4,
    AddShowTable: 5,
    AddRunnerName: 6,
    AddLastRunStats: 7,
    AddOutputSchema: 8,
    AddIsManuallyResized: 9,
    AddColumnStats: 10,
    AddScanStatistics: 11,
  }
);

export const queryNodeMigrations = createShapePropsMigrationSequence({
  sequence: [
    {
      id: versions.AddError,
      up(props) {
        // it is safe to mutate the props object here
        props.error = null;
      },
      down(props) {
        delete props.error;
      },
    },
    {
      id: versions.AddIsRunning,
      up(props) {
        // it is safe to mutate the props object here
        props.isRunning = false;
      },
      down(props) {
        delete props.isRunning;
      },
    },
    {
      id: versions.AddIsDirty,
      up(props) {
        props.isDirty = false;
      },
      down(props) {
        delete props.isDirty;
      },
    },
    {
      id: versions.AddQueryStartTime,
      up(props) {
        props.queryStartTime = null;
      },
      down(props) {
        delete props.queryStartTime;
      },
    },
    {
      id: versions.AddShowTable,
      up(props) {
        props.showTable = true;
      },
      down(props) {
        delete props.showTable;
      },
    },
    {
      id: versions.AddRunnerName,
      up(props) {
        props.runnerName = null;
      },
      down(props) {
        delete props.runnerName;
      },
    },
    {
      id: versions.AddLastRunStats,
      up(props) {
        props.lastRunStats = null;
      },
      down(props) {
        delete props.lastRunStats;
      },
    },
    {
      id: versions.AddOutputSchema,
      up(props) {
        props.outputSchema = null;
      },
      down(props) {
        delete props.outputSchema;
      },
    },
    {
      id: versions.AddIsManuallyResized,
      up(props) {
        props.isManuallyResized = false;
      },
      down(props) {
        delete props.isManuallyResized;
      },
    },
    {
      id: versions.AddColumnStats,
      up(props) {
        props.columnStats = null;
      },
      down(props) {
        delete props.columnStats;
      },
    },
    {
      id: versions.AddScanStatistics,
      up() {
        // Scan metadata is optional; older results remain valid without it.
      },
      down(props) {
        if (props.lastRunStats) delete props.lastRunStats.scan;
      },
    },
  ],
});

// Upgrade a renamed shape before tldraw dispatches per-shape migrations.
// The same conversion is needed for both sides of saved undo updates.
export function migrateLegacyQuery(record: unknown) {
  if (!record || typeof record !== "object" || !("typeName" in record) || record.typeName !== "shape") return;
  if (!("type" in record) || (record.type !== "sql-text-area" && record.type !== "python-text-area")) return;
  if (!("props" in record) || !record.props || typeof record.props !== "object") return;
  const language = record.type === "python-text-area" ? "python" : "sql";
  record.type = "query-node";
  record.props = { ...record.props, language };
}
