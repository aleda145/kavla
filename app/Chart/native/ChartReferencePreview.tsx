import { lazy, memo, Suspense, useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import { chartReferenceSize } from "../../SQLTextArea/selected-area-navigation";
import type { GroupColors } from "./appearance";
import { chartYLabel, type ChartData } from "./chart-data";
import { chartGeometry, chartHighlights } from "./geometry";
import { ScatterAxes } from "./ScatterAxes";
import { ScatterMarks } from "./ScatterMarks";
import type { ChartSelection } from "./selection";
import { SeriesMarks } from "./SeriesMarks";

// A SQL hover preview needs a static overview, even when the map itself is offscreen.
const MapBackground = lazy(() => import("./MapBackground").then((m) => ({ default: m.MapBackground })));
const HexExport = lazy(() => import("./HexColumns").then((m) => ({ default: m.HexExport })));

export const ChartReferencePreview = memo(function ChartReferencePreview({
  name,
  relation,
  data,
  selections,
  colors,
  mapOpacity,
  coverage,
  message,
  onGoTo,
}: {
  name: string;
  relation: ChartRowsRelation;
  data: ChartData | null;
  selections: ChartSelection[];
  colors: GroupColors;
  mapOpacity: number;
  coverage: number;
  message: string | null;
  onGoTo: () => void;
}) {
  const size = chartReferenceSize();
  const width = size.width - 4;
  const height = size.height - 4 - 40; // Border and header.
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
    return chartGeometry(
      width,
      height,
      data.x,
      data.y,
      pad,
      data.kind === "map",
      data.plan.mode === "hexagons" ? 0 : undefined
    );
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
      <div className="flex h-10 items-center justify-between gap-2 border-b-2 border-black bg-pink-100 px-2">
        <strong className="truncate font-extrabold uppercase">{name}</strong>
        <button
          type="button"
          className="kavla-scatter__button pointer-events-auto"
          aria-label={`Go to ${name}`}
          onPointerDown={(event) => {
            // Keep the SQL editor mounted until the click reaches the button.
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            onGoTo();
          }}
        >
          <span className="kavla-control-label">Go to</span>
          <ArrowUpRight size={14} aria-hidden />
        </button>
      </div>
      <div style={{ position: "relative", height }}>
        {message || !data || !marks ? (
          <div className="flex h-full items-center justify-center whitespace-normal p-3 text-center">
            {message ?? "Loading chart…"}
          </div>
        ) : (
          <>
            {data.kind === "map" ? (
              <Suspense fallback={null}>
                <svg width={width} height={height} style={{ position: "absolute" }}>
                  <MapBackground geometry={marks.geometry} hexagons={data.plan.mode === "hexagons"} />
                  {data.plan.mode === "hexagons" && (
                    <HexExport
                      geometry={marks.geometry}
                      data={data}
                      highlighted={marks.highlighted}
                      coverage={coverage}
                      opacity={mapOpacity}
                    />
                  )}
                </svg>
                {data.plan.mode !== "hexagons" && (
                  <ScatterMarks {...marks} marks={data.marks} plan={data.plan} opacity={mapOpacity} />
                )}
              </Suspense>
            ) : data.kind === "scatter" ? (
              <ScatterMarks {...marks} marks={data.marks} plan={data.plan} />
            ) : (
              <SeriesMarks {...marks} data={data} />
            )}
            <ScatterAxes
              showAxes={data.plan.mode !== "hexagons"}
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
    </div>
  );
});
