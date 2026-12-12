import { useState } from "react";
import { canvasFpsReading } from "../DuckDBStats/CanvasFrameStats";
import { Settings } from "lucide-react";
import {
  EditSubmenu,
  KeyboardShortcutsMenuItem,
  TldrawUiButton,
  TldrawUiDropdownMenuCheckboxItem,
  TldrawUiDropdownMenuContent,
  TldrawUiDropdownMenuRoot,
  TldrawUiDropdownMenuTrigger,
  TldrawUiMenuActionItem,
  TldrawUiMenuContextProvider,
  TldrawUiMenuGroup,
  ToggleDebugModeItem,
  ViewSubmenu,
  useEditor,
  useValue,
} from "tldraw";
import { JustIconsMenuItem } from "./justIcons";
import { getLayoutActionAvailability } from "./canvas/layoutActions";

function CanvasFpsCounter() {
  const reading = useValue(canvasFpsReading);

  return (
    <span
      className="pointer-events-none select-none whitespace-nowrap border-2 border-black bg-white px-1.5 text-xs font-bold tabular-nums"
      aria-label={`Canvas frame rate and longest frame interval: ${reading}`}
    >
      {reading}
    </span>
  );
}

export function CanvasSettingsMenu() {
  const editor = useEditor();
  const isDebugMode = useValue("isDebugMode", () => editor.getInstanceState().isDebugMode, [editor]);
  const [showFps, setShowFps] = useState(() => localStorage.getItem("kavla.showFps") === "true");
  const { canLayout, canFit } = useValue("Layout selection availability", () => getLayoutActionAvailability(editor), [
    editor,
  ]);
  return (
    <>
      <TldrawUiDropdownMenuRoot id="main menu">
        <TldrawUiDropdownMenuTrigger>
          <TldrawUiButton
            type="icon"
            className="kavla-settings-trigger"
            data-testid="main-menu.button"
            title="Settings"
            aria-label="Settings"
          >
            <Settings size={14} aria-hidden="true" />
            <span className="kavla-control-label">Settings</span>
          </TldrawUiButton>
        </TldrawUiDropdownMenuTrigger>
        <TldrawUiDropdownMenuContent
          className="kavla-settings-menu"
          side="right"
          align="start"
          sideOffset={6}
          alignOffset={0}
        >
          <TldrawUiMenuContextProvider type="menu" sourceId="main-menu">
            <TldrawUiMenuGroup id="basic">
              <EditSubmenu />
              <ViewSubmenu />
              <TldrawUiMenuActionItem actionId="insert-media" />
              <KeyboardShortcutsMenuItem />
            </TldrawUiMenuGroup>
            <TldrawUiMenuGroup id="settings">
              <JustIconsMenuItem />
              <TldrawUiMenuActionItem actionId="layout-kavla-nodes" disabled={!canLayout} />
              <TldrawUiMenuActionItem actionId="fit-query-nodes" disabled={!canFit} />
              <ToggleDebugModeItem />
              {isDebugMode && (
                <TldrawUiDropdownMenuCheckboxItem
                  title="Show FPS counter"
                  checked={showFps}
                  onSelect={() => {
                    localStorage.setItem("kavla.showFps", String(!showFps));
                    setShowFps(!showFps);
                  }}
                >
                  <span className="tlui-button__label">Show FPS counter</span>
                </TldrawUiDropdownMenuCheckboxItem>
              )}
            </TldrawUiMenuGroup>
          </TldrawUiMenuContextProvider>
        </TldrawUiDropdownMenuContent>
      </TldrawUiDropdownMenuRoot>
      {isDebugMode && showFps && <CanvasFpsCounter />}
    </>
  );
}
