import { useEffect, useState } from "react";
import { Copy, Loader2, Plug } from "lucide-react";
import { editorToken, useCanvasConnection } from "../canvasConnection";
import { agentClientId, agentRequest, cancelAgentRun, useAgentRuns } from "../localServer/agentRuns";

type Permission = "read" | "edit";
type MCPSettings = { mode: "off" | "unavailable" } | { mode: Permission; url: string; token: string };

const button =
  "flex h-8 cursor-pointer items-center justify-center gap-1 rounded-md border-2 border-black px-2 font-extrabold hover:bg-slate-200 focus-visible:bg-slate-200 disabled:cursor-default disabled:opacity-50";

export function LocalMCPSettings({ mainModel }: { mainModel: string }) {
  const connection = useCanvasConnection();
  const active = useAgentRuns().find((run) => run.mcp);
  const [settings, setSettings] = useState<MCPSettings | null>(null);
  const [permission, setPermission] = useState<Permission>("read");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [showToken, setShowToken] = useState(false);
  const access = settings && "token" in settings ? settings : null;

  useEffect(() => {
    setSettings(null);
    setPermission("read");
    setShowToken(false);
    setFeedback("");
    setError("");
    setBusy(false);
    if (connection.status !== "ready") return;
    const controller = new AbortController();
    void agentRequest<MCPSettings>("mcp", { clientId: agentClientId }, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setSettings(next);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
      });
    return () => controller.abort();
  }, [connection]);

  async function setAccess(mode: Permission | "off") {
    const owner = editorToken();
    setBusy(true);
    setError("");
    setFeedback("");
    setShowToken(false);
    try {
      const next = await agentRequest<MCPSettings>("mcp", { clientId: agentClientId, mode, mainModel });
      if (editorToken() === owner) {
        setSettings(next);
        if (next.mode === "off") setPermission("read");
      }
    } catch (error) {
      if (editorToken() === owner) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (editorToken() === owner) setBusy(false);
    }
  }

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback(`${label} copied.`);
    } catch {
      setFeedback("Clipboard unavailable. Select the URL and reveal the token to copy them manually.");
    }
  }

  function copyConfig(transport: "HTTP" | "stdio") {
    if (!access) return;
    const kavla =
      transport === "HTTP"
        ? { type: "http", url: access.url, headers: { Authorization: `Bearer ${access.token}` } }
        : { command: "kavla", args: ["mcp", access.url], env: { KAVLA_MCP_TOKEN: access.token } };
    void copy(`${transport} config`, JSON.stringify({ mcpServers: { kavla } }, null, 2));
  }

  return (
    <section aria-label="MCP server" className="flex flex-col gap-2 rounded-lg border-2 border-black p-3 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <Plug size={16} strokeWidth={2.5} />
        <strong className="mr-auto text-xs">MCP server</strong>
        {access ? (
          <>
            <strong className="rounded bg-green-100 px-2 py-1">
              {access.mode === "read" ? "Read only" : "Edits and queries"}
            </strong>
            <button
              type="button"
              className={`${button} bg-red-100`}
              disabled={busy}
              onClick={() => void setAccess("off")}
            >
              Turn off MCP
            </button>
          </>
        ) : settings?.mode === "off" ? (
          <>
            <select
              aria-label="MCP permissions"
              className="h-8 rounded-md border-2 border-black bg-white px-1 font-bold"
              value={permission}
              disabled={busy}
              onChange={(event) => setPermission(event.currentTarget.value === "edit" ? "edit" : "read")}
            >
              <option value="read">Read only</option>
              <option value="edit">Edits and queries</option>
            </select>
            <button
              type="button"
              className={`${button} bg-green-100`}
              disabled={busy}
              onClick={() => void setAccess(permission)}
            >
              Enable MCP
            </button>
          </>
        ) : null}
      </div>
      {active && (
        <div className="flex items-center gap-2 rounded-md bg-yellow-100 p-1.5" role="status">
          <Loader2 size={14} className="animate-spin" />
          <strong className="mr-auto">{active.activity}</strong>
          <button
            type="button"
            className={`${button} bg-white`}
            onClick={() => void cancelAgentRun(active.id).catch((error) => setError(String(error)))}
          >
            Stop
          </button>
        </div>
      )}
      {connection.status !== "ready" ? (
        <p>Reconnect to the canvas to enable MCP.</p>
      ) : settings?.mode === "unavailable" ? (
        <p>Start Kavla on localhost to use MCP. Shared network listeners are unsupported.</p>
      ) : settings ? (
        <p>
          A local AI client can read this canvas, including SQL and loaded results, and send data to its provider.{" "}
          {(access?.mode ?? permission) === "edit" && (
            <strong>
              It can also edit shapes, run queries against your sources and use your Agent provider for Lens
              generation.{" "}
            </strong>
          )}
          Only connect a client you trust. Access ends when this tab disconnects.
        </p>
      ) : !error ? (
        <p>Checking MCP access…</p>
      ) : null}
      {access && (
        <>
          <label className="flex flex-col gap-1 font-bold">
            Streamable HTTP URL
            <input
              readOnly
              className="rounded border border-black bg-slate-50 p-1.5 font-mono font-normal"
              value={access.url}
              onFocus={(event) => event.target.select()}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={button} onClick={() => void copy("URL", access.url)}>
              <Copy size={12} /> URL
            </button>
            <button type="button" className={button} onClick={() => void copy("Bearer token", access.token)}>
              <Copy size={12} /> Bearer token
            </button>
            <button type="button" className={button} onClick={() => copyConfig("HTTP")}>
              <Copy size={12} /> HTTP config
            </button>
            <button
              type="button"
              className={button}
              onClick={() => copyConfig("stdio")}
              title="Requires the kavla CLI on your PATH"
            >
              <Copy size={12} /> stdio config
            </button>
            <button
              type="button"
              className="cursor-pointer font-bold underline"
              onClick={() => setShowToken(!showToken)}
            >
              {showToken ? "Hide token" : "Show token"}
            </button>
          </div>
          {showToken && (
            <input
              aria-label="MCP bearer token"
              readOnly
              className="rounded border border-black p-1.5 font-mono"
              value={access.token}
              onFocus={(event) => event.target.select()}
            />
          )}
          <p role="status">{feedback || "Keep the token and copied configuration private."}</p>
        </>
      )}
      {error && (
        <p role="alert" className="text-red-800">
          {error}
        </p>
      )}
    </section>
  );
}
