import { isPythonShape, isSQLShape } from "../QueryNode/types.ts";
import type { Editor, TLShapeId } from "tldraw";
import { pythonResultTable, pythonWithoutTable, type PythonShape } from "../Python/types";
import type { DataSourceShape } from "../DataSource/data-source-types";
import { getRemoteSourceMetadata } from "../DataSource/remote-source-metadata";
import { buildBigQuerySampleSQL } from "../DataSource/source-samples";
import {
  quoteDottedIdentifier,
  quoteIdentifier,
  quoteSqlString,
  stripSQLComments,
  stripTrailingSemicolons,
} from "../src/duckdb/sql";
import { getEngineAppearance, type ShapeEngineTab } from "../util/ShapeEngineTabs";
import {
  getOrderedDependenciesForSQL,
  hasBigQueryDependency,
  queryUpstreamIds,
  type SQLDependencyShape,
} from "./sqlDependencies";
import { resolveKnobSQL } from "../Knob/knobSQL";
import { resolveSelectedAreaSQL } from "./selected-area";

export type QueryExecutionState = {
  sourceName?: string;
  sourceType: string | null;
  sourceNativePreview: boolean;
  tabs: ShapeEngineTab[];
};

export type SQLDagExecutionPlan = {
  executionState: QueryExecutionState;
  nextUpstreamShapeIds: string[];
  orderedDependencies: SQLDependencyShape[];
};

type SQLDagWalkResult =
  | {
      ok: true;
      plan: SQLDagExecutionPlan;
    }
  | {
      ok: false;
      error: {
        title: string;
        message: string;
      };
    };

export function getMissingSourceMessage(orderedDependencies: SQLDependencyShape[]): string | null {
  for (const shape of orderedDependencies) {
    if (!isPythonShape(shape)) continue;
    if (shape.props.isRunning) return `Python node "${shape.props.name}" is running. Wait for it to finish.`;
    if (pythonWithoutTable(shape) && !shape.props.isDirty && !shape.props.stale && !shape.props.error)
      return `Python node "${shape.props.name}" did not return a DataFrame. SQL needs a table.`;
    if (shape.props.isDirty || shape.props.stale || shape.props.error || !pythonResultTable(shape))
      return `Run Python node "${shape.props.name}" to refresh its result first.`;
  }
  const missing = orderedDependencies.find(
    (dependency) => dependency.type === "data-source" && !getRemoteSourceMetadata(dependency)
  );
  if (missing) return `Source "${missing.props.name}" is missing its uploaded table. Upload the file again.`;
  return null;
}

// A Python node may be edited or republished during a long SQL execution.
export function pythonInputsChanged(editor: Editor, dependencies: SQLDependencyShape[]) {
  return dependencies.some((input) => {
    if (!isPythonShape(input)) return false;
    const current = editor.getShape<PythonShape>(input.id);
    return (
      !isPythonShape(current) ||
      current.props.name !== input.props.name ||
      current.props.stale ||
      current.props.isDirty ||
      !!current.props.error ||
      pythonResultTable(current) !== pythonResultTable(input)
    );
  });
}

export function describeQueryExecution(orderedDependencies: SQLDependencyShape[]): QueryExecutionState {
  const remoteSources = orderedDependencies
    .filter((dependency): dependency is DataSourceShape => dependency.type === "data-source")
    .flatMap((dependency) => {
      const remoteSource = getRemoteSourceMetadata(dependency);
      return remoteSource ? [remoteSource] : [];
    });

  if (!remoteSources.length) {
    return {
      sourceType: null,
      sourceNativePreview: false,
      tabs: [
        {
          key: "query-execution-duckdb-local",
          type: "duckdb",
          active: true,
          layerZIndex: 0,
          title: "Query runs in backend DuckDB",
        },
      ],
    };
  }

  const uniqueRemoteSourceNames = Array.from(new Set(remoteSources.map((remoteSource) => remoteSource.sourceName)));
  const sourceName = uniqueRemoteSourceNames.length === 1 ? uniqueRemoteSourceNames[0] : undefined;
  const sourceType = uniqueRemoteSourceNames.length === 1 ? (remoteSources[0]?.sourceType ?? null) : null;
  const uniqueRemoteSourceTypes = Array.from(
    new Set(remoteSources.map((remoteSource) => remoteSource.sourceType).filter((value): value is string => !!value))
  );
  const mountedFileDependencyCount = orderedDependencies.filter(
    (dependency) => dependency.type === "data-source" && !getRemoteSourceMetadata(dependency)
  ).length;
  const readSourceSummary = [
    ...(mountedFileDependencyCount > 0
      ? [`${mountedFileDependencyCount} local file source${mountedFileDependencyCount === 1 ? "" : "s"}`]
      : []),
    ...uniqueRemoteSourceNames,
  ].join(", ");

  const sourceNativePreview =
    Boolean(sourceName && sourceType) &&
    mountedFileDependencyCount === 0 &&
    orderedDependencies.every((dependency) => {
      if (isPythonShape(dependency)) return false;
      if (dependency.type !== "data-source") {
        return true;
      }

      const remoteSource = getRemoteSourceMetadata(dependency);
      if (!remoteSource) {
        return false;
      }

      return remoteSource.sourceName === sourceName;
    }) &&
    uniqueRemoteSourceTypes.length === 1;

  if (sourceNativePreview) {
    const appearance = getEngineAppearance(sourceType);
    return {
      sourceName,
      sourceType,
      sourceNativePreview: true,
      tabs: [
        {
          key: `query-execution-${sourceType}`,
          type: sourceType,
          active: true,
          layerZIndex: 0,
          title: `Query runs natively in ${appearance.label}`,
          details: [`Source: ${sourceName}`],
        },
      ],
    };
  }

  const inactiveRemoteTypes = Array.from(
    new Set(
      remoteSources.map((remoteSource) => remoteSource.sourceType ?? "remote").filter((type) => type !== "duckdb")
    )
  );

  return {
    sourceName,
    sourceType,
    sourceNativePreview: false,
    tabs: [
      {
        key: "query-execution-duckdb-federated",
        type: "duckdb",
        active: true,
        layerZIndex: 0,
        title: "Query runs federated in CLI DuckDB",
        details: [`Reads from: ${readSourceSummary}`],
        topOffset: 2,
      },
      ...inactiveRemoteTypes.map((type) => {
        const appearance = getEngineAppearance(type);
        const sourceNamesForType = Array.from(
          new Set(
            remoteSources
              .filter((remoteSource) => (remoteSource.sourceType ?? "remote") === type)
              .map((remoteSource) => remoteSource.sourceName)
          )
        );
        return {
          key: `query-remote-${type}`,
          type,
          active: false,
          layerZIndex: 0,
          title: `Reads from ${appearance.label} during federation`,
          details: [`Source: ${sourceNamesForType.join(", ")}`],
        };
      }),
    ],
  };
}

export function walkSQLDag(
  editor: Editor,
  sqlText: string,
  shapeId?: TLShapeId,
  options: { skipBigQueryKnobValues?: boolean } = {}
): SQLDagWalkResult {
  let dependencies: ReturnType<typeof getOrderedDependenciesForSQL>;
  try {
    dependencies = getOrderedDependenciesForSQL(editor, sqlText, shapeId);
    if (dependencies.orderedDependencies.some((shape) => shape.id === shapeId))
      throw new Error("A query cannot read its own output, including through a chart selection.");
    resolveSelectedAreaSQL(editor, sqlText, shapeId);
    for (const dependency of dependencies.orderedDependencies) {
      if (isSQLShape(dependency)) resolveSelectedAreaSQL(editor, dependency.props.text, dependency.id);
    }
  } catch (error) {
    return {
      ok: false,
      error: { title: "Selected area unavailable", message: error instanceof Error ? error.message : String(error) },
    };
  }
  const { orderedDependencies, immediateUpstreamIds } = dependencies;
  const nextUpstreamShapeIds = queryUpstreamIds(editor, sqlText, immediateUpstreamIds);

  if (!options.skipBigQueryKnobValues || !hasBigQueryDependency(orderedDependencies)) {
    try {
      resolveKnobSQL(editor, sqlText);
      for (const dependency of orderedDependencies) {
        if (isSQLShape(dependency)) resolveKnobSQL(editor, dependency.props.text);
      }
    } catch (error) {
      return {
        ok: false,
        error: { title: "Knob unavailable", message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  const executionState = describeQueryExecution(orderedDependencies);
  const missingSourceMessage = getMissingSourceMessage(orderedDependencies);

  if (missingSourceMessage) {
    return {
      ok: false,
      error: {
        title: "Input unavailable",
        message: missingSourceMessage,
      },
    };
  }

  return {
    ok: true,
    plan: {
      executionState,
      nextUpstreamShapeIds,
      orderedDependencies,
    },
  };
}

export function buildRemoteSQLFromDag(
  sqlText: string,
  orderedDependencies: SQLDependencyShape[],
  editor: Editor,
  shapeId?: TLShapeId
): string {
  const { sourceNativePreview } = describeQueryExecution(orderedDependencies);
  // Comments stay in the editor, but are removed before wrapping or sending SQL to the backend.
  const prepareQuery = (text: string, ownerId?: TLShapeId) => {
    const sql = stripTrailingSemicolons(stripSQLComments(resolveKnobSQL(editor, text)));
    return resolveSelectedAreaSQL(editor, sql, ownerId);
  };
  const ctes = orderedDependencies.map((dependency) => {
    if (isPythonShape(dependency)) {
      const table = pythonResultTable(dependency);
      if (!table) throw new Error(`Run Python node "${dependency.props.name}" first.`);
      return `${quoteIdentifier(dependency.props.name)} AS (SELECT * FROM ${quoteIdentifier(table)})`;
    }
    if (isSQLShape(dependency))
      return `${quoteIdentifier(dependency.props.name)} AS (${prepareQuery(dependency.props.text, dependency.id)}\n)`;
    const source = getRemoteSourceMetadata(dependency);
    if (!source) throw new Error(`Source "${dependency.props.name}" is unavailable.`);
    const percent = dependency.props.samplePercent ?? 100;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      throw new Error(`Source "${dependency.props.name}" has an invalid sample percentage.`);
    }
    const table = quoteDottedIdentifier(source.remoteTableRef);
    let sourceSQL = `SELECT * FROM ${table}${percent === 0 ? " WHERE FALSE" : ""}`;
    if (source.sourceType === "bigquery" && percent > 0 && percent < 100) {
      if (sourceNativePreview) {
        sourceSQL = buildBigQuerySampleSQL(source.remoteTableRef, percent);
      } else {
        const nativeTable = source.remoteTableRef
          .split(".")
          .slice(1)
          .join(".")
          .replace(/\\/g, "\\\\")
          .replace(/`/g, "\\`");
        const nativeSQL = `SELECT * FROM \`${nativeTable}\` TABLESAMPLE SYSTEM (${percent} PERCENT)`;
        sourceSQL = `SELECT * FROM bigquery_query(${quoteSqlString(source.sourceName)}, ${quoteSqlString(nativeSQL)})`;
      }
    }
    if (source.sourceType === "postgres" && percent > 0 && percent < 100) {
      const sample = `TABLESAMPLE SYSTEM (${percent}) REPEATABLE (42)`;
      if (sourceNativePreview) {
        sourceSQL = `SELECT * FROM ${table} ${sample}`;
      } else {
        // Sample in Postgres even when the downstream query joins other sources.
        const nativeTable = quoteDottedIdentifier(source.remoteTableRef.split(".").slice(1).join("."));
        const nativeSQL = `SELECT * FROM ${nativeTable} ${sample}`;
        sourceSQL = `SELECT * FROM postgres_query(${quoteSqlString(source.sourceName)}, ${quoteSqlString(nativeSQL)})`;
      }
    }
    if (source.sourceType !== "postgres" && source.sourceType !== "bigquery" && percent > 0 && percent < 100) {
      sourceSQL = `SELECT * FROM ${table} USING SAMPLE ${percent} PERCENT (bernoulli)`;
    }
    return `${quoteIdentifier(dependency.props.name)} AS (${sourceSQL})`;
  });
  const query = prepareQuery(sqlText, shapeId);
  return ctes.length ? `WITH ${ctes.join(",\n")} SELECT * FROM (${query}\n) AS kavla_query` : query;
}
