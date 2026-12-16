import { fetchSession, requireBackendResponse } from "../../client/backendHTTP.ts";
import { RepeatedBarKeysError, TooManyBarsError } from "./chart-data.ts";
import { createVisualizationSession } from "./coordinator.ts";
import { packMarks } from "./viz-marks.ts";
import { createVizRuntime } from "./viz-runtime.ts";
import type { VizBackend, VizMessage, VizReply, VizTransport } from "./viz-session.ts";

function openSession({ url, documentId, token }: VizBackend) {
  return createVizRuntime(
    createVisualizationSession(async (sql, signal) => {
      const response = await fetchSession(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/vnd.apache.arrow.stream" },
          body: JSON.stringify({ sql, chart: true }),
          signal,
        },
        documentId,
        token
      );
      await requireBackendResponse(response);
      if (!response.headers.get("Content-Type")?.includes("application/vnd.apache.arrow"))
        throw new Error("Visualization compute must return Arrow IPC. A Parquet or truncated result cannot be used.");
      return new Uint8Array(await response.arrayBuffer());
    })
  );
}

let runtime: VizTransport;
const pending = new Map<number, AbortController>();
const reply = (message: VizReply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

self.onmessage = ({ data }: MessageEvent<VizMessage>) => {
  switch (data.kind) {
    case "open":
      runtime = openSession(data.backend);
      return;
    case "cancel":
      pending.get(data.id)?.abort();
      return;
    case "settle":
      runtime.settle(data.chartId, data.plotId, data.accepted);
      return;
    case "release":
      runtime.release(data.chartId);
      return;
    case "run":
      void run(data);
  }
};

async function run({ id, task }: Extract<VizMessage, { kind: "run" }>) {
  const controller = new AbortController();
  pending.set(id, controller);
  try {
    const result = await runtime.run(id, task, controller.signal);
    if (controller.signal.aborted) return;
    if ("drag" in result && result.drag) {
      const { value } = result.drag;
      const transfer: Transferable[] = [];
      if ("mask" in value) transfer.push(value.mask.buffer);
      else {
        if (value.frame) transfer.push(value.frame.mask.buffer);
        if (value.selected) transfer.push(value.selected.buffer);
      }
      reply({ id, result }, transfer);
      return;
    }
    if ("chain" in result) {
      const transfer: Transferable[] = [];
      for (const item of result.chain) {
        const values = packMarks(item.plot);
        if (!values) continue;
        item.values = values;
        item.plot = { ...item.plot, marks: [] };
        transfer.push(values.buffer);
      }
      reply({ id, result }, transfer);
      return;
    }
    const plot = "plot" in result && result.plot;
    const values = plot && packMarks(plot);
    if (plot && values) {
      reply({ id, result: { plot: { ...plot, marks: [] } }, values }, [values.buffer]);
    } else {
      reply({ id, result });
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      reply({
        id,
        error: error instanceof Error ? error.message : String(error),
        repeated: error instanceof RepeatedBarKeysError,
        canClearColor: error instanceof TooManyBarsError ? error.canClearColor : undefined,
      });
    }
  } finally {
    pending.delete(id);
  }
}
