import {
  subscribeRuntimeEvents,
  subscribeCanvasConnection,
  getCanvasConnection,
  type RuntimeEvent,
} from "../canvasConnection";
import { backendRevision, withBackendActivity, sessionFetch, resetBackendCaches } from "../backendCompute";
import { loadQueryResultRows } from "../loadQueryResultRows";
import { notifyAgentAuth } from "./agentAuth";
import {
  notifyAgentRuns,
  notifyMCPRun,
  agentClientId,
  getAgentRuns,
  isAgentRunActive,
  cancelAgentRun,
} from "./agentRuns";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { tableFromIPC } from "apache-arrow";
import { getActiveLocalSession } from "../local/localSession";
import {
  notifyAgentEvent,
  notifyAgentModels,
  notifyAgentStatus,
  notifyAgentThread,
  notifyAgentToolRequest,
} from "./agentStore";
import {
  notifyCliOutputHistory,
  notifyCliOutputLine,
  notifyCliSources,
  notifyCliStatus,
  notifyKavlaVersion,
  updateCliSourceStatus,
  type CliOutputLine,
  type KavlaVersionInfo,
} from "./runtimeStore";
import { MissingQueryResultError, type LocalServerContextType, type RunRemoteQueryPayload } from "./types";

import { queryFirstPages, readPagedQuery, setQueryFirstPage } from "./queryFirstPage";
import { prepareRemoteQuery } from "../queryEstimate";

export const LocalServerContext = createContext<LocalServerContextType | null>(null);

export function useLocalServer(): LocalServerContextType {
  const context = useContext(LocalServerContext);
  if (!context) throw new Error("useLocalServer must be used within LocalServerProvider");
  return context;
}

async function responseError(response: Response): Promise<Error> {
  const contentType = response.headers.get("Content-Type") ?? "";
  const message = (await response.text()).trim();
  if (contentType.includes("application/json") && message) {
    try {
      const body = JSON.parse(message) as { error?: unknown };
      if (typeof body.error === "string" && body.error.trim()) return new Error(body.error);
    } catch {
      // Fall through to the response body below.
    }
  }
  return new Error(message || `Kavla server request failed with status ${response.status}`);
}

async function postJSON<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return withBackendActivity(async () => {
    const response = await sessionFetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw await responseError(response);
    if (response.status === 204 || response.status === 202) return undefined as T;
    return (await response.json()) as T;
  });
}

export function LocalServerProvider({ children }: { children: ReactNode }) {
  const queryControllers = useRef(new Map<string, AbortController>());

  useEffect(() => {
    if (!getActiveLocalSession()) {
      notifyCliStatus(false);
      notifyCliSources([]);
      notifyAgentStatus({ state: "missing", message: "Run Kavla through the CLI or desktop app to use the Agent." });
      notifyAgentModels([]);
      return;
    }

    const unsubscribeConnection = subscribeCanvasConnection(() => {
      if (getCanvasConnection().status !== "ready") {
        notifyMCPRun(null);
        notifyCliStatus(false);
        notifyAgentStatus({ state: "error", message: "The server connection is disconnected. Reconnecting…" });
      }
    });
    const receiveEvent = (event: RuntimeEvent) => {
      if (event.stream === "cli") {
        switch (event.name) {
          case "snapshot": {
            const snapshot = event.data as {
              sources?: unknown[];
              output?: CliOutputLine[];
              version?: KavlaVersionInfo;
            };
            notifyCliSources(snapshot.sources ?? []);
            notifyCliOutputHistory(snapshot.output ?? []);
            notifyCliStatus(true);
            notifyKavlaVersion(snapshot.version ?? null);
            break;
          }
          case "sources":
            resetBackendCaches();
            notifyCliSources(event.data as unknown[]);
            break;
          case "source-status":
            notifyCliSources(event.data as unknown[]);
            break;
          case "output":
            notifyCliOutputLine(event.data as CliOutputLine);
            break;
          case "version":
            notifyKavlaVersion(event.data as KavlaVersionInfo);
            break;
        }
      } else if (event.stream === "agent") {
        switch (event.name) {
          case "snapshot": {
            const snapshot = event.data as { status?: unknown; models?: unknown; runs?: unknown; auth?: unknown };
            notifyAgentStatus(snapshot.status);
            notifyAgentModels(snapshot.models);
            notifyAgentRuns(snapshot.runs);
            notifyAgentAuth(snapshot.auth);
            break;
          }
          case "auth":
            notifyAgentAuth(event.data);
            break;
          case "runs":
            notifyAgentRuns(event.data);
            break;
          case "mcp_run":
            notifyMCPRun(event.data);
            break;
          case "status":
            notifyAgentStatus(event.data);
            break;
          case "models":
            notifyAgentModels(event.data);
            break;
          case "event":
            notifyAgentEvent(event.data);
            break;
          case "tool_request":
            notifyAgentToolRequest(event.data);
            break;
          case "thread":
            notifyAgentThread(event.data);
            break;
        }
      }
    };

    const unsubscribeEvents = subscribeRuntimeEvents(receiveEvent);
    return () => {
      unsubscribeEvents();
      unsubscribeConnection();
      notifyCliStatus(false);
    };
  }, []);

  const getSourceTables = useCallback<LocalServerContextType["getSourceTables"]>(async ({ sourceName }) => {
    const response = await sessionFetch(`/api/cli/sources/${encodeURIComponent(sourceName)}/tables`, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      const error = await responseError(response);
      updateCliSourceStatus(sourceName, { available: false, loading: false, error: error.message });
      throw error;
    }
    updateCliSourceStatus(sourceName, { available: true, loading: false, error: undefined });
    return (await response.json()) as { tables: string[] };
  }, []);

  const getSourceSchema = useCallback<LocalServerContextType["getSourceSchema"]>(
    (payload) => postJSON("/api/cli/source-schema", payload),
    []
  );
  const getSourceStats = useCallback<LocalServerContextType["getSourceStats"]>(
    (payload) => postJSON("/api/cli/source-stats", payload),
    []
  );
  const prepareSourceDownload = useCallback<LocalServerContextType["prepareSourceDownload"]>(
    (payload) => postJSON("/api/cli/source-export", payload),
    []
  );
  const prepareQueryResultDownload = useCallback<LocalServerContextType["prepareQueryResultDownload"]>(
    async ({ shapeId, ...payload }) => {
      const response = await sessionFetch(`/api/session/queries/${encodeURIComponent(shapeId)}/export`, {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (response.status === 404) throw new MissingQueryResultError();
      if (!response.ok) throw await responseError(response);
      return (await response.json()) as { downloadUrl: string; fileName: string };
    },
    []
  );

  const getQueryResultPage = useCallback<LocalServerContextType["getQueryResultPage"]>(
    async ({ shapeId, offset, limit, signal }) => {
      const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      const response = await sessionFetch(
        `/api/session/queries/${encodeURIComponent(shapeId)}/rows?${query.toString()}`,
        {
          credentials: "same-origin",
          headers: { Accept: "application/vnd.apache.arrow.stream" },
          signal,
        }
      );
      if (response.status === 404) throw new MissingQueryResultError();
      if (!response.ok) throw await responseError(response);
      const table = tableFromIPC(new Uint8Array(await response.arrayBuffer()));
      return { rows: table.toArray().map((row) => row.toJSON() as Record<string, unknown>) };
    },
    []
  );

  const runRemoteQuery = useCallback(
    async (payload: RunRemoteQueryPayload) =>
      withBackendActivity(async () => {
        const {
          includeSampleRows = payload.transient === true,
          onFirstPage,
          getChartResult,
          ...queryPayload
        } = payload;
        const { sql, executionEngine } = prepareRemoteQuery(payload);

        queryControllers.current.get(payload.shapeId)?.abort();
        const controller = new AbortController();
        queryControllers.current.set(payload.shapeId, controller);

        try {
          const revision = backendRevision.get();
          const checkCurrent = () => {
            controller.signal.throwIfAborted();
            if (backendRevision.get() !== revision) throw new DOMException("Backend session changed", "AbortError");
          };
          if (!payload.transient) setQueryFirstPage(payload.shapeId);
          // Use the query controller for both the worker lookup and the HTTP
          // request so Stop and backend resets also cancel a pending count.
          const chart =
            getChartResult && !includeSampleRows && !payload.transient && !payload.restore
              ? await getChartResult(controller.signal)
              : undefined;
          checkCurrent();
          const body = {
            ...queryPayload,
            sql,
            chartRowCount: chart?.rowCount,
            ...(executionEngine ? { executionEngine } : {}),
          };
          const response = await sessionFetch("/api/session/queries", {
            method: "POST",
            headers: {
              Accept:
                payload.transient || chart?.needsFirstPage === false ? "application/json" : "application/x-ndjson",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!response.ok) throw await responseError(response);
          const result = await readPagedQuery(response, (page) => {
            checkCurrent();
            setQueryFirstPage(payload.shapeId, page);
            onFirstPage?.();
          });
          checkCurrent();
          const page = queryFirstPages.get().get(payload.shapeId);
          if (page) setQueryFirstPage(payload.shapeId, { ...page, total: result.rowCount });
          const sampleRows = !includeSampleRows
            ? []
            : payload.transient
              ? await loadQueryResultRows(getQueryResultPage, payload.shapeId, null, controller.signal)
              : (page?.rows.slice(0, 5) ??
                (await getQueryResultPage({ shapeId: payload.shapeId, offset: 0, limit: 5, signal: controller.signal }))
                  .rows);
          return {
            scan: result.scan,
            rowCount: Number(result.rowCount ?? 0),
            schema: result.schema,
            sampleRows,
          };
        } catch (error) {
          if (queryControllers.current.get(payload.shapeId) === controller) setQueryFirstPage(payload.shapeId);
          throw error;
        } finally {
          if (payload.transient) {
            await sessionFetch(`/api/session/queries/${encodeURIComponent(payload.shapeId)}/result`, {
              method: "DELETE",
              credentials: "same-origin",
            }).catch(() => undefined);
          }
          if (queryControllers.current.get(payload.shapeId) === controller)
            queryControllers.current.delete(payload.shapeId);
        }
      }),
    [getQueryResultPage]
  );

  const cancelRemoteQuery = useCallback((shapeId: string) => {
    queryControllers.current.get(shapeId)?.abort();
    setQueryFirstPage(shapeId);
    queryControllers.current.delete(shapeId);
    void sessionFetch(`/api/session/queries/${encodeURIComponent(shapeId)}`, {
      method: "DELETE",
      credentials: "same-origin",
    }).catch(() => undefined);
  }, []);

  const deleteShapes = useCallback<LocalServerContextType["deleteShapes"]>((shapeIds) => {
    for (const id of shapeIds) {
      queryControllers.current.get(id)?.abort();
      setQueryFirstPage(id);
    }
    void postJSON("/api/session/blobs/delete-for-shapes", { shapeIds }).catch((error) => {
      console.error("Could not delete shape blobs", error);
    });
  }, []);

  const reportAgentRequestError = useCallback((error: unknown) => {
    notifyAgentEvent({
      eventType: "error",
      data: { message: error instanceof Error ? error.message : String(error) },
    });
  }, []);

  const sendAgentPrompt = useCallback<LocalServerContextType["sendAgentPrompt"]>(
    (payload) => {
      void postJSON("/api/agent/prompts", {
        ...payload,
        clientId: agentClientId,
        documentId: getActiveLocalSession()?.documentId,
      }).catch(reportAgentRequestError);
    },
    [reportAgentRequestError]
  );

  const sendAgentToolResult = useCallback<LocalServerContextType["sendAgentToolResult"]>(
    (payload) => {
      void postJSON("/api/agent/tool-results", { ...payload, clientId: agentClientId }).catch(reportAgentRequestError);
    },
    [reportAgentRequestError]
  );

  const cancelAgent = useCallback<LocalServerContextType["cancelAgent"]>(() => {
    const run = getAgentRuns().find(isAgentRunActive);
    if (run) void cancelAgentRun(run.id).catch(reportAgentRequestError);
  }, [reportAgentRequestError]);

  const retryAgent = useCallback<LocalServerContextType["retryAgent"]>(() => {
    notifyAgentStatus({ state: "checking", message: "Preparing Agent connection…" });
    void postJSON("/api/agent/retry", {}).catch(reportAgentRequestError);
  }, [reportAgentRequestError]);

  const context = useMemo<LocalServerContextType>(
    () => ({
      updateSourceName: () => undefined,
      deleteShapes,
      getSourceTables,
      getSourceSchema,
      getSourceStats,
      prepareSourceDownload,
      prepareQueryResultDownload,
      getQueryResultPage,
      runRemoteQuery,
      cancelRemoteQuery,
      sendAgentPrompt,
      sendAgentToolResult,
      cancelAgent,
      retryAgent,
    }),
    [
      cancelRemoteQuery,
      deleteShapes,
      getQueryResultPage,
      getSourceSchema,
      getSourceStats,
      getSourceTables,
      prepareQueryResultDownload,
      prepareSourceDownload,
      runRemoteQuery,
      sendAgentPrompt,
      sendAgentToolResult,
      cancelAgent,
      retryAgent,
    ]
  );

  return <LocalServerContext.Provider value={context}>{children}</LocalServerContext.Provider>;
}
