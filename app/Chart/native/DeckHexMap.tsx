import { memo, useId, useMemo, useState } from "react";
import { OrbitView } from "@deck.gl/core";
import { SolidPolygonLayer } from "@deck.gl/layers";
import DeckGL from "@deck.gl/react";
import { rgb } from "d3";
import { HexFaces, hexScene } from "./HexColumns";
import { MapBackground } from "./MapBackground";
import type { Mark } from "./ScatterMarks";
import type { ChartData } from "./chart-data";
import type { chartGeometry } from "./geometry";

const view = new OrbitView({ orthographic: true, orbitAxis: "Z" });

export default memo(function DeckHexMap({
  data,
  geometry,
  highlighted,
  width,
  height,
  pixelRatio,
  hover,
  coverage,
  heightScale,
  opacity,
}: {
  data: ChartData;
  geometry: ReturnType<typeof chartGeometry>;
  highlighted: ReadonlySet<Mark> | null;
  width: number;
  height: number;
  pixelRatio: number;
  hover: boolean;
  coverage?: number;
  heightScale?: number;
  opacity: number;
}) {
  const id = useId();
  const [failed, setFailed] = useState(false);
  const { plot, pitch } = geometry;
  const scene = useMemo(() => hexScene(data, geometry, coverage, heightScale), [data, geometry, coverage, heightScale]);
  const layer = useMemo(
    () =>
      new SolidPolygonLayer<(typeof scene.cells)[number]>({
        id: "hexagon-counts",
        data: scene.cells,
        opacity,
        extruded: true,
        getPolygon: (cell) => cell.ground,
        getElevation: (cell) => cell.elevation,
        getFillColor: (cell) => {
          const selected = highlighted?.has(cell.mark);
          const { r, g, b } = rgb(selected ? "#fde047" : cell.color);
          return [r, g, b];
        },
        updateTriggers: { getFillColor: [highlighted] },
      }),
    [scene, highlighted, opacity]
  );

  return (
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      <svg width={width} height={height} style={{ position: "absolute" }}>
        <MapBackground geometry={geometry} hexagons />
        {failed && <HexFaces scene={scene} highlighted={highlighted} opacity={opacity} />}
      </svg>
      {!failed && (
        <DeckGL
          id={id}
          width={width}
          height={height}
          views={view}
          controller={false}
          viewState={{
            target: [
              width / 2 - plot.left - plot.width / 2,
              (plot.top + plot.height / 2 - height / 2) / Math.cos(pitch),
              0,
            ],
            rotationX: 90 - (pitch * 180) / Math.PI,
            rotationOrbit: 0,
            zoom: 0,
          }}
          useDevicePixels={Math.min(4, (window.devicePixelRatio || 1) * Math.max(1, pixelRatio))}
          layers={[layer]}
          onError={(error) => {
            console.warn("Using the SVG hexagon map renderer.", error);
            setFailed(true);
          }}
        />
      )}
      {hover && (
        <svg width={width} height={height} style={{ position: "absolute", inset: 0 }}>
          {scene.cells.map((cell, index) => (
            <polygon key={index} points={cell.silhouette} fill="transparent" pointerEvents="fill">
              <title>
                {cell.mark.count.toLocaleString()} {cell.mark.count === 1 ? "row" : "rows"} in hexagon
              </title>
            </polygon>
          ))}
        </svg>
      )}
    </div>
  );
});
