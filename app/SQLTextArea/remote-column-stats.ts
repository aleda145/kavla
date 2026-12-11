import type { QueryScan } from "../client/localServer/types";
import { backendRevision } from "../client/backendCompute";
import { getActiveLocalSession } from "../client/local/localSession";
import { buildColumnStatsQuery, parseColumnStatsRows } from "../src/duckdb/column-stats-sql";
import type { ColumnStats } from "../src/duckdb/column-stats-types";
import { quoteDottedIdentifier, quoteIdentifier, stripTrailingSemicolons } from "../src/duckdb/sql";

export type RunRemoteQueryFn = (payload: {
  sql: string;
  sourceName: string;
  sourceType?: string | null;
  shapeId: string;
  sourceNative?: boolean;
  transient?: boolean;
}) => Promise<{
  scan?: QueryScan;
  rowCount: number;
  schema: { name: string; type: string }[];
  sampleRows: Record<string, unknown>[];
}>;

export type CancelRemoteQueryFn = (shapeId: string, queryName?: string) => void;

export interface RemoteSourceInfo {
  sourceName: string;
  sourceType?: string | null;
  fullTableRef: string;
  tableSql?: string;
  runRemoteQuery: RunRemoteQueryFn;
  cancelRemoteQuery: CancelRemoteQueryFn;
}

const remoteStatsCache = new Map<string, ColumnStats>();
const remoteStatsInFlight = new Map<string, Promise<ColumnStats>>();

function getRemoteStatsCacheKey(sourceName: string, fullTableRef: string, columnName: string) {
  return `${getActiveLocalSession()?.documentId}:${backendRevision.get()}:${sourceName}:${fullTableRef}:${columnName}`;
}

export function getExistingRemoteColumnStats(
  sourceName: string | null | undefined,
  fullTableRef: string | null | undefined,
  columnName: string
): ColumnStats | null {
  if (!sourceName || !fullTableRef) {
    return null;
  }

  const cacheKey = getRemoteStatsCacheKey(sourceName, fullTableRef, columnName);
  return remoteStatsCache.get(cacheKey) ?? null;
}

export function invalidateRemoteColumnStats(
  sourceName: string | null | undefined,
  fullTableRef: string | null | undefined,
  columnName: string
) {
  if (!sourceName || !fullTableRef) {
    return;
  }

  const cacheKey = getRemoteStatsCacheKey(sourceName, fullTableRef, columnName);
  remoteStatsCache.delete(cacheKey);
  remoteStatsInFlight.delete(cacheKey);
}

export function getCachedRemoteColumnStats(
  runRemoteQuery: RunRemoteQueryFn,
  sourceName: string,
  sourceType: string | null | undefined,
  fullTableRef: string,
  columnName: string,
  colType: string,
  requestShapeId: string,
  tableSql?: string
): Promise<ColumnStats> {
  const cacheKey = getRemoteStatsCacheKey(sourceName, fullTableRef, columnName);

  const cached = remoteStatsCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);

  const inFlight = remoteStatsInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const promise = getRemoteColumnStats(
    runRemoteQuery,
    sourceName,
    sourceType,
    fullTableRef,
    columnName,
    colType,
    requestShapeId,
    tableSql
  )
    .then((result) => {
      remoteStatsCache.set(cacheKey, result);
      remoteStatsInFlight.delete(cacheKey);
      return result;
    })
    .catch((err) => {
      remoteStatsInFlight.delete(cacheKey);
      throw err;
    });

  remoteStatsInFlight.set(cacheKey, promise);
  return promise;
}

async function getRemoteColumnStats(
  runRemoteQuery: RunRemoteQueryFn,
  sourceName: string,
  sourceType: string | null | undefined,
  fullTableRef: string,
  columnName: string,
  colType: string,
  requestShapeId: string,
  tableSql?: string
): Promise<ColumnStats> {
  const { analysisType, sql } = buildRemoteColumnStatsQuery(fullTableRef, columnName, colType, sourceType, tableSql);
  const result = await runRemoteQuery({
    sql,
    sourceName,
    sourceType,
    shapeId: requestShapeId,
    sourceNative: true,
    transient: true,
  });
  return { ...parseColumnStatsRows(analysisType, result.sampleRows), ...(result.scan ? { scan: result.scan } : {}) };
}

// Both execution and dry runs use the complete analysis query (including histograms).
export function buildRemoteColumnStatsQuery(
  fullTableRef: string,
  columnName: string,
  colType: string,
  sourceType?: string | null,
  tableSql?: string
) {
  const quotedCol = quoteIdentifier(columnName);
  const profile = buildColumnStatsQuery({
    quotedTable: tableSql ? "kavla_profile_input" : quoteDottedIdentifier(fullTableRef),
    quotedColumn: tableSql ? "profile_value" : quotedCol,
    columnType: colType,
    sourceType,
  });
  if (!tableSql) return profile;
  // Both summary counts and distributions read the same upstream result. Expose only
  // the chosen value so user-defined names like "bucket" cannot shadow histogram aliases.
  const analysis = profile.sql.trimStart();
  const input = `kavla_profile_input AS (
    SELECT ${quotedCol} AS profile_value FROM (${stripTrailingSemicolons(tableSql)}
    ) AS kavla_profile_source
  )`;
  return {
    ...profile,
    sql: analysis.startsWith("WITH ") ? `WITH ${input},\n${analysis.slice(5)}` : `WITH ${input}\n${analysis}`,
  };
}

export function clearColumnStatsCache(): void {
  remoteStatsCache.clear();
  remoteStatsInFlight.clear();
}

if (typeof window !== "undefined") {
  window.addEventListener("kavla:backend-reset", clearColumnStatsCache);
  window.addEventListener("kavla:uploads-changed", clearColumnStatsCache);
}
