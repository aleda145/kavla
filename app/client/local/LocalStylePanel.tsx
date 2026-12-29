import { rgb } from "d3";
import { useEffect, useEffectEvent, useState, type PointerEvent } from "react";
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
const pinned: CanvasColor[] = ["black", "red", defaultChartColor];
const defaultRecents: CanvasColor[] = ["blue", "green", "yellow"];

function hex(color: CanvasColor) {
  return isHex(color) ? color.toLowerCase() : DefaultColorThemePalette.lightMode[color].solid.toLowerCase();
}

function recentColors(colors: CanvasColor[]) {
  const seen = new Set(pinned.map(hex));
  const recent: CanvasColor[] = [];
  for (const color of colors) {
    const value = hex(color);
    if (seen.has(value)) continue;
    seen.add(value);
    recent.push(color);
    if (recent.length === defaultRecents.length) break;
  }
  return recent;
}

function readRecentColors() {
  const saved = localStorage.getItem(storageKey)?.split(",").filter(isCanvasColor) ?? [];
  return recentColors([...saved, ...defaultRecents]);
}

// tldraw unmounts the color controls for some selections and tools.
// Only the two disclosure buttons change the editor's choice of view.
type ColorView = "pinned" | "recent" | "custom";
const colorViews = new WeakCache<Editor, Atom<ColorView>>();

function CanvasColors({ color, isMobile }: { color: CanvasColor | undefined; isMobile?: boolean }) {
  const editor = useEditor();
  const view = colorViews.get(editor, () => atom<ColorView>("canvas color view", "pinned"));
  const mode = useValue(view);
  const expanded = mode !== "pinned";
  const customOpen = mode === "custom";
  const [recent, setRecent] = useState(readRecentColors);
  const [shown, setShown] = useState(recent);
  const [beforeCustom, setBeforeCustom] = useState(recent);
  const current = color && hex(color);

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

  // Like tldraw's style buttons, give pointer users the canvas shortcuts back.
  // Leave the hex field, keyboard navigation and the mobile popover alone.
  function restoreCanvasFocus(event: PointerEvent<HTMLDivElement>) {
    if (isMobile || !event.isPrimary || event.button !== 0) return;
    const active = event.currentTarget.ownerDocument.activeElement;
    if (!event.currentTarget.contains(active) || active?.matches('input[type="text"]')) return;
    editor.getContainer().focus({ preventScroll: true });
  }

  function apply(next: CanvasColor, previous: CanvasColor[]) {
    editor.run(() => {
      if (editor.isIn("select")) editor.setStyleForSelectedShapes(canvasColorStyle, next);
      editor.setStyleForNextShapes(canvasColorStyle, next);
      editor.updateInstanceState({ isChangingStyle: true });
    });
    const colors = recentColors([next, ...previous]);
    if (colors.every((color, index) => color === recent[index])) return recent;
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
      <TldrawUiToolbar
        label="Color"
        data-testid="style.color"
        className="tlui-buttons__grid kavla-canvas-colors"
        onPointerUp={restoreCanvasFocus}
      >
        {pinned.map(swatch)}
        <TldrawUiToolbarButton
          type="icon"
          data-testid="style.color.more"
          title={expanded ? "Fewer colors" : "More colors"}
          aria-label={expanded ? "Fewer colors" : "More colors"}
          aria-expanded={expanded}
          onClick={() => {
            setShown(recent);
            view.set(expanded ? "pinned" : "recent");
          }}
        >
          <TldrawUiButtonIcon icon={expanded ? "chevron-up" : "chevron-down"} />
        </TldrawUiToolbarButton>
        {expanded && (
          <>
            {shown.map(swatch)}
            <TldrawUiToolbarButton
              type="icon"
              data-testid="style.color.custom"
              title={current ? `Custom color (${current})` : "Custom color"}
              aria-label="Custom color"
              aria-expanded={customOpen}
              isActive={customOpen}
              onClick={() => {
                setShown(recent);
                setBeforeCustom(recent);
                view.set(customOpen ? "recent" : "custom");
              }}
            >
              <span className="kavla-color-wheel" aria-hidden />
            </TldrawUiToolbarButton>
          </>
        )}
      </TldrawUiToolbar>
      {customOpen && (
        <div
          className="kavla-canvas-color-picker"
          data-testid="style.color.picker"
          onPointerUp={restoreCanvasFocus}
          onKeyDown={(event) => {
            if (!(event.target instanceof HTMLInputElement) || event.target.type !== "text") return;
            event.stopPropagation();
            if (event.key === "Enter" && !isMobile) editor.getContainer().focus({ preventScroll: true });
          }}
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
      <CanvasColors color={styles.getAsKnownValue(canvasColorStyle)} isMobile={props.isMobile} />
      <DefaultStylePanelContent styles={remaining} />
    </DefaultStylePanel>
  );
}
