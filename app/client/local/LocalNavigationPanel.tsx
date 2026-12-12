import { useState } from "react";
import { DefaultNavigationPanel, PORTRAIT_BREAKPOINT, useBreakpoint, useEditor, useValue } from "tldraw";
import { canvasFpsReading } from "../../DuckDBStats/CanvasFrameStats";
import { LocalAssetsDialog } from "./LocalAssetsDialog";
import "./local-navigation-panel.css";

function formatCompactFileSize(fileSize: number): string {
  const megabytes = fileSize / (1024 * 1024);
  if (megabytes === 0) return "0 MB";
  if (megabytes < 0.1) return "<0.1 MB";
  if (megabytes < 999.5) {
    return `${Number(megabytes.toPrecision(3))} MB`;
  }
  return `${Number((megabytes / 1024).toPrecision(3))} GB`;
}

function CanvasFpsCounter() {
  const editor = useEditor();
  const reading = useValue(
    "Canvas FPS counter",
    () => (editor.getInstanceState().isDebugMode ? canvasFpsReading.get() : null),
    [editor]
  );
  if (!reading) return null;

  return (
    <span
      className="kavla-navigation-label kavla-navigation-fps bg-white whitespace-nowrap tabular-nums"
      aria-label={`Canvas frame rate and longest frame interval: ${reading}`}
    >
      {reading}
    </span>
  );
}

export function LocalNavigationPanel({ fileSize }: { fileSize: number | null }) {
  const showNavigation = useBreakpoint() >= PORTRAIT_BREAKPOINT.MOBILE;
  const [assetsOpen, setAssetsOpen] = useState(false);

  return (
    <>
      <div className="kavla-navigation-panel" style={{ bottom: showNavigation ? 0 : "100%" }}>
        <CanvasFpsCounter />
        {showNavigation && fileSize !== null && (
          <button
            type="button"
            aria-label={`View canvas assets. Saved Kavla file size: ${formatCompactFileSize(fileSize)}`}
            aria-haspopup="dialog"
            aria-expanded={assetsOpen}
            onClick={() => setAssetsOpen(true)}
            className="kavla-navigation-label pointer-events-auto cursor-pointer bg-white hover:bg-slate-200 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-black"
            title="Saved canvas size · View and manage assets"
          >
            {formatCompactFileSize(fileSize)}
          </button>
        )}
        {showNavigation && <DefaultNavigationPanel />}
      </div>
      {assetsOpen && <LocalAssetsDialog onClose={() => setAssetsOpen(false)} />}
    </>
  );
}
