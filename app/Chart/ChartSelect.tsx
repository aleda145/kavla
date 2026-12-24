import { Check, ChevronDown, Search, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
} from "react";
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
  const editor = useEditor();
  const [filter, setFilter] = useState("");
  const search = filter.toLowerCase();
  const matches = search ? options.filter((option) => option.label.toLowerCase().includes(search)) : options;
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
    if (!pickerOpen || unavailable) setFilter("");
  }, [pickerOpen, unavailable]);
  // Typing on the trigger can open the menu before Radix sees a trigger click.
  useEffect(() => () => editor.menus.deleteOpenMenu(id), [editor, id, unavailable]);

  function filterColumns(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (unavailable || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    if (event.target instanceof Node && popup.current?.contains(event.target)) return;
    const key = event.key;
    if (key === "Backspace" && filter) {
      setFilter((text) => text.slice(0, -1));
    } else if (key.length === 1 && (key !== " " || filter)) {
      if (!pickerOpen) {
        editor.complete();
        editor.menus.addOpenMenu(id);
      }
      setFilter((text) => text + key);
    } else {
      return;
    }
    // Replace Radix's prefix jump while keeping its arrow, Enter and Escape handling.
    event.preventDefault();
    event.stopPropagation();
  }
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
  useLayoutEffect(() => {
    const menuId = triggerRef.current?.getAttribute("aria-controls");
    const menu = menuId && document.getElementById(menuId);
    if (!menu) return;
    menu.scrollTop = 0;
    const first = menu.querySelector<HTMLButtonElement>(".kavla-chart__select-option");
    (first ?? menu).focus({ preventScroll: true });
    if (first) openPreview(first, matches[0]);
    else close();
  }, [filter]);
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
      aria-description="Type to filter columns"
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
    <div className="kavla-chart__field" onKeyDownCapture={filterColumns}>
      <span id={id}>{title}</span>
      {unavailable ? (
        trigger
      ) : (
        <TldrawUiDropdownMenuRoot id={id}>
          <TldrawUiDropdownMenuTrigger>{trigger}</TldrawUiDropdownMenuTrigger>
          <TldrawUiDropdownMenuContent className="kavla-chart__select-menu" alignOffset={0} sideOffset={4}>
            {filter && (
              <div className="kavla-chart__column-filter">
                <Search size={13} aria-hidden />
                <span role="status">{filter}</span>
                <button
                  type="button"
                  aria-label="Clear column filter"
                  title="Clear filter"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => setFilter("")}
                >
                  <X size={14} aria-hidden />
                </button>
              </div>
            )}
            {!matches.length && (
              <div className="kavla-chart__no-matches" role="status">
                No matching columns
              </div>
            )}
            {matches.map((option) => (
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
