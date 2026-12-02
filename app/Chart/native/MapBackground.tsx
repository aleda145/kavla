import { memo } from "react";
import type { chartGeometry } from "./geometry";
// Public-domain Natural Earth 1:110m land, v5.1.2, in geographic coordinates.
import land from "./natural-earth-land.json";

const landPath = land.coordinates
  .flatMap((polygon) => polygon.map((ring) => "M" + ring.map(([lon, lat]) => `${lon},${-lat}`).join(" ") + "Z"))
  .join(" ");

export const MapBackground = memo(function MapBackground({
  geometry,
  hexagons = false,
}: {
  geometry: ReturnType<typeof chartGeometry>;
  hexagons?: boolean;
}) {
  const { plot, xScale, yScale } = geometry;
  const [west, east] = xScale.domain();
  const [south, north] = yScale.domain();
  return (
    <svg
      x={plot.left}
      y={plot.top}
      width={plot.width}
      height={plot.height}
      viewBox={`${west} ${-north} ${east - west} ${north - south}`}
      preserveAspectRatio="none"
      overflow="hidden"
    >
      <rect x={west} y={-north} width={east - west} height={north - south} fill={hexagons ? "#203746" : "#e0f2fe"} />
      <path
        d={landPath}
        fill={hexagons ? "#405663" : "#f1f5f9"}
        fillRule="evenodd"
        stroke="#94a3b8"
        strokeWidth={0.75}
        vectorEffect="non-scaling-stroke"
      />
      {hexagons && (
        <g stroke="#cbd5e1" opacity={0.2} strokeWidth={0.7}>
          {xScale.ticks(6).map((lon) => (
            <path key={lon} d={`M${lon} ${-north}V${-south}`} vectorEffect="non-scaling-stroke" />
          ))}
          {yScale.ticks(4).map((lat) => (
            <path key={lat} d={`M${west} ${-lat}H${east}`} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
      )}
    </svg>
  );
});
