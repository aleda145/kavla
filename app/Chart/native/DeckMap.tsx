import { memo, useId, useMemo, useState } from "react";
import { OrthographicView, type Color } from "@deck.gl/core";
import { ScatterplotLayer, SolidPolygonLayer } from "@deck.gl/layers";
import DeckGL from "@deck.gl/react";
import { rgb } from "d3";
import {
  densityOpacity,
  densityScale,
  groupColor,
  groupOpacity,
  pointStyle,
  type GroupColors,
  type LegendHighlight,
} from "./appearance";
import type { ChartData } from "./chart-data";
import type { chartGeometry } from "./geometry";
import { MapBackground } from "./MapBackground";
import { ScatterMarks, type Mark } from "./ScatterMarks";

const view = new OrthographicView({ flipY: true });
function rgba(color: string, opacity = 1): Color {
  const { r, g, b } = rgb(color);
  return [r, g, b, Math.round(255 * opacity)];
}

export default memo(function DeckMap({
  data,
  colors,
  legendHighlight,
  geometry,
  highlighted,
  width,
  height,
  pixelRatio,
  opacity,
}: {
  data: ChartData;
  colors: GroupColors;
  legendHighlight?: LegendHighlight;
  geometry: ReturnType<typeof chartGeometry>;
  highlighted: ReadonlySet<Mark> | null;
  width: number;
  height: number;
  pixelRatio: number;
  opacity: number;
}) {
  const id = useId();
  const [gpuError, setGpuError] = useState<Error | null>(null);
  const { marks, plan } = data;
  const grouped = data.groups.length > 0;
  const cells = useMemo(() => {
    if (plan.mode !== "density") return [];
    const w = geometry.plot.width / plan.columns;
    const h = geometry.plot.height / plan.rows;
    const max = marks.reduce((n, mark) => Math.max(n, mark.count), 1);
    const color = densityScale(max);
    const selected = densityScale(max, true);
    return marks.flatMap((mark) => {
      const p = geometry.fromAnalytical(mark);
      let left = p.x - w / 2;
      const top = p.y - h / 2;
      return (mark.groups ?? [{ key: null, count: mark.count }]).map((group) => {
        const right = left + w * (group.count / mark.count);
        const polygon = [left, top, right, top, right, top + h, left, top + h];
        left = right;
        const alpha = grouped ? densityOpacity(mark.count, max) * groupOpacity(group.key, legendHighlight) : 1;
        return {
          mark,
          polygon,
          fill: rgba(grouped ? groupColor(group.key, colors) : color(mark.count), alpha),
          highlight: rgba(grouped ? "#fde047" : selected(mark.count), alpha),
        };
      });
    });
  }, [geometry, marks, plan, grouped, colors, legendHighlight]);
  const layer = useMemo(() => {
    const selected = (mark: Mark) => highlighted?.has(mark);
    if (plan.mode === "density")
      return new SolidPolygonLayer<(typeof cells)[number]>({
        id: "map-bins",
        data: cells,
        opacity,
        positionFormat: "XY",
        getPolygon: (cell) => cell.polygon,
        getFillColor: (cell) => (selected(cell.mark) ? cell.highlight : cell.fill),
        updateTriggers: { getFillColor: [highlighted] },
      });
    const { radius, stroke } = pointStyle(marks.length);
    return new ScatterplotLayer<Mark>({
      id: "map-points",
      data: marks,
      opacity,
      getPosition: (mark) => {
        const { x, y } = geometry.fromAnalytical(mark);
        return [x, y];
      },
      radiusUnits: "pixels",
      getRadius: radius,
      stroked: true,
      lineWidthUnits: "pixels",
      getLineWidth: stroke,
      getLineColor: (mark) => [0, 0, 0, Math.round(255 * groupOpacity(mark.group, legendHighlight))],
      getFillColor: (mark) =>
        selected(mark)
          ? [253, 224, 71, 255]
          : rgba(groupColor(mark.group, colors), groupOpacity(mark.group, legendHighlight)),
      updateTriggers: {
        getPosition: [geometry],
        getFillColor: [highlighted, colors, legendHighlight],
        getLineColor: [legendHighlight],
      },
    });
  }, [cells, geometry, colors, legendHighlight, marks, plan, highlighted, opacity]);

  return (
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      <svg width={width} height={height} style={{ position: "absolute" }}>
        <MapBackground geometry={geometry} />
      </svg>
      {gpuError ? (
        <ScatterMarks
          marks={marks}
          geometry={geometry}
          plan={plan}
          highlighted={highlighted}
          width={width}
          height={height}
          renderer="canvas"
          pixelRatio={pixelRatio}
          opacity={opacity}
          colors={colors}
          legendHighlight={legendHighlight}
        />
      ) : (
        <DeckGL
          id={id}
          views={view}
          viewState={{ target: [width / 2, height / 2, 0], zoom: 0 }}
          width={width}
          height={height}
          controller={false}
          useDevicePixels={Math.min(4, (window.devicePixelRatio || 1) * Math.max(1, pixelRatio))}
          layers={[layer]}
          onError={(error) => {
            console.warn("Using the Canvas map renderer.", error);
            setGpuError(error);
          }}
        />
      )}
    </div>
  );
});
