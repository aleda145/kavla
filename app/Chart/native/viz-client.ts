import { RepeatedBarKeysError, TooManyBarsError } from "./chart-data.ts";
import { unpackMarks } from "./viz-marks.ts";
import type { VizBackend, VizMessage, VizReply, VizResult, VizTransport } from "./viz-session.ts";

type Consumer = {
  chartId?: string;
  resolve: (result: VizResult) => void;
  reject: (error: unknown) => void;
};

export function createWorkerTransport(
  backend: VizBackend,
  withActivity: <T>(operation: () => Promise<T>) => Promise<T>
): VizTransport {
  const pending = new Map<number, Consumer>();
  let worker: Worker | undefined;
  let disposed = false;

  function stop(error: Error) {
    worker?.terminate();
    worker = undefined;
    for (const consumer of pending.values()) consumer.reject(error);
    pending.clear();
  }

  function cancel(id: number, reason: unknown) {
    const consumer = pending.get(id);
    if (!consumer) return;
    pending.delete(id);
    consumer.reject(reason);
    worker?.postMessage({ kind: "cancel", id } satisfies VizMessage);
  }

  function receive({ data }: MessageEvent<VizReply>) {
    const consumer = pending.get(data.id);
    // A canceled synchronous binning job may finish before it sees cancel.
    if (!consumer) return;
    pending.delete(data.id);
    try {
      if ("error" in data) {
        if (data.canClearColor !== undefined) throw new TooManyBarsError(data.canClearColor);
        if (data.repeated) throw new RepeatedBarKeysError(data.error);
        throw new Error(data.error);
      }
      const { result, values } = data;
      if (values && "plot" in result && result.plot) result.plot.marks = unpackMarks(values, result.plot);
      if ("chain" in result) {
        for (const item of result.chain) {
          if (item.values) item.plot.marks = unpackMarks(item.values, item.plot);
          delete item.values;
        }
      }
      consumer.resolve(result);
    } catch (error) {
      consumer.reject(error);
    }
  }

  // Start lazily. Rendering the provider can be speculative in React.
  function open() {
    if (disposed) throw new Error("The visualization session has closed.");
    if (!worker) {
      const instance = new Worker(new URL("./viz.worker.ts", import.meta.url), {
        type: "module",
        name: "Kavla charts",
      });
      instance.onmessage = receive;
      instance.onerror = (event) => {
        if (instance === worker) stop(new Error(event.message || "The visualization worker failed."));
      };
      instance.onmessageerror = () => {
        if (instance === worker) stop(new Error("Cannot read the visualization worker response."));
      };
      instance.postMessage({ kind: "open", backend } satisfies VizMessage);
      worker = instance;
    }
    return worker;
  }

  return {
    async run(id, task, signal) {
      signal.throwIfAborted();
      const instance = open();
      const abort = () => cancel(id, signal.reason);
      const send = () =>
        new Promise<VizResult>((resolve, reject) => {
          pending.set(id, { chartId: "chartId" in task ? task.chartId : undefined, resolve, reject });
          signal.addEventListener("abort", abort, { once: true });
          instance.postMessage({ kind: "run", id, task } satisfies VizMessage);
        });
      try {
        return await (task.kind === "chain" || task.kind === "link" || task.kind === "linkCount"
          ? send()
          : withActivity(send));
      } finally {
        pending.delete(id);
        signal.removeEventListener("abort", abort);
      }
    },
    settle(chartId, plotId, accepted) {
      worker?.postMessage({ kind: "settle", chartId, plotId, accepted } satisfies VizMessage);
    },
    release(chartId) {
      // Cancel before releasing the slot so a slow query can't repopulate it.
      for (const [id, consumer] of pending) {
        if (consumer.chartId === chartId) cancel(id, new DOMException("Chart released", "AbortError"));
      }
      worker?.postMessage({ kind: "release", chartId } satisfies VizMessage);
    },
    dispose() {
      disposed = true;
      stop(new Error("The visualization session has closed."));
    },
  };
}
