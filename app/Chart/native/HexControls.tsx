import { useState } from "react";
import { maxHexRadiusMeters } from "./hex-grid";

type Props = {
  radiusMeters?: number;
  coverage: number;
  heightScale: number;
  onChange: (patch: Record<string, number>) => void;
};

// A logarithmic slider covers neighborhood and world maps. The number field accepts exact meters.
const radiusStops: number[] = [];
for (let magnitude = 1; magnitude <= maxHexRadiusMeters; magnitude *= 10) {
  for (let digit = 1; digit <= 9 && digit * magnitude <= maxHexRadiusMeters; digit++) {
    radiusStops.push(digit * magnitude);
  }
}

export function HexControls({ radiusMeters, coverage, heightScale, onChange }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const preview = draft === null ? radiusMeters : Number(draft);
  const meters = preview || 1;
  const sliderIndex = radiusStops.reduce(
    (nearest, stop, index) => (Math.abs(stop - meters) < Math.abs(radiusStops[nearest] - meters) ? index : nearest),
    0
  );
  function commit(value: number) {
    if (Number.isFinite(value) && value >= 1 && value <= maxHexRadiusMeters && value !== radiusMeters)
      onChange({ hexRadiusMeters: value });
    setDraft(null);
  }
  return (
    <div
      className="kavla-map__settings"
      role="group"
      aria-label="Hexagon settings"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="kavla-map__radius" title="Distance in meters from the center of a hexagon to a corner">
        <label>
          Radius (m)
          <input
            type="number"
            min={1}
            max={maxHexRadiusMeters}
            step="any"
            value={draft ?? radiusMeters ?? ""}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onBlur={(event) => {
              if (draft !== null) commit(event.currentTarget.valueAsNumber);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") setDraft(null);
            }}
          />
        </label>
        <input
          type="range"
          min={0}
          max={radiusStops.length - 1}
          step={1}
          aria-label="Hexagon radius"
          disabled={radiusMeters === undefined}
          value={sliderIndex}
          aria-valuetext={`${preview ?? 0} meters`}
          onChange={(event) => setDraft(String(radiusStops[event.currentTarget.valueAsNumber]))}
          onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerUp={() => {
            if (draft !== null) commit(Number(draft));
          }}
          onKeyUp={() => {
            if (draft !== null) commit(Number(draft));
          }}
          onBlur={() => {
            if (draft !== null) commit(Number(draft));
          }}
          onPointerCancel={() => setDraft(null)}
        />
      </div>
      <label title="Scale the height of every column. Zero gives a flat map.">
        <span>
          Height <b>{heightScale.toFixed(1)}×</b>
        </span>
        <input
          type="range"
          min={0}
          max={3}
          step={0.1}
          value={heightScale}
          aria-label="Hexagon height"
          onChange={(event) => onChange({ hexHeight: event.currentTarget.valueAsNumber })}
        />
      </label>
      <label title="Percentage of each cell width filled by its column">
        <span>
          Coverage <b>{Math.round(coverage * 100)}%</b>
        </span>
        <input
          type="range"
          min={25}
          max={100}
          value={Math.round(coverage * 100)}
          aria-label="Hexagon coverage"
          onChange={(event) => onChange({ hexCoverage: event.currentTarget.valueAsNumber / 100 })}
        />
      </label>
    </div>
  );
}
