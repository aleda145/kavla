// Shared by the canvas and its visualization worker. Workers have no access
// to the editor connection or the active document on the main thread.
export function fetchSession(
  url: string,
  init: RequestInit | undefined,
  documentId: string | null,
  token: string | null,
  navigation = false
): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (documentId) headers.set("X-Kavla-Document-ID", documentId);
  if (token) headers.set("X-Kavla-Editor", token);
  const method = init?.method?.toUpperCase() ?? "GET";
  if (method !== "GET" && !navigation && !token) {
    return Promise.reject(
      new Error("This tab is not connected as the canvas editor. Reconnect before making changes.")
    );
  }
  return fetch(url, { credentials: "same-origin", ...init, headers }).catch((error: unknown) => {
    if (error instanceof TypeError)
      throw new Error("Cannot reach the Kavla backend. Reconnect to the server and try again.");
    throw error;
  });
}

export async function requireBackendResponse(response: Response): Promise<Response> {
  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      message = (JSON.parse(body) as { error?: string }).error || body;
    } catch {
      /* Plain-text API error. */
    }
    throw new Error(message || `Kavla server request failed (${response.status})`);
  }
  return response;
}
