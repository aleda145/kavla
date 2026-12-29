import { hsl } from "d3";
import { CircleCheck } from "lucide-react";
import { useState, type PointerEvent } from "react";
import "./color-picker.css";

export function ColorPickerControls({
  label,
  color,
  swatches,
  startChange,
  onChange,
  onReset,
}: {
  label: string;
  color: string;
  swatches?: readonly string[];
  startChange: () => void;
  onChange: (color: string) => void;
  onReset?: () => void;
}) {
  const [hex, setHex] = useState<string | null>(null);
  const [custom, setCustom] = useState(!onReset);
  return (
    <div className="kavla-color-controls grid gap-2">
      {swatches && (
        <div className="grid grid-cols-8" role="group" aria-label={`Colors for ${label}`}>
          {swatches.map((swatch) => {
            const selected = color.toLowerCase() === swatch;
            return (
              <button
                type="button"
                key={swatch}
                title={swatch}
                aria-label={swatch}
                aria-pressed={selected}
                className="p-0.5"
                onClick={() => {
                  startChange();
                  onChange(swatch);
                }}
              >
                <span
                  className="grid aspect-square place-items-center border border-black/10"
                  style={{ background: swatch }}
                >
                  {selected && <CircleCheck size={16} fill="white" aria-hidden />}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {custom && <ColorGradient color={color} onChange={onChange} startChange={startChange} />}
      <div className="flex items-center gap-1">
        {onReset ? (
          <button
            type="button"
            className="grid h-8 w-8 shrink-0 place-items-center"
            title="Custom color"
            aria-label="Custom color"
            aria-expanded={custom}
            onClick={() => setCustom(!custom)}
          >
            <span className="kavla-color-wheel" aria-hidden />
          </button>
        ) : (
          <span className="mr-1.5 size-4 rounded-full border border-black/10" style={{ background: color }} />
        )}
        <input
          type="text"
          className="w-20 rounded border-2 border-black px-2 py-1 font-mono select-text"
          aria-label={`Hex color for ${label}`}
          value={hex ?? color}
          maxLength={7}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setHex(value);
            if (/^#?[0-9a-f]{6}$/i.test(value)) {
              startChange();
              onChange(`#${value.slice(-6).toLowerCase()}`);
            }
          }}
          onBlur={() => setHex(null)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {onReset && (
          <button
            type="button"
            className="ml-auto px-1 py-1.5"
            onClick={() => {
              startChange();
              onReset();
            }}
          >
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

type HSV = { hue: number; saturation: number; value: number };

function fromHex(color: string): HSV {
  const { h, s, l } = hsl(color);
  const value = l + (s || 0) * Math.min(l, 1 - l);
  return { hue: h || 0, saturation: value ? 2 * (1 - l / value) : 0, value };
}

function toHex({ hue, saturation, value }: HSV) {
  const lightness = value * (1 - saturation / 2);
  const chroma = Math.min(lightness, 1 - lightness);
  return hsl(hue, chroma ? (value - lightness) / chroma : 0, lightness).formatHex();
}

function clamp(value: number) {
  return Math.max(0, Math.min(1, value));
}

function ColorGradient({
  color,
  onChange,
  startChange,
}: {
  color: string;
  onChange: (color: string) => void;
  startChange: () => void;
}) {
  // Keep the exact handle position through RGB rounding and hue changes on gray or black.
  const [position, setPosition] = useState(() => fromHex(color));
  const current = toHex(position) === color.toLowerCase() ? position : fromHex(color);
  const { hue, saturation, value } = current;
  function update(next: HSV) {
    setPosition(next);
    onChange(toHex(next));
  }
  function pick(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    update({
      hue,
      saturation: clamp((event.clientX - rect.left) / rect.width),
      value: clamp((rect.bottom - event.clientY) / rect.height),
    });
  }
  return (
    <div
      className="grid gap-3 py-1"
      onPointerDownCapture={startChange}
      onKeyDownCapture={(event) => {
        if (event.key.startsWith("Arrow") && !event.repeat) startChange();
      }}
    >
      <div
        className="kavla-color-gradient"
        style={{ backgroundColor: `hsl(${hue} 100% 50%)` }}
        tabIndex={0}
        role="slider"
        aria-label="Saturation and brightness"
        aria-valuenow={Math.round(saturation * 100)}
        aria-valuetext={`${Math.round(saturation * 100)}% saturation, ${Math.round(value * 100)}% brightness`}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          pick(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) pick(event);
        }}
        onKeyUpCapture={(event) => {
          if (event.key.startsWith("Arrow")) event.stopPropagation();
        }}
        onKeyDownCapture={(event) => {
          // tldraw handles native key events before React's bubbling handlers.
          // Adjusting this slider must not also nudge the selected shapes.
          if (event.key !== "Tab" && !event.key.startsWith("Arrow")) return;
          event.stopPropagation();
          const step = event.shiftKey ? 0.1 : 0.01;
          if (event.key === "ArrowLeft") update({ ...current, saturation: clamp(saturation - step) });
          else if (event.key === "ArrowRight") update({ ...current, saturation: clamp(saturation + step) });
          else if (event.key === "ArrowDown") update({ ...current, value: clamp(value - step) });
          else if (event.key === "ArrowUp") update({ ...current, value: clamp(value + step) });
          else return;
          event.preventDefault();
        }}
      >
        <span style={{ left: `${saturation * 100}%`, top: `${(1 - value) * 100}%`, backgroundColor: color }} />
      </div>
      <input
        className="kavla-color-hue"
        type="range"
        aria-label="Hue"
        min={0}
        max={360}
        value={Math.round(hue)}
        onChange={(event) => update({ ...current, hue: event.currentTarget.valueAsNumber })}
      />
    </div>
  );
}
