import { fetchSession, requireBackendResponse } from "./backendHTTP";
import { tableFromIPC } from "apache-arrow";
import { atom } from "tldraw";
import { canvasApiURL, editorToken } from "./canvasConnection";

export const backendRevision = atom("backendRevision", 0);
export const isBackendComputing = atom("isBackendComputing", false);
export const isPythonComputing = atom("isPythonComputing", false);
const activeOperations = { duckdb: 0, python: 0 };
let documentId: string | null = null;
export function setBackendDocument(id: string | null): void {
  documentId = id;
}
const pendingRequests = new Set<Promise<Response>>();
export function sessionFetch(path: string, init?: RequestInit): Promise<Response> {
  const navigation = path === "/api/session/load-path" || path === "/api/session/new";
  const request = fetchSession(canvasApiURL(path), init, documentId, editorToken(), navigation);
  pendingRequests.add(request);
  void request.then(
    () => pendingRequests.delete(request),
    () => pendingRequests.delete(request)
  );
  return request;
}
export function hasPendingBackendOperations(): boolean {
  return pendingRequests.size > 0 || activeOperations.duckdb > 0 || activeOperations.python > 0;
}
export async function waitForBackendOperations(): Promise<void> {
  do {
    await Promise.all([...pendingRequests]);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  } while (hasPendingBackendOperations());
}
export function resetBackendCaches(): void {
  backendRevision.set(backendRevision.get() + 1);
  window.dispatchEvent(new Event("kavla:backend-reset"));
}

export async function withBackendActivity<T>(
  operation: () => Promise<T>,
  engine: "duckdb" | "python" = "duckdb"
): Promise<T> {
  const activity = engine === "python" ? isPythonComputing : isBackendComputing;
  activeOperations[engine]++;
  activity.set(true);
  try {
    return await operation();
  } finally {
    activeOperations[engine]--;
    activity.set(activeOperations[engine] > 0);
  }
}

export async function backendRequest(path: string, init?: RequestInit): Promise<Response> {
  const response = await sessionFetch(path, init);
  return requireBackendResponse(response);
}

export async function computeRows(sql: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  return queryBackendRows("/api/session/compute", { sql }, signal);
}

export async function queryBackendRows(
  path: string,
  body: unknown,
  signal?: AbortSignal
): Promise<Record<string, unknown>[]> {
  return withBackendActivity(async () => {
    const response = await backendRequest(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    return tableFromIPC(new Uint8Array(await response.arrayBuffer()))
      .toArray()
      .map((row) => row.toJSON() as Record<string, unknown>);
  });
}

export async function validateBackendQuery(sql: string): Promise<void> {
  await backendRequest("/api/session/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql }),
  });
}
