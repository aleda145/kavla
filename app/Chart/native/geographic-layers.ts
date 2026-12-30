import type { Color } from "@deck.gl/core";
import { ScatterplotLayer, SolidPolygonLayer } from "@deck.gl/layers";
import { rgb } from "d3";
import {
  densityOpacity,
  densityScale,
  groupColor,
  groupOpacity,
  hexColor,
  pointStyle,
  type GroupColors,
  type LegendHighlight,
} from "./appearance";
import { hexDimensions, hexFootprint } from "./hex-grid";
import type { ChartData } from "./chart-data";
import type { Mark } from "./ScatterMarks";

export type MapCell = { mark: Mark; polygon: [number, number][]; elevation: number; fill: Color; highlight: Color };
function rgba(value: string, alpha = 1): Color {
  const { r, g, b } = rgb(value);
  return [r, g, b, Math.round(255 * alpha)];
}

export function geographicMarks(
  data: ChartData,
  coverage: number,
  colors: GroupColors,
  legendHighlight?: LegendHighlight
) {
  const { plan, marks } = data;
  const [west, east] = data.x.domain;
  const [south, north] = data.y.domain;
  const position = (mark: Mark): [number, number] => [west + mark.x * (east - west), south + mark.y * (north - south)];
  const cells: MapCell[] = [];
  if (plan.mode === "points") return { cells, position, colors, legendHighlight };
  const max = marks.reduce((n, m) => Math.max(n, m.count), 1);
  const color = densityScale(max);
  const highlight = densityScale(max, true);
  const w = (east - west) / plan.columns;
  const h = (north - south) / plan.rows;
  const grid = hexDimensions(data);
  const binMeters = grid.meters * Math.sqrt(3);
  for (const mark of marks) {
    const [lon, lat] = position(mark);
    if (plan.mode === "hexagons") {
      // Use the footprint of the same geographic lattice that Mosaic aggregated.
      const polygon = hexFootprint(lon, lat, grid, coverage);
      cells.push({
        mark,
        polygon,
        elevation: (binMeters * Math.min(4, Math.sqrt(max)) * mark.count) / max,
        fill: rgba(hexColor(mark.count, max)),
        highlight: rgba("#fde047"),
      });
    } else {
      let left = lon - w / 2;
      for (const group of mark.groups ?? [{ key: null, count: mark.count }]) {
        const right = left + (w * group.count) / mark.count;
        const alpha = mark.groups ? densityOpacity(mark.count, max) * groupOpacity(group.key, legendHighlight) : 1;
        cells.push({
          mark,
          elevation: 0,
          polygon: [
            [left, lat - h / 2],
            [right, lat - h / 2],
            [right, lat + h / 2],
            [left, lat + h / 2],
          ],
          fill: rgba(mark.groups ? groupColor(group.key, colors) : color(mark.count), alpha),
          highlight: rgba(mark.groups ? "#fde047" : highlight(mark.count), alpha),
        });
        left = right;
      }
    }
  }
  return { cells, position, colors, legendHighlight };
}

export function geographicLayer(
  data: ChartData,
  marks: ReturnType<typeof geographicMarks>,
  highlighted: ReadonlySet<Mark> | null,
  heightScale: number,
  opacity: number
) {
  const selected = (mark: Mark) => highlighted?.has(mark);
  if (data.plan.mode !== "points") {
    return new SolidPolygonLayer<MapCell>({
      id: "map-cells",
      data: marks.cells,
      opacity,
      visible: opacity > 0,
      pickable: opacity > 0,
      extruded: data.plan.mode === "hexagons",
      elevationScale: heightScale,
      getPolygon: (cell) => cell.polygon,
      getElevation: (cell) => cell.elevation,
      getFillColor: (cell) => (selected(cell.mark) ? cell.highlight : cell.fill),
      updateTriggers: { getFillColor: [highlighted] },
    });
  }
  const { radius, stroke } = pointStyle(data.marks.length);
  return new ScatterplotLayer<Mark>({
    id: "map-observations",
    data: data.marks,
    opacity,
    visible: opacity > 0,
    pickable: opacity > 0,
    getPosition: marks.position,
    radiusUnits: "pixels",
    getRadius: radius,
    stroked: true,
    lineWidthUnits: "pixels",
    getLineWidth: stroke,
    getFillColor: (m) =>
      selected(m)
        ? [253, 224, 71, 255]
        : rgba(groupColor(m.group, marks.colors), groupOpacity(m.group, marks.legendHighlight)),
    getLineColor: (m) => [0, 0, 0, Math.round(255 * groupOpacity(m.group, marks.legendHighlight))],
    updateTriggers: { getPosition: [data], getFillColor: [highlighted, marks], getLineColor: [marks.legendHighlight] },
  });
}
