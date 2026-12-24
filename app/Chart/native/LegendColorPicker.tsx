import { hsl } from "d3";
import { CircleCheck } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { useEditor } from "tldraw";
import { usePopupPlacement } from "../../SQLTextArea/usePopupPlacement";
import { useEscapeKey } from "../../util/useEscapeKey";
import { chartPalette } from "./appearance";

const swatches = [
  ...chartPalette,
  "#c4b5fd",
  "#fdba74",
  "#86efac",
  "#93c5fd",
  "#fde047",
  "#fca5a5",
  "#5eead4",
  "#f9a8d4",
  "#5b21b6",
  "#9a3412",
  "#22c55e",
  "#1e40af",
  "#64748b",
  "#000000",
  "#115e59",
  "#9d174d",
];

type ChangeColor = (color: string | null) => void;

export function LegendColorPicker({
  label,
  color,
  onHighlight,
  onChange,
}: {
  label: string;
  color: string;
  onHighlight: (active: boolean) => void;
  onChange?: ChangeColor;
}) {
  const id = useId();
  // Registering a tldraw menu puts a click-capture layer over the whole canvas.
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  useEffect(() => {
    if (!onChange) close();
  }, [onChange, close]);
  const highlightHandlers = {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "touch" && !event.buttons) onHighlight(true);
    },
    onPointerLeave: () => onHighlight(false),
    onPointerCancel: () => onHighlight(false),
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(":focus-visible")) onHighlight(true);
    },
    onBlur: () => onHighlight(false),
  };
  const item = (
    <>
      <i style={{ background: color }} />
      <span className="kavla-chart__legend-label">{label}</span>
    </>
  );
  if (!onChange) {
    return (
      <span className="kavla-chart__legend-item" title={label} tabIndex={0} {...highlightHandlers}>
        {item}
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className="kavla-chart__legend-item"
        {...highlightHandlers}
        title={label}
        aria-label={`Change color for ${label}`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-controls={anchor ? id : undefined}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setAnchor(anchor ? null : event.currentTarget);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {item}
      </button>
      {anchor &&
        createPortal(
          <ColorMenu id={id} anchor={anchor} label={label} color={color} onChange={onChange} close={close} />,
          document.body
        )}
    </>
  );
}

function ColorMenu({
  id,
  anchor,
  label,
  color,
  onChange,
  close,
}: {
  id: string;
  anchor: HTMLButtonElement;
  label: string;
  color: string;
  onChange: ChangeColor;
  close: () => void;
}) {
  const editor = useEditor();
  const panel = useRef<HTMLDivElement>(null);
  const position = usePopupPlacement(anchor, panel, undefined, anchor.closest(".kavla-scatter"));
  const [hex, setHex] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  useEscapeKey(() => {
    close();
    anchor.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const menu = panel.current;
    if (!menu) return;
    const active = menu.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? menu.querySelector("button");
    active?.focus({ preventScroll: true });
    const closeOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !menu.contains(target) && !anchor.contains(target)) close();
    };
    window.addEventListener("pointerdown", closeOutside, true);
    window.addEventListener("focusin", closeOutside, true);
    return () => {
      window.removeEventListener("pointerdown", closeOutside, true);
      window.removeEventListener("focusin", closeOutside, true);
    };
  }, [anchor, close]);
  const startChange = () => editor.markHistoryStoppingPoint("change chart group color");
  function choose(next: string | null) {
    startChange();
    onChange(next);
  }
  return (
    <div
      ref={panel}
      id={id}
      role="dialog"
      aria-label={`Color for ${label}`}
      style={position}
      className="kavla-chart__color-menu"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-2">
        <span className="h-4 w-4 shrink-0 border border-black" style={{ background: color }} />
        <strong className="truncate" title={label}>
          {label}
        </strong>
      </div>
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
              onClick={() => choose(swatch)}
            >
              <span className="grid aspect-square place-items-center" style={{ background: swatch }}>
                {selected && <CircleCheck size={16} fill="white" aria-hidden />}
              </span>
            </button>
          );
        })}
      </div>
      {custom && <ColorGradient color={color} onChange={onChange} startChange={startChange} />}
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="grid h-8 w-8 shrink-0 place-items-center"
          title="Custom color"
          aria-label="Custom color"
          aria-expanded={custom}
          onClick={() => setCustom(!custom)}
        >
          <span className="kavla-chart__color-wheel" aria-hidden />
        </button>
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
            if (/^#?[0-9a-f]{6}$/i.test(value)) choose(`#${value.slice(-6).toLowerCase()}`);
          }}
          onBlur={() => setHex(null)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <button type="button" className="ml-auto px-1 py-1.5" onClick={() => choose(null)}>
          Reset
        </button>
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
  onChange: ChangeColor;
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
        className="kavla-chart__color-gradient"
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
        onKeyDown={(event) => {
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
        className="kavla-chart__hue"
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
