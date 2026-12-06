import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { useValue } from "tldraw";
import { backendRequest, backendRevision, withBackendActivity } from "../../client/backendCompute";
import { editorToken, useCanvasConnection } from "../../client/canvasConnection";
import { createVisualizationSession } from "./coordinator";

export const VisualizationContext = createContext<ReturnType<typeof createVisualizationSession> | null>(null);

export function VisualizationProvider({ children, documentId }: { children: ReactNode; documentId: string | null }) {
  const revision = useValue("visualization backend revision", () => backendRevision.get(), []);
  const connection = useCanvasConnection();
  const token = editorToken();
  // Each chart includes its upstream revision in SQL cache keys. Unrelated SQL
  // runs must not dispose the coordinator, its cache, or other charts' requests.
  const session = useMemo(
    () => ({
      mounts: 0,
      ...createVisualizationSession((sql, signal) =>
        withBackendActivity(async () => {
          const response = await backendRequest("/api/session/compute", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/vnd.apache.arrow.stream" },
            body: JSON.stringify({ sql, chart: true }),
            signal,
          });
          if (!response.headers.get("Content-Type")?.includes("application/vnd.apache.arrow"))
            throw new Error(
              "Visualization compute must return Arrow IPC. A Parquet or truncated result cannot be used."
            );
          return new Uint8Array(await response.arrayBuffer());
        })
      ),
    }),
    [documentId, revision, connection.status, token]
  );
  useEffect(() => {
    session.mounts++;
    return () => {
      session.mounts--;
      // React StrictMode immediately reacquires the same resource.
      queueMicrotask(() => {
        if (!session.mounts) session.dispose();
      });
    };
  }, [session]);
  return <VisualizationContext.Provider value={session}>{children}</VisualizationContext.Provider>;
}

export function useVisualizationSession() {
  const session = useContext(VisualizationContext);
  if (!session) throw new Error("A document-scoped visualization session is required.");
  return session;
}
