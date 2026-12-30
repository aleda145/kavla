import { rgb } from "d3";
import { memo, useMemo } from "react";
import { hexColor } from "./appearance";
import { hexDimensions, hexFootprint } from "./hex-grid";
import type { Mark } from "./ScatterMarks";
import type { ChartData } from "./chart-data";
import type { chartGeometry } from "./geometry";

type Geometry = ReturnType<typeof chartGeometry>;
// One screen unit in the deck.gl orbit camera is one chart pixel at zoom zero.
export function hexScene(data: ChartData, geometry: Geometry, coverage = 0.88, heightScale = 1) {
  const { plot, pitch, maxElevation } = geometry;
  const cos = Math.cos(pitch);
  const sin = Math.sin(pitch);
  const grid = hexDimensions(data);
  const [west, east] = data.x.domain;
  const [south, north] = data.y.domain;
  const cellRadius = (plot.width * grid.radius) / (east - west);
  const maximum = data.marks.reduce((n, mark) => Math.max(n, mark.count), 1);
  const tallest = Math.min(maxElevation, cellRadius * 0.88 * Math.sqrt(maximum));
  // Paint northern cells first so the SVG and browser hit targets have the same occlusion as the GPU.
  const cells = [...data.marks]
    .sort((a, b) => b.y - a.y)
    .map((mark) => {
      const footprint = hexFootprint(west + mark.x * (east - west), south + mark.y * (north - south), grid, coverage);
      const elevation = (tallest * heightScale * mark.count) / maximum;
      const base = footprint.map(([lon, lat]) => [geometry.xScale(lon), geometry.yScale(lat)]);
      const ground: [number, number][] = base.map(([x, y]) => [
        x - plot.left - plot.width / 2,
        (plot.top + plot.height / 2 - y) / cos,
      ]);
      const roof = base.map(([x, y]) => [x, y - sin * elevation]);
      const face = (a: number, b: number) => [base[a], base[b], roof[b], roof[a]].join(" ");
      return {
        mark,
        ground,
        elevation,
        color: hexColor(mark.count, maximum),
        roof: roof.join(" "),
        west: face(3, 4),
        east: face(4, 5),
        silhouette: [roof[0], roof[1], roof[2], roof[3], base[3], base[4], base[5], roof[5]].join(" "),
      };
    });
  return { cells };
}
export type HexScene = ReturnType<typeof hexScene>;

export const HexFaces = memo(function HexFaces({
  scene,
  highlighted,
  opacity,
}: {
  scene: HexScene;
  highlighted: ReadonlySet<Mark> | null;
  opacity?: number;
}) {
  return (
    <g opacity={opacity}>
      {scene.cells.map((cell, index) => {
        const fill = highlighted?.has(cell.mark) ? "#fde047" : cell.color;
        return (
          <g key={index}>
            <polygon points={cell.west} fill={rgb(fill).darker(1.1).formatHex()} />
            <polygon points={cell.east} fill={rgb(fill).darker(0.55).formatHex()} />
            <polygon points={cell.roof} fill={fill} />
          </g>
        );
      })}
    </g>
  );
});

export function HexExport({
  data,
  geometry,
  highlighted,
  coverage,
  heightScale,
  opacity,
}: {
  coverage?: number;
  heightScale?: number;
  opacity?: number;
  data: ChartData;
  geometry: Geometry;
  highlighted: ReadonlySet<Mark> | null;
}) {
  const scene = useMemo(() => hexScene(data, geometry, coverage, heightScale), [data, geometry, coverage, heightScale]);
  return <HexFaces scene={scene} highlighted={highlighted} opacity={opacity} />;
}
