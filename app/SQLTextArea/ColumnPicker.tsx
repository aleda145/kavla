import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import type { ChangeSpec } from "@codemirror/state";
import { Check, Search } from "lucide-react";
import { useEditor, useValue, type TLShapeId } from "tldraw";
import {
  columnProjectionChanges,
  moveColumnProjection,
  pickerDocumentChanges,
  pickerExpressionProfile,
  projectionKey,
  savedProjectionName,
  readColumnProjection,
  readRawColumnProjection,
  removeColumnProjections,
  type ColumnProjection,
  type PickerExpression,
} from "./column-projection";
import {
  keyClauseLayout,
  isLocalMode,
  readKeyClause,
  changeKeyList,
  flipSortDirection,
  pickerLabels,
  type PickerMode,
  type KeyRow,
} from "./column-clauses";
import { scopeAt, type PickerScope } from "./picker-scope";
import { multilinePickerChanges } from "./picker-list-layout";
import { allExceptChanges, changeExclusions, explicitColumnChanges, preserveStarOrdinals } from "./column-exclusions";
import { describeQueryExecution } from "./walkSQLDag";
import { sourceFields } from "./picker-fields";
import { getOrderedDependenciesForSQL } from "./sqlDependencies";
import { localLayout } from "./scoped-column-clause";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { usePopupPlacement } from "./usePopupPlacement";
import { getColumnTypeColor } from "../util/column-colors";
import { ColumnDetails } from "./SQLIdentifierHover";

type OpenPicker = (view: EditorView, mode: PickerMode, scopeFrom?: number) => void;

function pickerTitle(mode: PickerMode) {
  if (mode === "select") return "Choose columns";
  if (mode === "using") return "Choose shared join columns";
  if (mode === "windowOrder") return "Choose window sort columns";
  if (mode === "partition") return "Choose window partition columns";
  return `Choose ${pickerLabels[mode]} columns`;
}

class ChooseColumnsWidget extends WidgetType {
  constructor(
    readonly mode: PickerMode,
    readonly open: OpenPicker,
    readonly expanded: boolean,
    readonly scopeFrom?: number
  ) {
    super();
  }

  eq(other: ChooseColumnsWidget) {
    return (
      other.mode === this.mode &&
      other.scopeFrom === this.scopeFrom &&
      other.open === this.open &&
      other.expanded === this.expanded
    );
  }

  updateDOM(button: HTMLElement) {
    if (button.dataset.pickerMode !== this.mode || button.dataset.scopeFrom !== String(this.scopeFrom)) return false;
    button.setAttribute("aria-expanded", String(this.expanded));
    return true;
  }

  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-choose-columns";
    button.dataset.pickerMode = this.mode;
    button.dataset.scopeFrom = String(this.scopeFrom);
    const label = pickerTitle(this.mode);
    button.title = label + " (Alt+Shift+C)";
    button.setAttribute("aria-label", label);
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
      this.open(view, this.mode, this.scopeFrom);
    };
    return button;
  }
}

export function columnPickerExtension(
  plan: ColumnProjection,
  open: OpenPicker,
  active?: PickerMode,
  activeScope?: number
) {
  const anchors: { mode: PickerMode; end: number }[] = [{ mode: "select", end: plan.selectEnd }];
  for (const mode of ["group", "order"] as const) {
    const by = keyClauseLayout(plan, mode).by;
    if (by) anchors.push({ mode, end: by.to });
  }
  const outer = anchors.map(({ mode, end }) =>
    Decoration.widget({ widget: new ChooseColumnsWidget(mode, open, active === mode), side: 1 }).range(end)
  );
  const widgets = Decoration.set(outer, true);
  const localAnchor = (scope: PickerScope, cursor: number) => {
    if (scope.kind === "using") return { mode: "using" as const, end: scope.open.to };
    const order = localLayout(scope, "windowOrder").keyword;
    const mode =
      scope.open.from === activeScope && (active === "partition" || active === "windowOrder")
        ? active
        : order && cursor >= order.from
          ? "windowOrder"
          : "partition";
    return { mode, end: localLayout(scope, mode).by?.to ?? scope.open.to } as const;
  };
  return [
    EditorView.decorations.compute(["doc", "selection"], (state) => {
      if (state.doc.toString() !== plan.sql) return Decoration.none;
      const cursor = state.selection.main.head;
      const scope = scopeAt(plan.scopes, cursor);
      if (!scope) return widgets;
      const { mode, end } = localAnchor(scope, cursor);
      const widget = new ChooseColumnsWidget(mode, open, activeScope === scope.open.from, scope.open.from);
      return Decoration.set([...outer, Decoration.widget({ widget, side: 1 }).range(end)], true);
    }),
    keymap.of([
      {
        key: "Alt-Shift-c",
        run: (view) => {
          if (view.state.doc.toString() !== plan.sql) return false;
          const cursor = view.state.selection.main.head;
          const scope = scopeAt(plan.scopes, cursor);
          if (scope) {
            open(view, localAnchor(scope, cursor).mode, scope.open.from);
            return true;
          }
          const anchor = [...anchors].reverse().find(({ end }) => end <= cursor) ?? anchors[0];
          open(view, anchor.mode);
          return true;
        },
      },
    ]),
  ];
}

type Column = { name: string; type: string };
type PickerRow = Column & {
  label: string;
  expression?: PickerExpression;
  field?: KeyRow["field"];
  skipProfile?: boolean;
};
const bulkButtonClass =
  "rounded-sm border-2 border-black px-2 py-0.5 font-bold outline-none enabled:hover:bg-slate-200 focus-visible:bg-slate-200 disabled:opacity-40";

function columnDropAt(list: HTMLElement | null, x: number, y: number) {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-reorder-row]");
  if (!row || !list?.contains(row)) return null;
  const rect = row.getBoundingClientRect();
  return { target: row.dataset.reorderRow!, after: y >= rect.top + rect.height / 2 };
}

function orderedColumns(
  columns: Column[],
  preferred: string[],
  plan: ColumnProjection,
  expressions: Map<string, PickerExpression>,
  schema?: Column[] | null
) {
  const remaining = new Map<string, PickerRow>();
  const types = new Map(columns.map((column) => [projectionKey(column.name), column.type]));
  for (const column of columns) remaining.set(projectionKey(column.name), { ...column, label: column.name });
  for (const expression of expressions.values()) {
    const index = plan.positions.get(expression.id)?.[0];
    const outputType = index !== undefined && schema?.length === plan.expressionCount ? schema[index].type : undefined;
    const type = outputType ?? types.get(projectionKey(expression.sourceColumn)) ?? "";
    remaining.set(expression.id, { name: expression.id, label: expression.label, type, expression });
  }
  const active = Array.from(plan.projected).flatMap((key) => remaining.get(key) ?? []);
  const order: PickerRow[] = [];
  for (const name of preferred.length || !plan.authored.size ? preferred : plan.projected) {
    const key = projectionKey(name);
    const column = remaining.get(key);
    if (column) {
      order.push(column);
      remaining.delete(key);
    }
  }
  order.push(...remaining.values());
  // SQL owns the order of the checked rows, including after a hand edit or undo.
  let index = 0;
  return order.map((column) => (plan.projected.has(projectionKey(column.name)) ? active[index++] : column));
}

export function ColumnPicker({
  view,
  mode,
  scope,
  changeMode,
  registry,
  shapeId,
  inputId,
  plan: parsed,
  columns,
  close,
}: {
  view: EditorView;
  mode: PickerMode;
  scope?: PickerScope;
  changeMode: (mode: PickerMode) => void;
  registry: SchemaRegistry;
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
  const rangeAnchor = useRef<string | null>(null);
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
  const source = inputId ?? parsed.table;
  const saved = useValue(
    "Column picker order",
    () => {
      const saved = editor.getShape(shapeId)?.meta.columnPickerOrder;
      if (!saved || typeof saved !== "object" || Array.isArray(saved) || saved.source !== source) return {};
      return saved;
    },
    [editor, shapeId, source]
  );
  const sourceStar = parsed.sourceStar;
  const allExcept = mode === "select" && !!sourceStar && (sourceStar.excluded.length > 0 || saved.allExcept === true);
  useEffect(() => {
    rangeAnchor.current = null;
  }, [source, allExcept]);
  const canUseAllExcept = useValue(
    "Can use a live wildcard",
    () => {
      if (mode !== "select" || !inputId || !columns.length || (!sourceStar && parsed.stars.length)) return false;
      const route = describeQueryExecution(
        getOrderedDependenciesForSQL(editor, parsed.sql, shapeId).orderedDependencies
      );
      return !route.sourceNativePreview || route.sourceType === "duckdb" || route.sourceType === "bigquery";
    },
    [editor, shapeId, inputId, columns, parsed, sourceStar, mode]
  );
  const excluded = useMemo(() => new Set(sourceStar?.excluded.map(projectionKey)), [sourceStar]);
  const expandWildcard = saved.expandWildcard === true;
  const plan = useMemo(
    () =>
      (allExcept
        ? readRawColumnProjection(parsed.sql, columns)
        : readColumnProjection(parsed.sql, columns, expandWildcard)) ?? parsed,
    [parsed, columns, expandWildcard, allExcept]
  );
  const preferred = useMemo(
    () =>
      Array.isArray(saved.names)
        ? saved.names.filter((name): name is string => typeof name === "string").map(savedProjectionName)
        : [],
    [saved]
  );
  const hidden = useMemo(() => {
    const entries = new Map<string, PickerExpression>();
    for (const entry of Array.isArray(saved.expressions) ? saved.expressions : []) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { id, label, sql, sourceColumn, aliased } = entry;
      if (
        typeof id === "string" &&
        id.startsWith("\0") &&
        typeof label === "string" &&
        typeof sql === "string" &&
        typeof sourceColumn === "string" &&
        typeof aliased === "boolean"
      ) {
        const name = savedProjectionName(id);
        entries.set(name, { id: name, label, sql, sourceColumn, aliased });
      }
    }
    return entries;
  }, [saved]);
  const expressions = useMemo(() => new Map([...hidden, ...plan.authored]), [hidden, plan]);
  const output = useValue(
    "Query output columns",
    () => {
      const shape = editor.getShape<SQLTextAreaShape>(shapeId);
      const props = shape?.props;
      const schema = props && !props.isDirty && !props.stale && !props.error ? props.outputSchema : null;
      return { table: props?.name ?? "", schema };
    },
    [editor, shapeId]
  );
  const [uncheckedKeys, setUncheckedKeys] = useState(() => new Map<string, KeyRow>());
  const keys = useMemo(
    () => (mode === "select" ? null : readKeyClause(parsed, mode, registry, output.schema, uncheckedKeys, scope)),
    [parsed, mode, registry, output.schema, uncheckedKeys, scope]
  );
  const [localOrder, setLocalOrder] = useState<string[]>();
  const keyOrder = isLocalMode(mode) ? localOrder : mode === "select" ? undefined : saved[mode];
  const ordered = useMemo((): PickerRow[] => {
    if (allExcept && sourceStar) {
      const fallback = columns.length
        ? []
        : sourceFields(parsed.query, registry, undefined, !sourceStar.relation).filter(
            (field) => !sourceStar.relation || field.relation.toLowerCase() === sourceStar.relation.toLowerCase()
          );
      const rows = new Map<string, PickerRow>();
      for (const field of fallback) rows.set(projectionKey(field.name), { ...field, label: field.name, field });
      for (const col of columns) rows.set(projectionKey(col.name), { ...col, label: col.name });
      // An exclusion from an older schema must still be possible to remove.
      for (const name of sourceStar.excluded) {
        if (!rows.has(projectionKey(name))) rows.set(projectionKey(name), { name, label: name, type: "" });
      }
      const formulas = orderedColumns(columns, preferred, plan, expressions, output.schema).filter(
        (row) => row.expression
      );
      return [...rows.values(), ...formulas];
    }
    if (!keys) return orderedColumns(columns, preferred, plan, expressions, output.schema);
    const active = keys.terms.map((term) => term.id);
    const slots = new Set<string>(
      Array.isArray(keyOrder) ? keyOrder.filter((id): id is string => typeof id === "string") : active
    );
    for (const id of keys.rows.keys()) slots.add(id);
    const checked = new Set(active);
    let i = 0;
    return [...slots].filter((id) => keys.rows.has(id)).map((id) => keys.rows.get(checked.has(id) ? active[i++] : id)!);
  }, [columns, preferred, plan, expressions, output.schema, keys, keyOrder, allExcept, sourceStar, parsed, registry]);
  const query = filter.trim().toLowerCase();
  const matches = ordered.filter(
    ({ label, expression }) => label.toLowerCase().includes(query) || expression?.sql.toLowerCase().includes(query)
  );
  const saveOrder = (
    names: string[],
    inactive = hidden,
    keepWildcard = expandWildcard,
    liveStar = saved.allExcept === true
  ) => {
    const shape = editor.getShape(shapeId);
    if (shape)
      editor.updateShape({
        id: shape.id,
        type: shape.type,
        meta: {
          ...shape.meta,
          columnPickerOrder: {
            ...saved,
            source,
            names,
            expressions: [...inactive.values()],
            expandWildcard: keepWildcard,
            allExcept: liveStar,
          },
        },
      });
  };
  const dispatch = (current: ColumnProjection, changes: ChangeSpec, userEvent: string) => {
    const edit = pickerDocumentChanges(current, changes);
    view.dispatch({
      changes: multilinePickerChanges(view.state.doc, edit, mode, scope?.open.from),
      annotations: isolateHistory.of("full"),
      userEvent,
    });
  };
  const saveKeyOrder = (order: string[]) => {
    if (Array.isArray(keyOrder) && order.length === keyOrder.length && order.every((id, i) => id === keyOrder[i]))
      return;
    if (isLocalMode(mode)) {
      setLocalOrder(order);
      return;
    }
    const shape = editor.getShape(shapeId);
    if (shape)
      editor.updateShape({
        id: shape.id,
        type: shape.type,
        meta: { ...shape.meta, columnPickerOrder: { ...saved, source, [mode]: order } },
      });
  };
  const moveColumn = (sql: string, name: string, target: string, after: boolean) => {
    if (allExcept || name === target || view.state.readOnly || view.state.doc.toString() !== sql) return;
    if (keys && mode !== "select") {
      if (keys.sql !== sql) return;
      const order = ordered.map((row) => row.name).filter((id) => id !== name);
      order.splice(order.indexOf(target) + Number(after), 0, name);
      const active = new Set(keys.terms.map((term) => term.id));
      const changes = changeKeyList(
        keys,
        order.filter((id) => active.has(id))
      );
      if (changes.length) dispatch(parsed, changes, "move.column");
      saveKeyOrder(order);
      return;
    }
    const current = readColumnProjection(sql, columns, expandWildcard);
    if (!current || current.table !== plan.table) return;
    const order = orderedColumns(columns, preferred, current, new Map([...hidden, ...current.authored])).map(
      (column) => column.name
    );
    const before = order.indexOf(name);
    if (before < 0 || !order.includes(target)) return;
    order.splice(before, 1);
    const to = order.indexOf(target) + Number(after);
    if (to === before) return;
    order.splice(to, 0, name);
    if (current.projected.has(projectionKey(name))) {
      const down = to > before;
      const crossed = down ? order.slice(before, to).reverse() : order.slice(to + 1, before + 1);
      const anchor = crossed.find((other) => current.projected.has(projectionKey(other)));
      if (anchor) {
        const changes = moveColumnProjection(current.sql, current, name, anchor, down);
        if (!changes.length) return;
        dispatch(current, changes, "move.column");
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
  const columnNames = useMemo(() => ordered.map(({ name }) => name), [ordered]);
  const terms = useMemo(() => new Map(keys?.terms.map((term) => [term.id, term])), [keys]);
  const includedRow = (row: PickerRow) => {
    if (keys) return terms.has(row.name);
    const key = projectionKey(row.name);
    return plan.projected.has(key) || (allExcept && !row.expression && !excluded.has(key));
  };
  const lockedRow = (row: PickerRow) => {
    const key = projectionKey(row.name);
    return !allExcept && !keys && plan.projected.has(key) && !plan.removable.has(key);
  };
  const toAdd = matches.filter((row) => !includedRow(row)).map((row) => row.name);
  const toRemove = matches.filter((row) => includedRow(row) && !lockedRow(row)).map((row) => row.name);
  const addLabel = query ? (allExcept ? "Include matches" : "Select matches") : "All";
  const removeLabel = query ? (allExcept ? "Exclude matches" : "Clear matches") : "None";
  const canMakeExplicit = columns.length
    ? parsed.items.length > 1 || columns.some(({ name }) => !excluded.has(projectionKey(name)))
    : excluded.size === 0;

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
  const changeProjectionStyle = () => {
    const sql = view.state.doc.toString();
    if (view.state.readOnly || sql !== parsed.sql) return;
    const current = sourceStar ? parsed : readColumnProjection(sql, columns);
    if (!current) return;
    const changes = allExcept ? explicitColumnChanges(current, columns) : allExceptChanges(current, columns);
    if (!changes.length && (!current.sourceStar || (allExcept && !canMakeExplicit))) return;
    saveOrder(preferred, hidden, false, !allExcept);
    if (changes.length) dispatch(current, changes, "input.chooseColumns");
  };
  const editColumns = (names: string[], action: "add" | "remove" | "toggle") => {
    if (!names.length) return;
    // Read the current document so consecutive clicks always build on the last edit.
    const sql = view.state.doc.toString();
    if (allExcept) {
      const current = readRawColumnProjection(sql, columns);
      if (!current?.sourceStar || view.state.readOnly) return;
      const available = new Map([...hidden, ...current.authored]);
      const fields = names.filter((name) => !available.has(name));
      const formulas = names.filter((name) => available.has(name));
      const id = projectionKey(names[0]);
      const omitted = new Set(current.sourceStar.excluded.map(projectionKey));
      const included = current.projected.has(id) || (!available.has(id) && !omitted.has(id));
      const remove = action === "remove" || (action === "toggle" && included);
      // A hand-written projection may include a source field separately from the star.
      const starFields = remove ? fields : fields.filter((name) => !current.projected.has(projectionKey(name)));
      const changes: ChangeSpec[] = changeExclusions(current, starFields, remove ? "remove" : "add");
      const inactive = new Map(hidden);
      if (remove) {
        changes.push(...removeColumnProjections(sql, { ...current, sortPositions: [] }, [...fields, ...formulas]));
        for (const id of formulas) if (current.authored.has(id)) inactive.set(id, current.authored.get(id)!);
      } else {
        const added = formulas.filter((name) => !current.projected.has(name));
        changes.push(
          ...columnProjectionChanges(
            sql,
            { ...current, wildcard: false, sortPositions: [] },
            added,
            columnNames,
            available
          )
        );
        for (const id of added) inactive.delete(id);
      }
      if (changes.length) {
        saveOrder(preferred, inactive, false, true);
        dispatch(current, preserveStarOrdinals(current, columns, changes), "input.chooseColumns");
      }
      return;
    }
    if (mode !== "select") {
      const current = readColumnProjection(sql);
      if (!current || view.state.readOnly) return;
      const liveScope =
        scope && current.scopes.find((item) => item.open.from === scope.open.from && item.kind === scope.kind);
      if (isLocalMode(mode) && !liveScope) return;
      const list = readKeyClause(current, mode, registry, output.schema, uncheckedKeys, liveScope);
      const selected = new Set(list.terms.map((term) => term.id));
      const remove = action === "remove" || (action === "toggle" && selected.has(names[0]));
      for (const name of names) {
        if (remove) selected.delete(name);
        else if (list.rows.has(name)) selected.add(name);
      }
      const order = new Set([...columnNames, ...selected]);
      const changes = changeKeyList(
        list,
        [...order].filter((id) => selected.has(id))
      );
      if (changes.length) {
        const inactive = new Map(uncheckedKeys);
        for (const term of list.terms) {
          if (!selected.has(term.id) && term.tokens[0].text !== "ALL") {
            inactive.set(term.id, { ...list.rows.get(term.id)!, insert: term.raw });
          }
        }
        for (const id of selected) inactive.delete(id);
        setUncheckedKeys(inactive);
        saveKeyOrder([...order]);
        dispatch(current, changes, "input.chooseColumns");
      }
      return;
    }
    const current = readColumnProjection(sql, columns, expandWildcard);
    if (!current || current.table !== plan.table || view.state.readOnly) return;
    const available = new Map([...hidden, ...current.authored]);
    const order = orderedColumns(columns, preferred, current, available).map((column) => column.name);
    const valid = new Set(order);
    const remove = action === "remove" || (action === "toggle" && current.projected.has(projectionKey(names[0])));
    const changes = remove
      ? removeColumnProjections(current.sql, current, names)
      : columnProjectionChanges(
          current.sql,
          current,
          names.filter((name) => valid.has(name) && !current.projected.has(projectionKey(name))),
          order,
          available
        );
    if (!changes.length) return;
    // Keep these slots if a manually written projection used a different order.
    const inactive = new Map(hidden);
    for (const name of names) {
      const expression = available.get(name);
      if (remove && expression && current.removable.has(name)) inactive.set(name, expression);
      else if (!remove) inactive.delete(name);
    }
    // Removing the remaining formulas together also leaves the original star selected.
    const keepWildcard = Boolean(
      current.expansion &&
      remove &&
      current.authored.size === names.length &&
      names.every((name) => current.authored.has(name))
    );
    const orderChanged = order.some((name, i) => name !== (preferred[i] ?? columns[i]?.name));
    if (keepWildcard !== expandWildcard || inactive.size !== hidden.size || orderChanged)
      saveOrder(order, inactive, keepWildcard);
    dispatch(current, changes, "input.chooseColumns");
  };

  const clickRow = (row: PickerRow, shift: boolean) => {
    const anchor = shift ? matches.findIndex((match) => match.name === rangeAnchor.current) : -1;
    if (anchor >= 0) {
      const end = matches.indexOf(row);
      const include = includedRow(matches[anchor]);
      const names = matches
        .slice(Math.min(anchor, end), Math.max(anchor, end) + 1)
        .filter((match) => !lockedRow(match) && includedRow(match) !== include)
        .map((match) => match.name);
      editColumns(names, include ? "add" : "remove");
    } else if (!lockedRow(row)) {
      rangeAnchor.current = row.name;
      editColumns([row.name], "toggle");
    }
  };

  return (
    <div
      ref={popup}
      popover="manual"
      role="dialog"
      aria-label={pickerTitle(mode)}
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
          clickRow(matches[0], e.shiftKey);
        }
      }}
    >
      <div role="group" aria-label="SQL clause" className="flex shrink-0 border-b-2 border-black font-mono font-bold">
        {mode === "using" ? (
          <span className="px-2.5 py-1.5">JOIN USING</span>
        ) : (
          (isLocalMode(mode) ? (["partition", "windowOrder"] as const) : (["select", "group", "order"] as const)).map(
            (clause) => (
              <button
                key={clause}
                type="button"
                aria-pressed={mode === clause}
                className={`flex-1 py-1.5 hover:bg-slate-200 focus-visible:bg-slate-200 ${mode === clause ? "bg-yellow-100" : ""}`}
                onClick={() => {
                  if (mode !== clause) changeMode(clause);
                }}
              >
                {pickerLabels[clause]}
              </button>
            )
          )
        )}
      </div>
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
      {allExcept && (
        <p className="shrink-0 border-b border-gray-200 px-2.5 py-1.5 text-slate-700">
          New source columns are included automatically, in source order.
        </p>
      )}
      <div
        ref={list}
        className="min-h-0 overflow-y-auto overscroll-contain p-1"
        onScroll={() => {
          cancelClose();
          setProfileRow(null);
        }}
      >
        {matches.map((row) => {
          const { name, label, type, expression, field, skipProfile } = row;
          const term = terms.get(name);
          const included = includedRow(row);
          const locked = lockedRow(row);
          let action = included ? `Remove ${label}` : `Add ${label}`;
          if (allExcept && !expression) action = `${included ? "Exclude" : "Include"} ${label}`;
          else if (locked) action = `Edit ${label} in SQL`;
          else if (!keys && included && plan.expressionCount === 1) action = "Restore all columns (*)";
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
                aria-label={label}
                aria-description={`${action}. Shift-click to apply the previous row selection to a range.${allExcept ? "" : " Drag to reorder, or press Alt and an arrow key."}`}
                aria-keyshortcuts={allExcept ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
                title={`${action} · Shift-click for a range`}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  suppressClick.current = false;
                  if (allExcept) return;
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
                  if (allExcept || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                  event.preventDefault();
                  const down = event.key === "ArrowDown";
                  const target = matches[matches.findIndex((column) => column.name === name) + (down ? 1 : -1)];
                  if (target) moveColumn(view.state.doc.toString(), name, target.name, down);
                }}
                onClick={(event) => {
                  if (event.detail && suppressClick.current) return;
                  clickRow(row, event.shiftKey);
                }}
                className={`flex min-w-0 flex-1 ${allExcept ? "touch-pan-y" : "touch-none"} select-none items-center gap-2 rounded-sm px-1.5 py-1.5 text-left font-mono outline-none hover:bg-slate-200 focus-visible:bg-slate-200 ${drag?.name === name ? "cursor-grabbing" : "cursor-pointer"} ${locked ? "text-slate-600" : ""}`}
              >
                <span
                  className="flex size-4 shrink-0 items-center justify-center border-2 border-black bg-white"
                  aria-hidden
                >
                  {included && <Check size={12} strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-bold">{label}</span>
                  {expression?.aliased && (
                    <span className="block truncate text-[10px] text-slate-600" title={expression.sql}>
                      {expression.sql}
                    </span>
                  )}
                </span>
                <span className={`max-w-24 truncate px-1 text-[10px] ${typeColor || "text-slate-600"}`} title={type}>
                  {type}
                </span>
              </button>
              {(mode === "order" || mode === "windowOrder") && term && (
                <button
                  type="button"
                  aria-label={`Sort ${label} ${term.direction?.text === "DESC" ? "ascending" : "descending"}`}
                  className={bulkButtonClass + " mr-1 font-mono text-[10px]"}
                  onClick={() => {
                    if (view.state.readOnly || view.state.doc.toString() !== parsed.sql) return;
                    dispatch(parsed, flipSortDirection(term, parsed.sql), "input.sortDirection");
                  }}
                >
                  {term.direction?.text === "DESC" ? "DESC" : "ASC"}
                </button>
              )}
              {!skipProfile &&
                profileRow?.dataset.profileColumn === name &&
                (!keys || expression || field?.tableName || name.startsWith("output:")) && (
                  <PickerColumnProfile
                    anchor={profileRow}
                    shapeId={shapeId}
                    inputId={
                      field?.tableName
                        ? (Object.entries(registry).find(([, entry]) => entry.tableName === field.tableName)?.[0] as
                            TLShapeId | undefined)
                        : expression || keys
                          ? shapeId
                          : (inputId ?? shapeId)
                    }
                    column={{
                      name: field?.sourceName ?? field?.name ?? label,
                      type,
                      tableName: field?.tableName ?? (expression || !inputId || keys ? output.table : plan.table),
                    }}
                    expression={expression}
                    plan={plan}
                    order={columnNames}
                    keepOpen={cancelClose}
                    closeSoon={closeProfileSoon}
                  />
                )}
            </div>
          );
        })}
        {!matches.length && (
          <p className="px-2 py-2">
            {mode === "using" && !filter ? "No shared columns available" : "No matching columns"}
          </p>
        )}
      </div>
      <div
        className="flex shrink-0 flex-wrap items-center gap-2 border-t border-gray-200 px-2.5 py-1.5"
        role="group"
        aria-label="Select columns"
      >
        {!query && <span className="font-bold text-slate-600">Select:</span>}
        <button
          type="button"
          disabled={!toAdd.length}
          title={query ? addLabel : "Add all columns"}
          className={bulkButtonClass}
          onClick={() => editColumns(toAdd, "add")}
        >
          {addLabel}
        </button>
        <button
          type="button"
          disabled={!toRemove.length}
          title={query ? removeLabel : "Clear selected columns"}
          className={bulkButtonClass}
          onClick={() => editColumns(toRemove, "remove")}
        >
          {removeLabel}
        </button>
        {(canUseAllExcept || allExcept) && (
          <button
            type="button"
            className={bulkButtonClass + " ml-auto"}
            disabled={allExcept && !canMakeExplicit}
            title={
              allExcept
                ? "List the included source columns explicitly to reorder them"
                : "Keep the current columns and automatically include new source columns"
            }
            onClick={changeProjectionStyle}
          >
            {allExcept ? "Explicit list" : "All except…"}
          </button>
        )}
      </div>
    </div>
  );
}

function PickerColumnProfile({
  anchor,
  shapeId,
  inputId,
  column,
  expression,
  plan,
  order,
  keepOpen,
  closeSoon,
}: {
  anchor: HTMLButtonElement;
  shapeId: TLShapeId;
  inputId?: TLShapeId;
  column: Column & { tableName: string };
  expression?: PickerExpression;
  plan: ColumnProjection;
  order: string[];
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
  const profile = useMemo(
    () => (expression ? pickerExpressionProfile(plan, expression, order) : undefined),
    [plan, expression, order]
  );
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
      <ColumnDetails column={column} tableId={inputId} querySql={profile?.sql} profileName={profile?.name} />
    </div>
  );
}
