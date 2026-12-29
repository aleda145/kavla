import { rgb } from "d3";
import { useEffect, useEffectEvent, useState } from "react";
import {
  atom,
  DefaultColorThemePalette,
  DefaultStylePanel,
  DefaultStylePanelContent,
  ReadonlySharedStyleMap,
  TldrawUiButtonIcon,
  TldrawUiToolbar,
  TldrawUiToolbarButton,
  WeakCache,
  type Atom,
  type Editor,
  type TLEventInfo,
  type TLUiStylePanelProps,
  useEditor,
  useRelevantStyles,
  useValue,
} from "tldraw";
import { defaultChartColor } from "../../Chart/native/appearance";
import { ColorPickerControls } from "../../util/ColorPickerControls";
import { canvasColorStyle, isCanvasColor, isHex, type CanvasColor } from "../canvas/canvasColors";

const storageKey = "kavla.recent-canvas-colors";
const defaults: CanvasColor[] = ["black", defaultChartColor, "red"];

// Four rows, including the expand and custom buttons. Recent custom colors
// displace the lighter variants first.
const palette: CanvasColor[] = [
  ...defaults,
  "grey",
  "white",
  "light-violet",
  "violet",
  "blue",
  "green",
  "yellow",
  "orange",
  "light-blue",
  "light-green",
  "light-red",
];

function hex(color: CanvasColor) {
  return isHex(color) ? color.toLowerCase() : DefaultColorThemePalette.lightMode[color].solid.toLowerCase();
}

function uniqueColors(colors: CanvasColor[]) {
  const values = colors.map(hex);
  return colors.filter((_, index) => values.indexOf(values[index]) === index);
}

function readRecentColors() {
  const saved = localStorage.getItem(storageKey)?.split(",", 3).filter(isCanvasColor) ?? [];
  return uniqueColors([...saved, ...defaults]).slice(0, 3);
}

// tldraw unmounts the color controls for some selections and tools.
// Only the two disclosure buttons change the editor's choice of view.
type ColorView = "recent" | "presets" | "custom";
const colorViews = new WeakCache<Editor, Atom<ColorView>>();

function CanvasColors({ color }: { color: CanvasColor | undefined }) {
  const editor = useEditor();
  const view = colorViews.get(editor, () => atom<ColorView>("canvas color view", "recent"));
  const mode = useValue(view);
  const expanded = mode !== "recent";
  const customOpen = mode === "custom";
  const [recent, setRecent] = useState(readRecentColors);
  const [shown, setShown] = useState(recent);
  const [beforeCustom, setBeforeCustom] = useState(recent);
  const current = color && hex(color);
  const swatches = expanded ? uniqueColors([...shown, ...palette]).slice(0, palette.length) : recent;

  // Keep swatches still while picking. Returning to the canvas refreshes the
  // row and starts a fresh recent slot for the next custom color.
  const pendingChoice = expanded && shown !== recent;
  const finishChoice = useEffectEvent((event: TLEventInfo) => {
    if (event.name !== "pointer_down") return;
    setShown(recent);
    setBeforeCustom(recent);
  });
  useEffect(() => {
    if (!pendingChoice) return;
    editor.on("before-event", finishChoice);
    return () => {
      editor.off("before-event", finishChoice);
    };
  }, [editor, pendingChoice]);

  function startChange() {
    editor.markHistoryStoppingPoint("change canvas color");
  }

  function apply(next: CanvasColor, previous: CanvasColor[]) {
    editor.run(() => {
      if (editor.isIn("select")) editor.setStyleForSelectedShapes(canvasColorStyle, next);
      editor.setStyleForNextShapes(canvasColorStyle, next);
      editor.updateInstanceState({ isChangingStyle: true });
    });
    const colors = uniqueColors([next, ...previous]).slice(0, 3);
    setRecent(colors);
    localStorage.setItem(storageKey, colors.join(","));
    return colors;
  }

  function swatch(item: CanvasColor) {
    const value = hex(item);
    const { r, g, b } = rgb(value);
    const label = item === defaultChartColor ? "Kavla purple" : item;
    return (
      <TldrawUiToolbarButton
        key={item}
        type="icon"
        data-testid={`style.color.${item}`}
        className={Math.min(r, g, b) > 220 ? "kavla-pale-swatch" : undefined}
        title={label}
        aria-label={label}
        aria-pressed={current === value}
        isActive={current === value}
        style={{ color: value }}
        onMouseDown={(event) => {
          // Keep the caret in canvas text, but let the hex input blur.
          const focused = event.currentTarget.ownerDocument.activeElement;
          if (focused instanceof HTMLElement && focused.isContentEditable) event.preventDefault();
        }}
        onClick={() => {
          startChange();
          const colors = apply(item, recent);
          setBeforeCustom(colors);
        }}
      >
        <TldrawUiButtonIcon icon="color" />
      </TldrawUiToolbarButton>
    );
  }

  return (
    <>
      <TldrawUiToolbar label="Color" data-testid="style.color" className="tlui-buttons__grid kavla-canvas-colors">
        {swatches.slice(0, 3).map(swatch)}
        <TldrawUiToolbarButton
          type="icon"
          data-testid="style.color.more"
          title={expanded ? "Fewer colors" : "More colors"}
          aria-label={expanded ? "Fewer colors" : "More colors"}
          aria-expanded={expanded}
          onClick={() => {
            setShown(recent);
            view.set(expanded ? "recent" : "presets");
          }}
        >
          <TldrawUiButtonIcon icon={expanded ? "chevron-up" : "chevron-down"} />
        </TldrawUiToolbarButton>
        {swatches.slice(3).map(swatch)}
        {expanded && (
          <TldrawUiToolbarButton
            type="icon"
            data-testid="style.color.custom"
            title={current ? `Custom color (${current})` : "Custom color"}
            aria-label="Custom color"
            aria-expanded={customOpen}
            isActive={customOpen}
            onClick={() => {
              setBeforeCustom(recent);
              view.set(customOpen ? "presets" : "custom");
            }}
          >
            <span className="kavla-color-wheel" aria-hidden />
          </TldrawUiToolbarButton>
        )}
      </TldrawUiToolbar>
      {customOpen && (
        <div
          className="kavla-canvas-color-picker"
          data-testid="style.color.picker"
          onKeyDown={(event) => event.stopPropagation()}
        >
          <ColorPickerControls
            label="canvas"
            color={current ?? hex(editor.getStyleForNextShape(canvasColorStyle))}
            startChange={startChange}
            onChange={(value) => apply(canvasColorStyle.validate(value), beforeCustom)}
          />
        </div>
      )}
    </>
  );
}

export function LocalStylePanel(props: TLUiStylePanelProps) {
  const styles = useRelevantStyles();
  if (!styles?.get(canvasColorStyle)) return <DefaultStylePanel {...props} />;

  const remaining = new ReadonlySharedStyleMap([...styles].filter(([style]) => style !== canvasColorStyle));
  return (
    <DefaultStylePanel {...props}>
      <CanvasColors color={styles.getAsKnownValue(canvasColorStyle)} />
      <DefaultStylePanelContent styles={remaining} />
    </DefaultStylePanel>
  );
}
