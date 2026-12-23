import { memo, useMemo } from "react";
import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import { chartReferenceSize } from "../../SQLTextArea/selected-area-navigation";
import type { GroupColors } from "./appearance";
import { chartYLabel, type ChartData } from "./chart-data";
import { chartGeometry, chartHighlights } from "./geometry";
import { ScatterAxes } from "./ScatterAxes";
import { ScatterMarks } from "./ScatterMarks";
import type { ChartSelection } from "./selection";
import { SeriesMarks } from "./SeriesMarks";

export const ChartReferencePreview = memo(function ChartReferencePreview({
  name,
  relation,
  data,
  selections,
  colors,
  message,
}: {
  name: string;
  relation: ChartRowsRelation;
  data: ChartData | null;
  selections: ChartSelection[];
  colors: GroupColors;
  message: string | null;
}) {
  const size = chartReferenceSize();
  const width = size.width - 4;
  const height = size.height - 4 - 26 - 24; // Border, title and navigation hint.
  // Clustered SQL returns every row, but only rows inside named drawings
  // have a cluster. Keep the unassigned rows in the chart's original colors.
  const key =
    relation.kind === "cluster"
      ? `cluster:${relation.label}`
      : relation.kind === "selection" && relation.drawingId
        ? `area:${relation.drawingId}`
        : "all";
  const geometry = useMemo(() => {
    if (!data) return null;
    const pad = data.kind === "line" || (data.kind === "scatter" && data.plan.mode === "points");
    return chartGeometry(width, height, data.x, data.y, pad);
  }, [data, width, height]);
  const highlights = useMemo(() => {
    if (!data) return null;
    const areas = relation.kind === "clustered" ? selections.filter((area) => area.groupName) : selections;
    return chartHighlights(data, areas, key);
  }, [data, selections, key, relation.kind]);
  const marks = geometry && {
    geometry,
    width,
    height,
    colors,
    renderer: "canvas" as const,
    highlighted: highlights?.marks ?? null,
    solidSelection: true,
    previewing: relation.kind !== "clustered",
  };
  return (
    <div
      className="overflow-hidden rounded-md border-2 border-black bg-white text-xs text-black"
      style={{ ...size, fontFamily: "Inter, sans-serif", pointerEvents: "none" }}
    >
      <div className="h-[26px] truncate border-b-2 border-black bg-pink-100 px-2 py-1 font-extrabold uppercase">
        {name}
      </div>
      <div style={{ position: "relative", height }}>
        {message || !data || !marks ? (
          <div className="flex h-full items-center justify-center whitespace-normal p-3 text-center">
            {message ?? "Loading chart…"}
          </div>
        ) : (
          <>
            {data.kind === "scatter" ? (
              <ScatterMarks {...marks} marks={data.marks} plan={data.plan} />
            ) : (
              <SeriesMarks {...marks} data={data} />
            )}
            <ScatterAxes
              geometry={marks.geometry}
              width={width}
              height={height}
              xLabel={data.x.field + (data.x.type === "log" ? " · log" : "")}
              yLabel={chartYLabel(data) + (data.y.type === "log" ? " · log" : "")}
              xKind={data.xKind}
              categories={data.categories}
              selections={selections.filter((area) => highlights?.outlines?.has(area.drawingId))}
            />
          </>
        )}
      </div>
      <div className="h-6 truncate px-2 py-1 text-[11px] font-semibold">Ctrl/Cmd+click to go to the source chart</div>
    </div>
  );
});
