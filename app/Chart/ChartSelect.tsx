import { Check, ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  TldrawUiDropdownMenuContent,
  TldrawUiDropdownMenuItem,
  TldrawUiDropdownMenuRoot,
  TldrawUiDropdownMenuTrigger,
  useEditor,
} from "tldraw";
import { useData } from "../client/useLocalServer";
import { ColumnHoverTooltip } from "../SQLTextArea/ColumnHoverTooltip";
import type { RemoteSourceInfo } from "../SQLTextArea/remote-column-stats";
import { savedQueryResult } from "../SQLTextArea/restoreRemoteQueryView";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import { useExclusivePopup } from "../SQLTextArea/useExclusivePopup";
import { usePopupPlacement } from "../SQLTextArea/usePopupPlacement";
import { getColumnTypeColor } from "../util/column-colors";
import type { ChartShape } from "./chart-shape-types";
import { chartRowLimit, type scatterSource } from "./native/source";

type ChartOption<T> = { value: T; label: string; type?: string; menuLabel?: string };
type ChartSource = NonNullable<ReturnType<typeof scatterSource>>;
type ColumnHover = { anchor: HTMLButtonElement; name: string; type: string };
const typeColor = (type?: string) => (type && getColumnTypeColor(type)) || "bg-white";

function ChartColumnDetails({
  source,
  limit,
  column,
}: {
  source: ChartSource;
  limit: number | null;
  column: ColumnHover;
}) {
  const editor = useEditor();
  const { runRemoteQuery, cancelRemoteQuery } = useData();
  const result = useMemo<RemoteSourceInfo | { error: string }>(() => {
    try {
      const query = editor.getShape<SQLTextAreaShape>(source.id);
      if (!query) throw new Error("The source query no longer exists.");
      // Use the last run, including its execution engine, even if the SQL editor has a draft.
      const { execution, hasBigQuery } = savedQueryResult(editor, query);
      const sql = execution.sql.replace(/;+\s*$/, "");
      return {
        // A federated BigQuery analysis must not inherit auto-run from uploaded files.
        sourceName: execution.sourceName ?? (hasBigQuery ? `query:${source.id}` : "uploaded_files"),
        sourceType: execution.sourceNative ? execution.sourceType : "duckdb",
        fullTableRef: `chart:${source.revision}`,
        tableSql: limit === null ? `${sql}\n` : `SELECT * FROM (\n${sql}\n) AS chart_source${chartRowLimit(limit)}`,
        runRemoteQuery: (payload) =>
          runRemoteQuery({ ...payload, sourceName: execution.sourceName, sourceNative: execution.sourceNative }),
        cancelRemoteQuery,
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [editor, source, limit, runRemoteQuery, cancelRemoteQuery]);
  if ("error" in result) return <div className="w-[280px] border-2 border-black bg-white p-2">{result.error}</div>;
  return (
    <ColumnHoverTooltip columnName={column.name} type={column.type} tableName={source.name} remoteSource={result} />
  );
}

export function ChartSelect<T extends string | null>({
  id,
  chart,
  source,
  pickerOpen,
  title,
  value,
  options,
  onSelect,
  placeholder = "Select...",
  disabled = false,
}: {
  id: string;
  chart: ChartShape;
  source: ChartSource | null | undefined;
  pickerOpen: boolean;
  title: string;
  value: T;
  options: ChartOption<T>[];
  onSelect: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const selected = options.find((option) => option.value === value);
  const label = selected?.label ?? (value === null ? placeholder : disabled ? value : `${value} (unavailable)`);
  const unavailable = disabled || !options.length;
  const [hover, setHover] = useState<ColumnHover | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(closeTimer.current);
  const close = () => {
    cancelClose();
    setHover(null);
  };
  const claimPopup = useExclusivePopup(!!hover, close, "identifier");
  const anchor = hover?.anchor ?? null;
  // Dropdown rows are portaled outside the chart, so resolve the shape by ID.
  const chartElement = anchor && document.getElementById(chart.id);
  const position = usePopupPlacement(anchor, popup, undefined, chartElement);
  useEffect(() => {
    if (!hover) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      clearTimeout(closeTimer.current);
      setHover(null);
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [hover]);

  const openPreview = (button: HTMLButtonElement, option?: ChartOption<T>) => {
    const name = option?.value;
    const type = option?.type;
    cancelClose();
    if (!source || name == null || !type) return close();
    if (hover?.anchor === button && hover.name === name && hover.type === type) return;
    if (claimPopup(button)) setHover({ anchor: button, name, type });
  };
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!pickerOpen && trigger?.matches(":focus-visible")) openPreview(trigger, selected);
    else setHover(null);
    return () => clearTimeout(closeTimer.current);
  }, [pickerOpen, source?.revision, value]);
  const closeSoon = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      if (!anchor?.matches(":hover, :focus-visible") && !popup.current?.matches(":hover")) setHover(null);
    }, 200);
  };
  function previewHandlers(option?: ChartOption<T>) {
    return {
      onPointerEnter(event: PointerEvent<HTMLButtonElement>) {
        if (event.pointerType !== "touch" && !event.buttons) openPreview(event.currentTarget, option);
      },
      onPointerLeave: closeSoon,
      onFocus(event: FocusEvent<HTMLButtonElement>) {
        if (event.currentTarget.matches(":focus-visible")) openPreview(event.currentTarget, option);
      },
    };
  }
  const preview =
    hover &&
    source &&
    createPortal(
      <div
        ref={popup}
        role="dialog"
        aria-label={`${hover.name} column details`}
        className="text-xs font-normal text-black"
        style={{
          position: "fixed",
          ...position,
          maxWidth: "calc(100vw - 16px)",
          maxHeight: "min(350px, calc(100dvh - 16px), var(--popup-available-height, 350px))",
          overflow: "auto",
          overscrollBehavior: "contain",
          pointerEvents: "all",
          zIndex: 1000002,
        }}
        onPointerEnter={cancelClose}
        onPointerLeave={closeSoon}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <ChartColumnDetails key={hover.name} source={source} limit={chart.props.limit} column={hover} />
      </div>,
      document.body
    );
  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className={`kavla-chart__select-trigger ${typeColor(selected?.type)}`}
      aria-labelledby={`${id} ${id}-value`}
      title={selected?.type ? undefined : label}
      {...(!pickerOpen && previewHandlers(selected))}
      onBlur={(event) => {
        if (!popup.current?.contains(event.relatedTarget)) close();
      }}
      onPointerDown={close}
      disabled={unavailable}
    >
      <span id={`${id}-value`}>{label}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  );
  return (
    <div className="kavla-chart__field">
      <span id={id}>{title}</span>
      {unavailable ? (
        trigger
      ) : (
        <TldrawUiDropdownMenuRoot id={id}>
          <TldrawUiDropdownMenuTrigger>{trigger}</TldrawUiDropdownMenuTrigger>
          <TldrawUiDropdownMenuContent className="kavla-chart__select-menu" alignOffset={0} sideOffset={4}>
            {options.map((option) => (
              <TldrawUiDropdownMenuItem key={JSON.stringify(option.value)}>
                <button
                  type="button"
                  className={`kavla-chart__select-option ${typeColor(option.type)}`}
                  {...previewHandlers(option)}
                  onClick={() => onSelect(option.value)}
                >
                  <span>{option.menuLabel ?? option.label}</span>
                  {option.value === value && <Check size={14} aria-label="Selected" />}
                </button>
              </TldrawUiDropdownMenuItem>
            ))}
            {pickerOpen && preview}
          </TldrawUiDropdownMenuContent>
        </TldrawUiDropdownMenuRoot>
      )}
      {!pickerOpen && preview}
    </div>
  );
}
