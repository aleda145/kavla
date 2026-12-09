import { tableFromIPC } from "apache-arrow";
import type { ArrowIPCBytes } from "@uwdata/mosaic-core";
import { rankRules, type Column } from "./selection-ranking.ts";

export type RankingRequest = { bytes: ArrowIPCBytes; columns: Column[]; axes: string[] };

self.onmessage = ({ data }: MessageEvent<RankingRequest>) => {
  const rows = Array.from(tableFromIPC(data.bytes), (row) => row.toJSON());
  self.postMessage(rankRules(rows, data.columns, new Set(data.axes)));
};
