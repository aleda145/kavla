import { useEffect, useId, useRef, useState } from "react";
import { CircleAlert, Loader2, RefreshCw } from "lucide-react";
import { useValue, type Editor } from "tldraw";
import type { DataSourceShape } from "./data-source-types";
import { getSourceSchedule } from "./SourceRefreshRuntime";
import "./data-source-sample.css";

const presets = [
  { seconds: 0, label: "Manual" },
  { seconds: 30, label: "30 sec" },
  { seconds: 300, label: "5 min" },
  { seconds: 3600, label: "1 hr" },
];

function countdown(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

export function DataSourceRefreshControl({ editor, shape }: { editor: Editor; shape: DataSourceShape }) {
  const seconds = shape.props.refreshIntervalSeconds ?? 0;
  const job = useValue("Source schedule", () => getSourceSchedule(editor, shape.id), [editor, shape.id]);
  const status = useValue("Source refresh status", () => job?.status.get(), [job]);
  const nextAt = status?.nextAt;
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(String(seconds || ""));
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!nextAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [nextAt]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  useEffect(() => setCustom(seconds ? String(seconds) : ""), [seconds, open]);

  const setSeconds = (value: number) => {
    if (!job || value === seconds) return;
    editor.markHistoryStoppingPoint("Change source refresh interval");
    editor.updateShape<DataSourceShape>({
      id: shape.id,
      type: "data-source",
      props: { refreshIntervalSeconds: value },
    });
  };
  const timeLeft = nextAt ? countdown(Math.max(0, Math.ceil((nextAt - now) / 1000))) : null;
  let stateLabel = "Manual refresh";
  if (!job) stateLabel = shape.props.isRunning ? "Waiting for source" : "Refresh paused";
  else if (status?.running) stateLabel = "Refreshing…";
  else if (timeLeft) stateLabel = `Next refresh in ${timeLeft}`;
  const title = status?.error ? `Refresh failed. ${stateLabel}` : stateLabel;
  const Icon = status?.running ? Loader2 : status?.error ? CircleAlert : RefreshCw;
  const value = Number(custom);
  const valid = value > 0 && Number.isInteger(value) && Number.isSafeInteger(value * 1000);
  return (
    <div
      ref={root}
      className="kavla-source-sample"
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          setOpen(false);
          toggle.current?.focus();
        }
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        ref={toggle}
        className="kavla-source-sample-tab kavla-source-refresh-tab"
        data-active={seconds > 0}
        data-error={Boolean(status?.error)}
        title={title}
        aria-label={`Source refresh settings. ${title}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
      >
        <Icon size={16} aria-hidden className={status?.running ? "animate-spin" : undefined} />
        <span className="kavla-control-label">{timeLeft ?? "Refresh"}</span>
      </button>
      {open && (
        <section
          id={panelId}
          aria-label="Source refresh settings"
          className="kavla-source-sample-panel kavla-source-refresh-panel"
        >
          <strong>Refresh dataset</strong>
          <p>
            {shape.props.sourceName === "uploaded_files"
              ? "Rereads the file stored in this canvas"
              : "Rereads the source table"}{" "}
            and reruns queries with existing results. Queries with pending edits wait for a manual run.
          </p>
          <div className="kavla-source-refresh-status">
            <strong role={timeLeft ? "timer" : "status"}>{stateLabel}</strong>
            {status?.lastSuccess && <span>Last refreshed at {new Date(status.lastSuccess).toLocaleTimeString()}</span>}
            {status?.error && <span role="alert">Refresh failed. {status.error}</span>}
          </div>
          <button
            type="button"
            className="kavla-source-sample-preset"
            disabled={!job || status?.running}
            onClick={() => void job?.run()}
          >
            Refresh now
          </button>
          <fieldset disabled={!job}>
            <legend>Refresh interval</legend>
            <div className="kavla-source-refresh-presets">
              {presets.map((preset) => (
                <button
                  key={preset.seconds}
                  type="button"
                  className="kavla-source-sample-preset"
                  aria-pressed={seconds === preset.seconds}
                  onClick={() => setSeconds(preset.seconds)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (valid) setSeconds(value);
              }}
            >
              <label htmlFor={`${panelId}-seconds`}>Custom interval (seconds)</label>
              <input
                id={`${panelId}-seconds`}
                type="number"
                min="1"
                step="1"
                required
                value={custom}
                placeholder="Seconds"
                onChange={(event) => setCustom(event.target.value)}
              />
              <button type="submit" className="kavla-source-sample-preset" disabled={!valid || value === seconds}>
                Apply
              </button>
            </form>
          </fieldset>
          <p>While this canvas is open, the timer restarts after each refresh finishes.</p>
        </section>
      )}
    </div>
  );
}
