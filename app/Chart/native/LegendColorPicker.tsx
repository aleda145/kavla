import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { useEditor } from "tldraw";
import { usePopupPlacement } from "../../SQLTextArea/usePopupPlacement";
import { ColorPickerControls } from "../../util/ColorPickerControls";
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
      <ColorPickerControls
        label={label}
        color={color}
        swatches={swatches}
        startChange={() => editor.markHistoryStoppingPoint("change chart group color")}
        onChange={onChange}
        onReset={() => onChange(null)}
      />
    </div>
  );
}
