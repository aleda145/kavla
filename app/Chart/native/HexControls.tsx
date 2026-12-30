import { useState } from "react";
import { maxHexRadiusMeters } from "./hex-grid";

type Props = {
  radiusMeters?: number;
  autoRadius: boolean;
  coverage: number;
  heightScale: number;
  pitch: number;
  onRadiusChange: (meters: number) => void;
  onAutoRadiusChange: (enabled: boolean) => void;
  onChange: (patch: Record<string, number>) => void;
};

// A logarithmic slider covers neighborhood and world maps. The number field accepts exact meters.
const radiusStops: number[] = [];
for (let magnitude = 1; magnitude <= maxHexRadiusMeters; magnitude *= 10) {
  for (let digit = 1; digit <= 9 && digit * magnitude <= maxHexRadiusMeters; digit++) {
    radiusStops.push(digit * magnitude);
  }
}

export function HexControls({
  radiusMeters,
  autoRadius,
  coverage,
  heightScale,
  pitch,
  onRadiusChange,
  onAutoRadiusChange,
  onChange,
}: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const preview = draft === null ? radiusMeters : Number(draft);
  const meters = preview || 1;
  const sliderIndex = radiusStops.reduce(
    (nearest, stop, index) => (Math.abs(stop - meters) < Math.abs(radiusStops[nearest] - meters) ? index : nearest),
    0
  );
  function commit(value: number) {
    if (Number.isFinite(value) && value >= 1 && value <= maxHexRadiusMeters && value !== radiusMeters)
      onRadiusChange(value);
    setDraft(null);
  }
  return (
    <>
      <div className="kavla-map__radius" title="Distance in meters from the center of a hexagon to a corner">
        <label>
          Radius (m)
          <input
            type="number"
            min={1}
            max={maxHexRadiusMeters}
            step="any"
            value={draft ?? radiusMeters ?? ""}
            placeholder="Auto"
            data-editing-radius={draft !== null ? "true" : undefined}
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
      <label
        className="kavla-map__auto-radius"
        title="Zoom in for smaller hexagons or turn this off to keep the current radius."
      >
        <input
          type="checkbox"
          checked={autoRadius}
          onChange={(event) => onAutoRadiusChange(event.currentTarget.checked)}
        />
        Adjust radius with zoom
      </label>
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
          aria-valuetext={`${heightScale.toFixed(1)}×`}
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
          aria-valuetext={`${Math.round(coverage * 100)}%`}
          onChange={(event) => onChange({ hexCoverage: event.currentTarget.valueAsNumber / 100 })}
        />
      </label>
      <label>
        <span>
          Map tilt <b>{Math.round(pitch)}°</b>
        </span>
        <input
          type="range"
          min={0}
          max={65}
          value={pitch}
          aria-label="Map tilt"
          aria-valuetext={`${Math.round(pitch)}°`}
          onChange={(event) => onChange({ hexPitch: event.currentTarget.valueAsNumber })}
        />
      </label>
    </>
  );
}
