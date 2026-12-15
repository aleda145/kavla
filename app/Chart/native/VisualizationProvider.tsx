import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { useValue } from "tldraw";
import { backendRevision, withBackendActivity } from "../../client/backendCompute";
import { canvasApiURL, editorToken, useCanvasConnection } from "../../client/canvasConnection";
import { createWorkerTransport } from "./viz-client";
import { VizSession } from "./viz-session";

export const VisualizationContext = createContext<VizSession | null>(null);

export function VisualizationProvider({ children, documentId }: { children: ReactNode; documentId: string | null }) {
  const revision = useValue("visualization backend revision", () => backendRevision.get(), []);
  const connection = useCanvasConnection();
  const token = editorToken();
  // Each chart includes its upstream revision in SQL cache keys. Unrelated SQL
  // runs must not dispose the coordinator, its cache, or other charts' requests.
  const session = useMemo(
    () => ({
      mounts: 0,
      viz: new VizSession(
        createWorkerTransport({ url: canvasApiURL("/api/session/compute"), documentId, token }, withBackendActivity)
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
        if (!session.mounts) session.viz.dispose();
      });
    };
  }, [session]);
  return <VisualizationContext.Provider value={session.viz}>{children}</VisualizationContext.Provider>;
}

export function useVisualizationSession() {
  const session = useContext(VisualizationContext);
  if (!session) throw new Error("A document-scoped visualization session is required.");
  return session;
}
