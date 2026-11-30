import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpDown, ArrowUpToLine } from "lucide-react";
import {
  Box,
  clamp,
  getArrowBindings,
  pointInPolygon,
  STROKE_SIZES,
  track,
  useEditor,
  useValue,
  Vec,
  type Editor,
  type TLArrowShape,
  type TLEventInfo,
  type TLShape,
  type TLShapeId,
} from "tldraw";
import type { SQLResultTableShape } from "../../SQLResultArea/sql-result-table-types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import type { KavlaArrowShapeUtil } from "../KavlaArrowShapeUtil";
import { useJustIcons } from "../justIcons";
import type { LineageDirection } from "./LineageHighlights";

type Focus = { id: TLShapeId; point: Vec };
type Props = {
  onSelect: (id: TLShapeId, direction: LineageDirection) => void;
  highlight: (id: TLShapeId) => ReactNode;
};

function wireAtPointer(editor: Editor, event: PointerEvent): Focus | null {
  if (!(event.target instanceof Element) || !event.target.closest(".tl-canvas") || editor.inputs.isPanning) return null;
  const point = editor.screenToPage({ x: event.clientX, y: event.clientY });
  const tolerance = (event.pointerType === "touch" ? 12 : 6) / editor.getZoomLevel();
  const shapes = editor.getCurrentPageRenderingShapesSorted();
  let closest: TLShapeId | undefined;
  let best = Infinity;
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if (shape.type !== "arrow" || shape.meta.kavlaConnector !== true) continue;
    const arrow = shape as TLArrowShape;
    const stroke = STROKE_SIZES[arrow.props.size] * arrow.props.scale;
    const bounds = editor.getShapePageBounds(shape);
    if (!bounds?.containsPoint(point, tolerance + Math.max(6, stroke * 2) + stroke / 2)) continue;
    const mask = editor.getShapeMask(shape);
    if (mask && !pointInPolygon(point, mask)) continue;
    const util = editor.getShapeUtil(arrow) as KavlaArrowShapeUtil;
    const distance = util.distanceToWire(arrow, point);
    if (distance > tolerance + stroke / 2 || distance >= best) continue;
    const bindings = getArrowBindings(editor, arrow);
    if (!bindings.start || !bindings.end) continue;
    closest = arrow.id;
    best = distance;
  }
  if (!closest || editor.getShapeAtPoint(point, { hitLocked: true, margin: 0 })) return null;
  return { id: closest, point };
}

function getBrushedConnectors(editor: Editor, brush: Box): Focus[] {
  const hits: Focus[] = [];
  const viewport = editor.getViewportPageBounds();
  const left = Math.max(brush.minX, viewport.minX);
  const top = Math.max(brush.minY, viewport.minY);
  const right = Math.min(brush.maxX, viewport.maxX);
  const bottom = Math.min(brush.maxY, viewport.maxY);
  const visibleBrush = viewport.contains(brush)
    ? brush
    : left <= right && top <= bottom
      ? new Box(left, top, right - left, bottom - top)
      : undefined;
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== "arrow" || shape.meta.kavlaConnector !== true || editor.isShapeHidden(shape)) continue;
    const arrow = shape as TLArrowShape;
    const stroke = STROKE_SIZES[arrow.props.size] * arrow.props.scale;
    const bounds = editor.getShapePageBounds(arrow);
    if (
      !bounds
        ?.clone()
        .expandBy(Math.max(6, stroke * 2) + stroke / 2)
        .collides(brush)
    )
      continue;
    const bindings = getArrowBindings(editor, arrow);
    if (!bindings.start || !bindings.end) continue;
    const util = editor.getShapeUtil(arrow) as KavlaArrowShapeUtil;
    const point =
      (visibleBrush && util.getWirePointInBox(arrow, visibleBrush)) ??
      (visibleBrush !== brush ? util.getWirePointInBox(arrow, brush) : undefined);
    if (point) hits.push({ id: arrow.id, point });
  }
  return hits;
}

const menuHeight = 61;
const menuGap = 4;
const wireGap = 6;

function placeMenus(editor: Editor, focuses: Focus[], width: number, height: number, menuWidth: number) {
  const placed: { id: TLShapeId; anchor: Vec; box: Box }[] = [];
  function isFree(box: Box) {
    const padded = box.clone().expandBy(menuGap - 1);
    return placed.every((item) => !item.box.collides(padded));
  }
  for (const { id, point } of focuses) {
    const anchor = editor.pageToViewport(point);
    if (anchor.x < 0 || anchor.y < 0 || anchor.x > width || anchor.y > height) continue;

    const x = clamp(anchor.x - menuWidth / 2, menuGap, Math.max(menuGap, width - menuWidth - menuGap));
    const above = anchor.y - menuHeight - wireGap;
    const y = clamp(
      above < menuGap ? anchor.y + wireGap : above,
      menuGap,
      Math.max(menuGap, height - menuHeight - menuGap)
    );
    const preferred = new Box(x, y, menuWidth, menuHeight);
    let box = preferred;
    if (!isFree(preferred)) {
      // Move a crowded menu to the nearest free slot, keeping it linked to its wire.
      let nearest = Infinity;
      for (let top = menuGap; top + menuHeight <= height - menuGap; top += menuHeight + menuGap) {
        for (let left = menuGap; left + menuWidth <= width - menuGap; left += menuWidth + menuGap) {
          const distance = Math.hypot(left - x, top - y);
          if (distance >= nearest) continue;
          const candidate = new Box(left, top, menuWidth, menuHeight);
          if (!isFree(candidate)) continue;
          box = candidate;
          nearest = distance;
        }
      }
    }
    placed.push({ id, anchor, box });
  }
  return placed;
}

const actions = [
  { direction: "upstream", label: "Up", Icon: ArrowUp },
  { direction: "downstream", label: "Down", Icon: ArrowDown },
  { direction: "all", label: "All", Icon: ArrowUpDown },
] as const;

const jumpActions = [
  { terminal: "start", direction: "upstream", label: "Up", Icon: ArrowUpToLine },
  { terminal: "end", direction: "downstream", label: "Down", Icon: ArrowDownToLine },
] as const;

function getNodeLabel(editor: Editor, shape: TLShape) {
  const { props } = shape;
  if ("title" in props && typeof props.title === "string" && props.title.trim()) return props.title.trim();
  if ("name" in props && typeof props.name === "string" && props.name.trim()) return props.name.trim();
  if (shape.type === "sql-result-table") {
    const { sourceShapeId } = (shape as SQLResultTableShape).props;
    const source = sourceShapeId && editor.getShape<SQLTextAreaShape>(sourceShapeId as TLShapeId);
    const name = source && source.type === "sql-text-area" && source.props.name?.trim();
    return name ? `${name} results` : "Results";
  }
}

export function ConnectorLineageMenu(props: Props) {
  const editor = useEditor();
  const page = useValue(
    "lineage controls page",
    () => (editor.getCurrentToolId() === "select" && !editor.getEditingShapeId() ? editor.getCurrentPageId() : null),
    [editor]
  );
  return page && <PageMenu key={page} {...props} />;
}

const PageMenu = track(function PageMenu({ onSelect, highlight }: Props) {
  const editor = useEditor();
  const [focuses, setFocuses] = useState<Focus[]>([]);
  const pinned = useRef(false);
  const justIcons = useJustIcons();
  const brush = useValue(
    "Connector brush",
    () => (editor.isIn("select.brushing") ? editor.getInstanceState().brush : null),
    [editor]
  );
  const brushedConnectors = useValue(
    "Brushed connectors",
    () => (brush ? getBrushedConnectors(editor, Box.From(brush)) : []),
    [editor, brush]
  );

  useEffect(() => {
    const container = editor.getContainer();
    const ownerDocument = container.ownerDocument;
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    let press: { focus: Focus | null; pointerId: number; x: number; y: number } | null = null;
    const inMenu = (target: EventTarget | null) =>
      target instanceof Element && container.contains(target) && !!target.closest(".kavla-connector-menu");
    function stopLeaving() {
      clearTimeout(leaveTimer);
      leaveTimer = undefined;
    }
    function close() {
      stopLeaving();
      pinned.current = false;
      setFocuses([]);
    }
    function leave() {
      if (!pinned.current && !leaveTimer && !inMenu(ownerDocument.activeElement)) {
        leaveTimer = setTimeout(close, 250);
      }
    }
    function move(event: PointerEvent) {
      if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) {
        press = null;
      }
      if (inMenu(event.target)) {
        stopLeaving();
        return;
      }
      if (pinned.current || event.buttons || event.pointerType === "touch") return;
      if (!(event.target instanceof Node) || !container.contains(event.target)) return;
      const next = wireAtPointer(editor, event);
      if (!next) return leave();
      stopLeaving();
      setFocuses((prev) =>
        prev[0]?.id === next.id && Vec.Dist(prev[0].point, next.point) * editor.getZoomLevel() < 64 ? prev : [next]
      );
    }
    function down(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0) return;
      press = null;
      if (inMenu(event.target) || editor.inputs.isPanning) return;
      const hit =
        event.target instanceof Node && container.contains(event.target) && editor.isIn("select.idle")
          ? wireAtPointer(editor, event)
          : null;
      press = { focus: hit, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    }
    function up(event: PointerEvent) {
      if (press?.pointerId !== event.pointerId) return;
      const { focus: hit, x, y } = press;
      press = null;
      if (
        inMenu(event.target) ||
        editor.inputs.isDragging ||
        editor.inputs.isPanning ||
        Math.hypot(event.clientX - x, event.clientY - y) > 5
      )
        return;
      if (!hit) {
        close();
        return;
      }
      stopLeaving();
      const add = pinned.current && event.shiftKey;
      pinned.current = true;
      setFocuses((prev) => (add ? [...prev.filter(({ id }) => id !== hit.id), hit] : [hit]));
    }
    function cancel(event: PointerEvent) {
      if (press?.pointerId === event.pointerId) press = null;
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    function finishBrush(event: TLEventInfo) {
      if (!editor.isIn("select.brushing") || editor.inputs.isPanning) return;
      const lastBrush = editor.getInstanceState().brush;
      if (!lastBrush) return;
      let box: Box;
      if (event.type === "pointer" && event.name === "pointer_up" && event.button === 0) {
        box = Box.FromPoints([editor.inputs.originPagePoint, editor.screenToPage(event.point)]);
      } else if (event.type === "misc" && event.name === "complete") {
        box = Box.From(lastBrush);
      } else {
        return;
      }
      const hits = getBrushedConnectors(editor, box);
      if (!hits.length) {
        if (!pinned.current) close();
        return;
      }
      stopLeaving();
      pinned.current = true;
      setFocuses(hits);
    }
    ownerDocument.addEventListener("pointermove", move, true);
    ownerDocument.addEventListener("pointerdown", down, true);
    ownerDocument.addEventListener("pointerup", up, true);
    ownerDocument.addEventListener("pointercancel", cancel, true);
    container.addEventListener("pointerleave", leave);
    container.addEventListener("keydown", key, true);
    editor.on("before-event", finishBrush);
    return () => {
      stopLeaving();
      ownerDocument.removeEventListener("pointermove", move, true);
      ownerDocument.removeEventListener("pointerdown", down, true);
      ownerDocument.removeEventListener("pointerup", up, true);
      ownerDocument.removeEventListener("pointercancel", cancel, true);
      container.removeEventListener("pointerleave", leave);
      container.removeEventListener("keydown", key, true);
      editor.off("before-event", finishBrush);
    };
  }, [editor]);

  const visible = (brush ? brushedConnectors : focuses).filter(
    ({ id }) => editor.getShape(id) && !editor.isShapeHidden(id)
  );
  if (!visible.length) return null;
  const viewport = editor.getViewportScreenBounds();
  const menuWidth = Math.min(justIcons ? 106 : 196, Math.max(1, viewport.w - 2 * menuGap));
  const menus = placeMenus(editor, visible, viewport.w, viewport.h, menuWidth);
  return (
    <>
      {visible.map(({ id }) => (
        <Fragment key={id}>{highlight(id)}</Fragment>
      ))}
      {!!menus.length &&
        createPortal(
          menus.map(({ id, anchor, box }) => {
            const arrow = editor.getShape<TLArrowShape>(id);
            if (arrow?.type !== "arrow") return null;
            const bindings = getArrowBindings(editor, arrow);
            const dx = clamp(anchor.x, box.minX, box.maxX) - anchor.x;
            const dy = clamp(anchor.y, box.minY, box.maxY) - anchor.y;
            return (
              <Fragment key={id}>
                {visible.length > 1 && (
                  <div
                    aria-hidden="true"
                    className="kavla-connector-menu-leader"
                    style={{
                      left: anchor.x,
                      top: anchor.y,
                      width: Math.hypot(dx, dy),
                      transform: `rotate(${Math.atan2(dy, dx)}rad)`,
                    }}
                  />
                )}
                <div
                  role="group"
                  aria-label="Connector actions"
                  className="kavla-connector-menu"
                  style={{
                    left: box.x,
                    top: box.y,
                    width: box.w,
                    height: box.h,
                    pointerEvents: brush ? "none" : undefined,
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onPointerUp={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                >
                  <div role="group" aria-label="Select" className="kavla-connector-menu-row">
                    <span className="kavla-control-label kavla-connector-menu-label" aria-hidden="true">
                      Select
                    </span>
                    {actions.map(({ direction, label, Icon }) => {
                      const description =
                        direction === "all" ? "Select upstream and downstream nodes" : `Select ${direction} nodes`;
                      return (
                        <button
                          key={direction}
                          type="button"
                          tabIndex={brush ? -1 : undefined}
                          aria-label={description}
                          title={description}
                          onClick={() => {
                            onSelect(id, direction);
                            if (!pinned.current) setFocuses([]);
                            editor.focus();
                          }}
                        >
                          <Icon className="kavla-icon-only" size={16} aria-hidden="true" />
                          <span className="kavla-control-label">{label}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div role="group" aria-label="Jump" className="kavla-connector-menu-row kavla-connector-menu-jumps">
                    <span className="kavla-control-label kavla-connector-menu-label" aria-hidden="true">
                      Jump
                    </span>
                    {jumpActions.map(({ terminal, direction, label, Icon }) => {
                      const binding = bindings[terminal];
                      const target = binding && editor.getShape(binding.toId);
                      const bounds =
                        target && editor.isShapeInPage(target) && !editor.isShapeHidden(target)
                          ? editor.getShapeMaskedPageBounds(target)
                          : undefined;
                      const name = target && getNodeLabel(editor, target);
                      const description = name ? `Jump to ${name} (${direction})` : `Jump to ${direction} node`;
                      return (
                        <button
                          key={terminal}
                          type="button"
                          disabled={!bounds}
                          tabIndex={brush ? -1 : undefined}
                          aria-label={description}
                          title={description}
                          onClick={() => {
                            if (!target || !bounds) return;
                            if (!editor.isShapeOrAncestorLocked(target)) editor.select(target.id);
                            editor.zoomToBounds(bounds, {
                              targetZoom: editor.getZoomLevel(),
                              animation: { duration: 200 },
                            });
                            if (!pinned.current) setFocuses([]);
                            editor.focus();
                          }}
                        >
                          <Icon className="kavla-icon-only" size={16} aria-hidden="true" />
                          <span className="kavla-control-label">{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </Fragment>
            );
          }),
          editor.getContainer()
        )}
    </>
  );
});
