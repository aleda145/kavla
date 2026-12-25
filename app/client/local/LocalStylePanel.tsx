import { useRef, useState } from "react";
import {
  defaultColorNames,
  DefaultColorThemePalette,
  DefaultStylePanel,
  DefaultStylePanelContent,
  ReadonlySharedStyleMap,
  TldrawUiPopover,
  TldrawUiPopoverContent,
  TldrawUiPopoverTrigger,
  TldrawUiToolbar,
  TldrawUiToolbarButton,
  type TLUiStylePanelProps,
  useEditor,
  useRelevantStyles,
} from "tldraw";
import { defaultChartColor } from "../../Chart/native/appearance";
import { ColorPickerControls } from "../../util/ColorPickerControls";
import { canvasColorStyle, isCanvasColor, isHex, type CanvasColor } from "../canvas/canvasColors";

const storageKey = "kavla.recent-canvas-colors";
const defaults: CanvasColor[] = ["black", defaultChartColor, "red"];

function hex(color: CanvasColor) {
  return isHex(color) ? color.toLowerCase() : DefaultColorThemePalette.lightMode[color].solid.toLowerCase();
}

const palette: CanvasColor[] = [...defaultColorNames, defaultChartColor, "#c4b5fd", "#fde047"];
const swatches = palette.map(hex);

function readRecentColors() {
  const saved = localStorage.getItem(storageKey)?.split(",").filter(isCanvasColor) ?? [];
  return [...new Set([...saved, ...defaults])].slice(0, 3);
}

function CanvasColors({ color, isMobile }: { color: CanvasColor | undefined; isMobile?: boolean }) {
  const editor = useEditor();
  const [recent, setRecent] = useState(readRecentColors);
  const beforeChange = useRef(recent);
  const current = color && hex(color);
  const showCurrent = !!current && !recent.some((item) => hex(item) === current);

  function startChange() {
    editor.markHistoryStoppingPoint("change canvas color");
    beforeChange.current = recent;
  }

  function apply(next: CanvasColor) {
    editor.run(() => {
      if (editor.isIn("select")) editor.setStyleForSelectedShapes(canvasColorStyle, next);
      editor.setStyleForNextShapes(canvasColorStyle, next);
      editor.updateInstanceState({ isChangingStyle: true });
    });
    // During a drag, replace just the newest swatch until the next gesture.
    const colors = [next, ...beforeChange.current.filter((item) => hex(item) !== hex(next))].slice(0, 3);
    setRecent(colors);
    localStorage.setItem(storageKey, colors.join(","));
  }

  return (
    <TldrawUiToolbar label="Color" data-testid="style.color" className="kavla-canvas-colors">
      {recent.map((item) => {
        const value = hex(item);
        const label = item === defaultChartColor ? "Kavla purple" : item;
        return (
          <TldrawUiToolbarButton
            key={item}
            type="icon"
            data-testid={`style.color.${item}`}
            title={label}
            aria-label={label}
            aria-pressed={current === value}
            isActive={current === value}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              startChange();
              apply(item);
            }}
          >
            <span className="kavla-canvas-swatch" style={{ backgroundColor: value }} />
          </TldrawUiToolbarButton>
        );
      })}
      <TldrawUiPopover id="canvas color">
        <TldrawUiPopoverTrigger>
          <TldrawUiToolbarButton
            type="icon"
            data-testid="style.color.custom"
            title={current ? `Custom color (${current})` : "Custom color"}
            aria-label="Custom color"
            isActive={showCurrent}
          >
            <span className="kavla-color-wheel" aria-hidden>
              {showCurrent && <span className="kavla-color-preview" style={{ backgroundColor: current }} />}
            </span>
          </TldrawUiToolbarButton>
        </TldrawUiPopoverTrigger>
        <TldrawUiPopoverContent side={isMobile ? "top" : "left"} align={isMobile ? "end" : "start"}>
          <div
            className="kavla-canvas-color-picker"
            data-testid="style.color.picker"
            onKeyDown={(event) => event.stopPropagation()}
          >
            <ColorPickerControls
              label="canvas"
              color={current ?? hex(editor.getStyleForNextShape(canvasColorStyle))}
              swatches={swatches}
              startChange={startChange}
              onSwatch={(index) => apply(palette[index])}
              onChange={(value) => apply(canvasColorStyle.validate(value))}
            />
          </div>
        </TldrawUiPopoverContent>
      </TldrawUiPopover>
    </TldrawUiToolbar>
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
