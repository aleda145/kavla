import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { Check, Search } from "lucide-react";
import type { TLShapeId } from "tldraw";
import {
  columnProjectionChanges,
  readColumnProjection,
  removeColumnProjections,
  type ColumnProjection,
} from "./column-projection";
import { usePopupPlacement } from "./usePopupPlacement";
import { getColumnTypeColor } from "../util/column-colors";
import { ColumnDetails } from "./SQLIdentifierHover";

class ChooseColumnsWidget extends WidgetType {
  constructor(
    readonly open: (view: EditorView) => void,
    readonly expanded: boolean
  ) {
    super();
  }

  eq(other: ChooseColumnsWidget) {
    return other.open === this.open && other.expanded === this.expanded;
  }

  updateDOM(button: HTMLElement) {
    button.setAttribute("aria-expanded", String(this.expanded));
    return true;
  }

  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-choose-columns";
    button.title = "Choose columns (Alt+Shift+C)";
    button.setAttribute("aria-label", "Choose columns");
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", String(this.expanded));
    button.setAttribute("aria-keyshortcuts", "Alt+Shift+C");
    const icon = document.createElement("span");
    icon.className = "cm-choose-columns-icon";
    icon.setAttribute("aria-hidden", "true");
    button.append(icon);
    button.onmousedown = (e) => e.preventDefault();
    button.onclick = (e) => {
      e.stopPropagation();
      this.open(view);
    };
    return button;
  }
}

export function columnPickerExtension(
  sql: string,
  selectEnd: number,
  open: (view: EditorView) => void,
  expanded: boolean
) {
  const button = Decoration.widget({ widget: new ChooseColumnsWidget(open, expanded), side: 1 });
  const selectPrefix = sql.slice(0, selectEnd);
  return [
    EditorView.decorations.compute(["doc"], (state) =>
      state.sliceDoc(0, Math.min(selectEnd, state.doc.length)) === selectPrefix
        ? Decoration.set([button.range(selectEnd)])
        : Decoration.none
    ),
    keymap.of([
      {
        key: "Alt-Shift-c",
        run: (view) => {
          const trigger = view.dom.querySelector<HTMLButtonElement>(".cm-choose-columns");
          trigger?.click();
          return Boolean(trigger);
        },
      },
    ]),
  ];
}

type Column = { name: string; type: string };
const bulkButtonClass =
  "rounded-sm border-2 border-black px-2 py-0.5 font-bold outline-none enabled:hover:bg-slate-200 focus-visible:bg-slate-200 disabled:opacity-40";

export function ColumnPicker({
  view,
  shapeId,
  inputId,
  plan,
  columns,
  close,
}: {
  view: EditorView;
  shapeId: TLShapeId;
  inputId?: TLShapeId;
  plan: ColumnProjection;
  columns: Column[];
  close: () => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState("");
  const [profileRow, setProfileRow] = useState<HTMLButtonElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(closeTimer.current);
  const openProfile = (row: HTMLButtonElement) => {
    cancelClose();
    setProfileRow(row);
  };
  const closeProfileSoon = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => setProfileRow(null), 400);
  };
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const matches = columns.filter(({ name }) => name.toLowerCase().includes(filter.trim().toLowerCase()));
  const columnNames = columns.map(({ name }) => name);
  const canAdd = columnNames.some((name) => !plan.projected.has(name.toLowerCase()));
  const canRemove = columnNames.some((name) => plan.removable.has(name.toLowerCase()));

  useLayoutEffect(() => {
    const el = popup.current!;
    // Keep the popup outside the canvas clipping bounds and inside the editor's focus scope.
    el.showPopover();
    search.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || el.contains(target)) return;
      if (view.dom.contains(target) && target.closest(".cm-choose-columns")) return;
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      el.hidePopover();
    };
  }, [view, close]);

  const position = usePopupPlacement(view.dom, popup, shapeId, true);
  const editColumns = (names: string[], action: "add" | "remove" | "toggle") => {
    if (!names.length) return;
    // Read the current document so consecutive clicks always build on the last edit.
    const sql = view.state.doc.toString();
    const current = readColumnProjection(sql);
    if (!current || current.table !== plan.table || view.state.readOnly) return;
    const remove = action === "remove" || (action === "toggle" && current.projected.has(names[0].toLowerCase()));
    const changes = remove
      ? removeColumnProjections(sql, current, names)
      : columnProjectionChanges(
          sql,
          current,
          names.filter((name) => !current.projected.has(name.toLowerCase()))
        );
    if (!changes.length) return;
    view.dispatch({
      changes,
      annotations: isolateHistory.of("full"),
      userEvent: "input.chooseColumns",
    });
  };

  return (
    <div
      ref={popup}
      popover="manual"
      role="dialog"
      aria-label="Choose columns"
      data-column-picker
      data-sql-popup
      data-sql-popup-pinned
      className="fixed m-0 flex flex-col overflow-hidden rounded border-2 border-black bg-white font-sans text-xs text-black"
      style={{
        inset: "auto",
        ...position,
        width: "min(280px, calc(100vw - 16px))",
        maxHeight: "min(360px, calc(100dvh - 16px))",
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter" && e.target === search.current && matches.length === 1) {
          e.preventDefault();
          editColumns([matches[0].name], "toggle");
        }
      }}
    >
      <label className="flex shrink-0 items-center gap-2 border-b-2 border-black bg-gray-100 px-2.5 py-2 focus-within:bg-slate-200">
        <Search size={14} className="shrink-0" aria-hidden />
        <input
          ref={search}
          value={filter}
          onChange={(e) => {
            cancelClose();
            setProfileRow(null);
            setFilter(e.target.value);
          }}
          aria-label="Find columns"
          placeholder="Find columns…"
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-slate-600"
        />
      </label>
      <div
        className="min-h-0 overflow-y-auto overscroll-contain p-1"
        onScroll={() => {
          cancelClose();
          setProfileRow(null);
        }}
      >
        {matches.map(({ name, type }) => {
          const key = name.toLowerCase();
          const included = plan.projected.has(key);
          const locked = included && !plan.removable.has(key);
          const action = locked
            ? `Edit ${name} in SQL`
            : included && plan.expressionCount === 1
              ? "Restore all columns (*)"
              : included
                ? `Remove ${name}`
                : `Add ${name}`;
          const typeColor = getColumnTypeColor(type);
          return (
            <Fragment key={name}>
              <button
                type="button"
                data-profile-column={name}
                onPointerEnter={(event) => {
                  if (event.pointerType !== "touch") openProfile(event.currentTarget);
                }}
                onPointerLeave={closeProfileSoon}
                onFocus={(event) => openProfile(event.currentTarget)}
                onBlur={closeProfileSoon}
                aria-disabled={locked}
                aria-pressed={included}
                aria-label={name}
                title={action}
                onClick={() => {
                  if (!locked) editColumns([name], "toggle");
                }}
                className={`flex w-full items-center gap-2 rounded-sm px-1.5 py-1.5 text-left font-mono outline-none focus-visible:bg-slate-200 ${locked ? "cursor-default text-slate-600" : "cursor-pointer hover:bg-slate-200"}`}
              >
                <span
                  className="flex size-4 shrink-0 items-center justify-center border-2 border-black bg-white"
                  aria-hidden
                >
                  {included && <Check size={12} strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1 truncate font-bold">{name}</span>
                <span className={`max-w-24 truncate px-1 text-[10px] ${typeColor || "text-slate-600"}`} title={type}>
                  {type}
                </span>
              </button>
              {profileRow?.dataset.profileColumn === name && (
                <PickerColumnProfile
                  anchor={profileRow}
                  shapeId={shapeId}
                  inputId={inputId}
                  column={{ name, type, tableName: plan.table }}
                  keepOpen={cancelClose}
                  closeSoon={closeProfileSoon}
                />
              )}
            </Fragment>
          );
        })}
        {!matches.length && <p className="px-2 py-2">No matching columns</p>}
      </div>
      <div
        className="flex shrink-0 items-center gap-2 border-t border-gray-200 px-2.5 py-1.5"
        role="group"
        aria-label="Select columns"
      >
        <span className="font-bold text-slate-600">Select:</span>
        <button
          type="button"
          disabled={!canAdd}
          title="Add all columns"
          className={bulkButtonClass}
          onClick={() => editColumns(columnNames, "add")}
        >
          All
        </button>
        <button
          type="button"
          disabled={!canRemove}
          title="Clear selected columns"
          className={bulkButtonClass}
          onClick={() => editColumns(columnNames, "remove")}
        >
          None
        </button>
      </div>
    </div>
  );
}

function PickerColumnProfile({
  anchor,
  shapeId,
  inputId,
  column,
  keepOpen,
  closeSoon,
}: {
  anchor: HTMLButtonElement;
  shapeId: TLShapeId;
  inputId?: TLShapeId;
  column: Column & { tableName: string };
  keepOpen: () => void;
  closeSoon: () => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = popup.current!;
    element.showPopover();
    return () => element.hidePopover();
  }, []);
  const position = usePopupPlacement(anchor, popup, shapeId);
  return (
    <div
      ref={popup}
      popover="manual"
      role="dialog"
      aria-label={`${column.name} column details`}
      data-sql-popup
      onPointerEnter={keepOpen}
      onPointerLeave={closeSoon}
      onFocus={keepOpen}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeSoon();
      }}
      className="fixed m-0 max-h-[calc(100dvh-16px)] max-w-[calc(100vw-16px)] overflow-auto overscroll-contain bg-transparent p-0"
      style={{ inset: "auto", ...position }}
    >
      <ColumnDetails column={column} tableId={inputId} />
    </div>
  );
}
