import type { ArrowIPCBytes } from "@uwdata/mosaic-core";
import { explainSelection, type Explanation, type SelectionSearch } from "./explain-selection.ts";
import type { Candidate } from "./selection-ranking.ts";
import type { RankingRequest } from "./selection-ranking.worker.ts";

export type SearchStage = "Sampling rows…" | "Ranking candidate filters…" | "Verifying matches in DuckDB…";
type Progress = (stage: SearchStage) => void;
type Job = {
  controller: AbortController;
  result: Promise<Explanation[]>;
  listeners: Set<Progress>;
  stage: SearchStage;
};

function searchKey({ input, regions, schema, clusterLabel }: SelectionSearch) {
  const first = regions[0];
  const orderedCluster = clusterLabel !== undefined && regions.some((r) => r.groupName !== clusterLabel);
  return JSON.stringify([
    input,
    schema,
    first?.chartId,
    first?.sourceId,
    first?.sourceRevision,
    orderedCluster ? clusterLabel : null,
    regions.map((r) => [
      r.drawingId,
      r.x,
      r.y,
      r.series,
      r.polygon,
      r.holes,
      r.inverted,
      orderedCluster ? r.groupName : null,
    ]),
  ]);
}

async function rankInWorker(request: RankingRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./selection-ranking.worker.ts", import.meta.url), { type: "module" });
  try {
    return await new Promise<Candidate[]>((resolve, reject) => {
      signal.onabort = () => reject(signal.reason);
      worker.onerror = (event) => reject(new Error(event.message || "Selection ranking worker failed."));
      worker.onmessageerror = () => reject(new Error("Could not read the selection ranking."));
      worker.onmessage = (event: MessageEvent<Candidate[]>) => resolve(event.data);
      // The connector may return a view into shared or reusable memory. Transfer an owned sample.
      const bytes = request.bytes;
      const buffers = (Array.isArray(bytes) ? bytes : [bytes]).map((part) =>
        part instanceof ArrayBuffer ? new Uint8Array(part.slice(0)) : new Uint8Array(part)
      );
      worker.postMessage(
        { ...request, bytes: buffers },
        buffers.map((part) => part.buffer)
      );
    });
  } finally {
    signal.onabort = null;
    worker.terminate();
  }
}

export function createSelectionSearchSession(
  readRows: (sql: string, signal: AbortSignal) => Promise<Record<string, unknown>[]>,
  readSample: (sql: string, signal: AbortSignal) => Promise<ArrowIPCBytes>
) {
  const results = new Map<string, Explanation[]>();
  const pending = new Map<string, Job>();
  let disposed = false;

  return {
    async search(search: SelectionSearch, signal: AbortSignal, onProgress: Progress): Promise<Explanation[]> {
      signal.throwIfAborted();
      if (disposed) throw new DOMException("Visualization session closed.", "AbortError");
      const key = searchKey(search);
      const ready = results.get(key);
      if (ready) return ready;
      let job = pending.get(key);
      if (!job) {
        const controller = new AbortController();
        const active = controller.signal;
        const report = (stage: SearchStage) => {
          if (!job || active.aborted) return;
          job.stage = stage;
          job.listeners.forEach((notify) => notify(stage));
        };
        const result = explainSelection(
          async (sql) => {
            active.throwIfAborted();
            report("Verifying matches in DuckDB…");
            return readRows(sql, active);
          },
          search,
          async (sql, columns, axes) => {
            const bytes = await readSample(sql, active);
            report("Ranking candidate filters…");
            return rankInWorker({ bytes, columns, axes }, active);
          }
        )
          .then((rules) => {
            active.throwIfAborted();
            results.set(key, rules);
            if (results.size > 24) results.delete(results.keys().next().value!);
            return rules;
          })
          .finally(() => {
            if (pending.get(key)?.controller === controller) pending.delete(key);
          });
        job = { result, controller, listeners: new Set(), stage: "Sampling rows…" };
        pending.set(key, job);
      }
      const shared = job;
      const notify: Progress = (stage) => {
        if (!signal.aborted) onProgress(stage);
      };
      shared.listeners.add(notify);
      notify(shared.stage);
      let abort: () => void;
      try {
        return await new Promise<Explanation[]>((resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          shared.result.then(resolve, reject);
        });
      } finally {
        signal.removeEventListener("abort", abort!);
        shared.listeners.delete(notify);
        if (shared.listeners.size === 0 && pending.get(key) === shared) {
          pending.delete(key);
          shared.controller.abort();
        }
      }
    },
    dispose() {
      disposed = true;
      for (const job of pending.values()) job.controller.abort();
      pending.clear();
      results.clear();
    },
  };
}
