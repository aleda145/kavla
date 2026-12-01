import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { Check, Search } from "lucide-react";
import { useEditor, useValue, type TLShapeId } from "tldraw";
import {
  columnProjectionChanges,
  moveColumnProjection,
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

function columnDropAt(list: HTMLElement | null, x: number, y: number) {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-reorder-row]");
  if (!row || !list?.contains(row)) return null;
  const rect = row.getBoundingClientRect();
  return { target: row.dataset.reorderRow!, after: y >= rect.top + rect.height / 2 };
}

function orderedColumns(columns: Column[], preferred: string[], plan: ColumnProjection) {
  const remaining = new Map(columns.map((column) => [column.name.toLowerCase(), column]));
  const active = Array.from(plan.projected).flatMap((key) => remaining.get(key) ?? []);
  const order: Column[] = [];
  for (const name of preferred) {
    const key = name.toLowerCase();
    const column = remaining.get(key);
    if (column) {
      order.push(column);
      remaining.delete(key);
    }
  }
  order.push(...remaining.values());
  // SQL owns the order of the checked rows, including after a hand edit or undo.
  let index = 0;
  return order.map((column) => (plan.projected.has(column.name.toLowerCase()) ? active[index++] : column));
}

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
  const [drag, setDrag] = useState<{ name: string; target: string | null; after: boolean } | null>(null);
  const gesture = useRef<{
    id: number;
    x: number;
    y: number;
    time: number;
    scrollTop: number;
    sql: string;
    mode: "pending" | "drag" | "scroll";
  } | null>(null);
  const suppressClick = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const dragging = drag !== null;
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
  const editor = useEditor();
  const source = inputId ?? plan.table;
  const preferred = useValue(
    "Column picker order",
    () => {
      const saved = editor.getShape(shapeId)?.meta.columnPickerOrder;
      if (!saved || typeof saved !== "object" || Array.isArray(saved) || saved.source !== source) return [];
      return Array.isArray(saved.names) ? saved.names.filter((name): name is string => typeof name === "string") : [];
    },
    [editor, shapeId, source]
  );
  const ordered = useMemo(() => orderedColumns(columns, preferred, plan), [columns, preferred, plan]);
  const query = filter.trim().toLowerCase();
  const matches = ordered.filter(({ name }) => name.toLowerCase().includes(query));
  const saveOrder = (names: string[]) => {
    const shape = editor.getShape(shapeId);
    if (shape)
      editor.updateShape({
        id: shape.id,
        type: shape.type,
        meta: { ...shape.meta, columnPickerOrder: { source, names } },
      });
  };
  const moveColumn = (sql: string, name: string, target: string, after: boolean) => {
    if (name === target || view.state.readOnly || view.state.doc.toString() !== sql) return;
    const current = readColumnProjection(sql);
    if (!current || current.table !== plan.table) return;
    const order = orderedColumns(columns, preferred, current).map((column) => column.name);
    const before = order.indexOf(name);
    if (before < 0 || !order.includes(target)) return;
    order.splice(before, 1);
    const to = order.indexOf(target) + Number(after);
    if (to === before) return;
    order.splice(to, 0, name);
    if (current.projected.has(name.toLowerCase())) {
      const down = to > before;
      const crossed = down ? order.slice(before, to).reverse() : order.slice(to + 1, before + 1);
      const anchor = crossed.find((other) => current.projected.has(other.toLowerCase()));
      if (anchor) {
        const changes = moveColumnProjection(sql, current, name, anchor, down);
        if (!changes.length) return;
        view.dispatch({ changes, annotations: isolateHistory.of("full"), userEvent: "move.column" });
      }
    }
    saveOrder(order);
  };
  useEffect(() => {
    const element = list.current;
    if (!dragging || !element) return;
    let frame = 0;
    let previousPoint: typeof pointer.current = null;
    const track = () => {
      const point = pointer.current;
      if (point) {
        const bounds = element.getBoundingClientRect();
        const before = element.scrollTop;
        if (point.x >= bounds.left && point.x <= bounds.right && point.y >= bounds.top && point.y <= bounds.bottom) {
          if (point.y < bounds.top + 20) element.scrollTop -= 6;
          else if (point.y > bounds.bottom - 20) element.scrollTop += 6;
        }
        if (point !== previousPoint || element.scrollTop !== before) {
          const drop = columnDropAt(element, point.x, point.y);
          const target = drop?.target ?? null;
          const after = drop?.after ?? false;
          setDrag((current) =>
            current && (current.target !== target || current.after !== after) ? { ...current, target, after } : current
          );
        }
        previousPoint = point;
      }
      frame = requestAnimationFrame(track);
    };
    frame = requestAnimationFrame(track);
    return () => cancelAnimationFrame(frame);
  }, [dragging]);
  const columnNames = ordered.map(({ name }) => name);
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
    const order = orderedColumns(columns, preferred, current).map((column) => column.name);
    const remove = action === "remove" || (action === "toggle" && current.projected.has(names[0].toLowerCase()));
    const changes = remove
      ? removeColumnProjections(sql, current, names)
      : columnProjectionChanges(
          sql,
          current,
          names.filter((name) => !current.projected.has(name.toLowerCase())),
          order
        );
    if (!changes.length) return;
    // Keep these slots if a manually written projection used a different order.
    if (order.some((name, i) => name !== (preferred[i] ?? columns[i]?.name))) saveOrder(order);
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
        if (e.key === "Escape" && gesture.current) {
          gesture.current = null;
          suppressClick.current = true;
          setDrag(null);
        }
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
        ref={list}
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
            <div key={name} data-reorder-row={name} className="relative flex items-center">
              {drag?.target === name && drag.name !== name && (
                <div
                  aria-hidden
                  className={`pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-black ${drag.after ? "bottom-0" : "top-0"}`}
                />
              )}
              <button
                type="button"
                data-profile-column={name}
                onPointerEnter={(event) => {
                  if (!drag && event.pointerType !== "touch") openProfile(event.currentTarget);
                }}
                onPointerLeave={closeProfileSoon}
                onFocus={(event) => {
                  if (!drag) openProfile(event.currentTarget);
                }}
                onBlur={closeProfileSoon}
                aria-pressed={included}
                aria-label={name}
                aria-description={`${action}. Drag to reorder, or press Alt and an arrow key.`}
                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                title={action}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  suppressClick.current = false;
                  pointer.current = null;
                  gesture.current = {
                    id: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                    time: event.timeStamp,
                    scrollTop: list.current?.scrollTop ?? 0,
                    sql: view.state.doc.toString(),
                    mode: "pending",
                  };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                  const start = gesture.current;
                  if (!start || start.id !== event.pointerId) return;
                  if (start.mode === "pending") {
                    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
                    // A quick touch swipe scrolls. Hold the row briefly to reorder it.
                    start.mode =
                      event.pointerType === "touch" && event.timeStamp - start.time < 250 ? "scroll" : "drag";
                    suppressClick.current = true;
                    cancelClose();
                    setProfileRow(null);
                    if (start.mode === "drag") setDrag({ name, target: name, after: false });
                  }
                  if (start.mode === "drag") pointer.current = { x: event.clientX, y: event.clientY };
                  else if (list.current) list.current.scrollTop = start.scrollTop + start.y - event.clientY;
                }}
                onPointerUp={(event) => {
                  const start = gesture.current;
                  if (!start || start.id !== event.pointerId) return;
                  if (start.mode === "drag") {
                    const drop = columnDropAt(list.current, event.clientX, event.clientY);
                    if (drop) moveColumn(start.sql, name, drop.target, drop.after);
                  }
                  gesture.current = null;
                  setDrag(null);
                }}
                onLostPointerCapture={(event) => {
                  if (gesture.current?.id !== event.pointerId) return;
                  gesture.current = null;
                  suppressClick.current = true;
                  setDrag(null);
                }}
                onKeyDown={(event) => {
                  if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                  event.preventDefault();
                  const down = event.key === "ArrowDown";
                  const target = matches[matches.findIndex((column) => column.name === name) + (down ? 1 : -1)];
                  if (target) moveColumn(view.state.doc.toString(), name, target.name, down);
                }}
                onClick={(event) => {
                  if (event.detail && suppressClick.current) return;
                  if (!locked) editColumns([name], "toggle");
                }}
                className={`flex min-w-0 flex-1 touch-none select-none items-center gap-2 rounded-sm px-1.5 py-1.5 text-left font-mono outline-none hover:bg-slate-200 focus-visible:bg-slate-200 ${drag?.name === name ? "cursor-grabbing" : "cursor-pointer"} ${locked ? "text-slate-600" : ""}`}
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
            </div>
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
