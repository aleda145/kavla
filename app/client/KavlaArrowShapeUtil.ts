import { isQueryNode } from "../QueryNode/types.ts";
import { createElement, type ReactElement } from "react";
import {
  ArrowBindingUtil,
  ArrowShapeUtil,
  computed,
  getArrowBindings,
  intersectLineSegmentPolygon,
  pointInPolygon,
  STROKE_SIZES,
  Vec,
  type Box,
  type Group2d,
  type VecLike,
  type SvgExportContext,
  type BindingOnChangeOptions,
  type BindingOnCreateOptions,
  type BindingOnDeleteOptions,
  type BindingOnShapeChangeOptions,
  type Editor,
  type TLArrowBinding,
  type TLArrowShape,
  type TLInstancePageState,
  type TLShape,
  type TLShapeId,
} from "tldraw";
import { ArrowCrossingView } from "./canvas/ArrowCrossingView";
import { getPageArrowCrossings } from "./canvas/arrowCrossings";
import { clipSegmentToBox, readRoute, type Bounds } from "./canvas/arrowGeometry";
import { isRoutingConnectorLanes, routeConnectorLanes } from "./canvas/connectorLanes";

function isKavlaConnector(shape: TLShape | undefined) {
  return shape?.type === "arrow" && shape.meta.kavlaConnector === true;
}

export function excludeConnectorsFromSelection(editor: Editor) {
  // Marquee and Select All can include a shape solely from its bounds.
  function filterSelection(state: TLInstancePageState) {
    const selectedShapeIds = state.selectedShapeIds.filter((id) => !isKavlaConnector(editor.getShape(id)));
    return selectedShapeIds.length === state.selectedShapeIds.length ? state : { ...state, selectedShapeIds };
  }
  const onCreate = editor.sideEffects.registerBeforeCreateHandler("instance_page_state", filterSelection);
  const onChange = editor.sideEffects.registerBeforeChangeHandler("instance_page_state", (prev, next) =>
    prev.selectedShapeIds === next.selectedShapeIds ? next : filterSelection(next)
  );
  return () => {
    onCreate();
    onChange();
  };
}

function getArrowBindableTargetAtPointer(editor: Editor): TLShape | undefined {
  return editor.getShapeAtPoint(editor.inputs.currentPagePoint, {
    hitInside: true,
    hitFrameInside: true,
    margin: 8,
    filter: (shape) =>
      !shape.isLocked &&
      editor.getShapeUtil(shape).canBind({
        fromShapeType: "arrow",
        toShapeType: shape.type,
        bindingType: "arrow",
      }),
  });
}

const ConfiguredArrow = ArrowShapeUtil.configure({
  shouldBeExact: (editor: Editor) => {
    if (editor.inputs.altKey) {
      return true;
    }

    const target = getArrowBindableTargetAtPointer(editor);
    return target?.type === "chart-shape";
  },
});

export class KavlaArrowShapeUtil extends ConfiguredArrow {
  private crossings = computed("arrow crossings", () => getPageArrowCrossings(this.editor));

  // Kavla picks the visible wire for lineage actions independently of tldraw selection.
  distanceToWire(shape: TLArrowShape, point: VecLike) {
    const body = this.editor.getShapeGeometry<Group2d>(shape).children[0];
    const nearest = body.nearestPoint(this.editor.getPointInShapeSpace(shape, point));
    const base = this.editor.getShapePageTransform(shape).applyToPoint(nearest);
    const marks = this.crossings.get().get(shape.id);
    let distance = Vec.Dist(point, base);
    if (!marks) return distance;
    if (
      marks.cuts.some((cut) => cut.containsPoint(base)) ||
      marks.steps.some(({ left, right, y }) => Math.abs(base.y - y) < 0.01 && base.x > left && base.x < right)
    ) {
      distance = Infinity;
    }
    for (const { left, right, y, height } of marks.steps) {
      const top = y - height;
      distance = Math.min(
        distance,
        Vec.DistanceToLineSegment({ x: left, y }, { x: left, y: top }, point),
        Vec.DistanceToLineSegment({ x: left, y: top }, { x: right, y: top }, point),
        Vec.DistanceToLineSegment({ x: right, y: top }, { x: right, y }, point)
      );
    }
    return distance;
  }

  getWirePointInBox(shape: TLArrowShape, box: Box): Vec | undefined {
    const route = readRoute(this.editor, shape.id);
    if (!route) return;
    const stroke = STROKE_SIZES[shape.props.size] * shape.props.scale;
    const marks = this.crossings.get().get(shape.id);
    const frame = this.editor.getShapeMask(shape);
    const gaps: Bounds[] = [...(marks?.cuts ?? [])];
    for (const { left, right, y } of marks?.steps ?? []) {
      gaps.push({ x: left, y: y - stroke * 2, w: right - left, h: stroke * 4 });
    }

    function pointOnSegment(a: VecLike, b: VecLike, cuts: Bounds[]) {
      const interval = clipSegmentToBox(a, b, box, stroke / 2);
      if (!interval) return;
      const [start, end] = interval;
      function visiblePoint(from: number, to: number) {
        if (!frame) return Vec.Lrp(a, b, (from + to) / 2);
        const first = Vec.Lrp(a, b, from);
        const last = Vec.Lrp(a, b, to);
        const intersections = intersectLineSegmentPolygon(first, last, frame) ?? [];
        if (pointInPolygon(first, frame)) intersections.push(first);
        if (pointInPolygon(last, frame)) intersections.push(last);
        if (intersections.length) return Vec.Lrp(intersections[0], intersections[intersections.length - 1], 0.5);
      }

      // Check the part of the stroke inside the brush, skipping masked gaps.
      const hidden = cuts
        .flatMap((cut) => {
          const range = clipSegmentToBox(a, b, cut);
          return range ? [range] : [];
        })
        .sort((a, b) => a[0] - b[0]);
      let next = start;
      for (const [from, to] of hidden) {
        if (to < next) continue;
        if (from > end) break;
        if (from > next) {
          const point = visiblePoint(next, from);
          if (point) return point;
        }
        next = Math.max(next, to);
        if (next >= end) return;
      }
      return visiblePoint(next, end);
    }

    for (let i = 1; i < route.points.length; i++) {
      const point = pointOnSegment(route.points[i - 1], route.points[i], gaps);
      if (point) return point;
    }
    for (const { left, right, y, height } of marks?.steps ?? []) {
      const top = y - height;
      const point =
        pointOnSegment({ x: left, y }, { x: left, y: top }, []) ??
        pointOnSegment({ x: left, y: top }, { x: right, y: top }, []) ??
        pointOnSegment({ x: right, y: top }, { x: right, y }, []);
      if (point) return point;
    }
  }

  override canTabTo(shape: TLArrowShape) {
    return !isKavlaConnector(shape) && super.canTabTo(shape);
  }

  override canEdit(shape?: TLArrowShape) {
    return !isKavlaConnector(shape) && super.canEdit();
  }

  override getGeometry(shape: TLArrowShape) {
    const geometry = super.getGeometry(shape);
    if (isKavlaConnector(shape)) {
      // Keep the route and label bounds for rendering. tldraw picks groups by
      // querying each child's distance, and tests labels by their bounds.
      for (const child of geometry.children) {
        child.distanceToPoint = () => Infinity;
        child.hitTestPoint = () => false;
        child.hitTestLineSegment = () => false;
        if (child.isLabel) child.isPointInBounds = () => false;
      }
    }
    return geometry;
  }

  private shapeForCrossingStroke(shape: TLArrowShape): TLArrowShape {
    // The draw style offsets the native stroke from its route. At a jump the
    // native stroke and the bridge shoulders need the same centerline.
    if (shape.props.dash === "draw" && this.crossings.get().get(shape.id)?.steps.length) {
      return { ...shape, props: { ...shape.props, dash: "solid" } };
    }
    return shape;
  }

  private drawCrossings(shape: TLArrowShape, children: ReactElement, mode: "canvas" | "indicator" | "export") {
    const marks = this.crossings.get().get(shape.id);
    if (!marks) return children;
    return createElement(ArrowCrossingView, {
      children,
      shape,
      marks,
      mode,
      bounds: this.editor
        .getShapeGeometry(shape)
        .bounds.clone()
        .expandBy(100 * shape.props.scale),
      pageToLocal: this.editor.getShapePageTransform(shape).clone().invert().toCssString(),
    });
  }

  override component(shape: TLArrowShape) {
    const arrow = super.component(this.shapeForCrossingStroke(shape));
    return arrow && this.drawCrossings(shape, arrow, "canvas");
  }

  override indicator(shape: TLArrowShape) {
    const arrow = super.indicator(this.shapeForCrossingStroke(shape));
    return arrow && this.drawCrossings(shape, arrow, "indicator");
  }

  override toSvg(shape: TLArrowShape, ctx: SvgExportContext) {
    return this.drawCrossings(shape, super.toSvg(this.shapeForCrossingStroke(shape), ctx), "export");
  }
}

export class KavlaArrowBindingUtil extends ArrowBindingUtil {
  private laneNodes = new Set<TLShapeId>();

  private waitingForDrag = false;

  private finishDragRouting = () => {
    if (this.editor.inputs.isDragging) return;
    this.editor.off("tick", this.finishDragRouting);
    this.waitingForDrag = false;
    // This pass only adjusts derived lanes after the user's move.
    this.editor.run(() => this.onOperationComplete(), { history: "ignore" });
  };

  private queueLanes(binding: TLArrowBinding) {
    if (isRoutingConnectorLanes(this.editor)) return;
    if (!this.isKavlaConnectorArrow(binding.fromId)) return;
    this.laneNodes.add(binding.toId);
    const arrow = this.editor.getShape<TLArrowShape>(binding.fromId);
    if (!arrow) return;
    const { start, end } = getArrowBindings(this.editor, arrow);
    if (start) this.laneNodes.add(start.toId);
    if (end) this.laneNodes.add(end.toId);
  }

  override onOperationComplete(): void {
    if (!this.laneNodes.size) return;
    // Bound arrows follow their targets throughout a drag. Repack overlapping
    // lanes once the gesture ends, including when its last move was cancelled.
    if (this.editor.inputs.isDragging) {
      if (!this.waitingForDrag) {
        this.waitingForDrag = true;
        this.editor.on("tick", this.finishDragRouting);
      }
      return;
    }
    const nodes = this.laneNodes;
    this.laneNodes = new Set();
    routeConnectorLanes(this.editor, nodes);
  }

  override onBeforeDelete({ binding }: BindingOnDeleteOptions<TLArrowBinding>): void {
    this.queueLanes(binding);
  }

  override onAfterCreate(options: BindingOnCreateOptions<TLArrowBinding>): void {
    if (this.removeInvalidKnobBinding(options.binding)) return;
    this.queueLanes(options.binding);
    if (!this.isKavlaConnectorArrow(options.binding.fromId)) {
      super.onAfterCreate(options);
    }
  }

  override onAfterChange(options: BindingOnChangeOptions<TLArrowBinding>): void {
    if (this.removeInvalidKnobBinding(options.bindingAfter)) return;
    // Compare with the assigned port, since tldraw batches intermediate updates.
    // A user adjusting the port takes ownership of that route.
    const { normalizedAnchor, isPrecise, isExact, snap } = options.bindingAfter.props;
    if (
      !isRoutingConnectorLanes(this.editor) &&
      options.bindingAfter.meta.kavlaLane === true &&
      (options.bindingAfter.meta.kavlaLaneAnchor !== `${normalizedAnchor.x},${normalizedAnchor.y}` ||
        !isPrecise ||
        isExact ||
        snap !== "none")
    ) {
      this.releaseLane(options.bindingAfter.fromId);
    }
    // Port/midpoint updates from the lane pass don't queue another pass.
    if (
      options.bindingBefore.toId !== options.bindingAfter.toId ||
      options.bindingBefore.fromId !== options.bindingAfter.fromId
    ) {
      this.queueLanes(options.bindingBefore);
      this.queueLanes(options.bindingAfter);
    }
    if (!this.isKavlaConnectorArrow(options.bindingAfter.fromId)) {
      super.onAfterChange(options);
    }
  }

  override onAfterChangeFromShape(options: BindingOnShapeChangeOptions<TLArrowBinding>): void {
    const before = options.shapeBefore as TLArrowShape;
    const after = options.shapeAfter as TLArrowShape;
    if (
      !isRoutingConnectorLanes(this.editor) &&
      typeof after.meta.kavlaLaneMidpoint === "number" &&
      after.props.elbowMidPoint !== after.meta.kavlaLaneAssignedMidpoint
    )
      this.releaseLane(after.id);
    if (
      before.props.kind !== after.props.kind ||
      before.isLocked !== after.isLocked ||
      before.x !== after.x ||
      before.y !== after.y ||
      before.rotation !== after.rotation ||
      before.parentId !== after.parentId ||
      options.reason === "ancestry"
    )
      this.queueLanes(options.binding);
    if (!this.isKavlaConnectorArrow(options.shapeAfter.id)) {
      super.onAfterChangeFromShape(options);
    }
  }

  override onAfterChangeToShape(options: BindingOnShapeChangeOptions<TLArrowBinding>): void {
    const { shapeBefore: before, shapeAfter: after } = options;
    const beforeSize = before.props as { w?: number; h?: number };
    const afterSize = after.props as { w?: number; h?: number };
    if (
      options.reason === "ancestry" ||
      before.x !== after.x ||
      before.y !== after.y ||
      before.rotation !== after.rotation ||
      before.parentId !== after.parentId ||
      beforeSize.w !== afterSize.w ||
      beforeSize.h !== afterSize.h
    )
      this.queueLanes(options.binding);
    if (!this.isKavlaConnectorArrow(options.binding.fromId)) {
      super.onAfterChangeToShape(options);
    }
  }

  private isKavlaConnectorArrow(shapeId: TLShape["id"]) {
    return isKavlaConnector(this.editor.getShape(shapeId));
  }

  private releaseLane(arrowId: TLShapeId) {
    const arrow = this.editor.getShape<TLArrowShape>(arrowId);
    if (!arrow || arrow.meta.kavlaConnector !== true) return;
    const { start, end } = getArrowBindings(this.editor, arrow);
    for (const binding of [start, end]) {
      if (binding?.meta.kavlaLane !== true) continue;
      this.editor.updateBinding({ id: binding.id, type: "arrow", meta: { kavlaLane: false, kavlaLaneAnchor: null } });
    }
    if (typeof arrow.meta.kavlaLaneMidpoint === "number") {
      this.editor.updateShape({
        id: arrow.id,
        type: "arrow",
        meta: { kavlaLaneMidpoint: null, kavlaLaneAssignedMidpoint: null },
      });
    }
  }

  private removeInvalidKnobBinding(binding: TLArrowBinding): boolean {
    const arrow = this.editor.getShape<TLArrowShape>(binding.fromId);
    if (!arrow) return false;
    const bindings = getArrowBindings(this.editor, arrow);
    const start = bindings.start && this.editor.getShape(bindings.start.toId);
    const end = bindings.end && this.editor.getShape(bindings.end.toId);
    if (end?.type === "knob" || (start?.type === "knob" && end && !isQueryNode(end))) {
      this.editor.deleteBindings([binding.id]);
      return true;
    }
    return false;
  }
}
