import {
  createComputedCache,
  getArrowBindings,
  STROKE_SIZES,
  track,
  useEditor,
  useValue,
  type Editor,
  type TLArrowShape,
  type TLShape,
  type TLShapeId,
} from "tldraw";
import type { DataSourceShape } from "../../DataSource/data-source-types";
import { isPythonShape, isQueryNode, type QueryNodeShape } from "../../QueryNode/types";
import type { KnobShape } from "../../Knob/knob-types";
import type { ChartShape } from "../../Chart/chart-shape-types";
import type { SQLResultTableShape } from "../../SQLResultArea/sql-result-table-types";
import type { LensShape } from "../../Lens/lens-shape-types";
import { variableFocus } from "../../Python/previews";
import { ConnectorLineageMenu } from "./ConnectorLineageMenu";

export type LineageDirection = "upstream" | "downstream" | "all";

interface LineageEdge {
  from: TLShapeId;
  to: TLShapeId;
  arrowId?: TLShapeId;
}

function getLineageColor(shape: TLShape | undefined): string {
  // Use the node header's color family, at 300 weight so the glow reads on white.
  switch (shape?.type) {
    case "data-source":
      return "#93c5fd";
    case "chart-shape":
    case "lens-shape":
      return "#f9a8d4";
    case "query-node":
      return isPythonShape(shape) ? "#86efac" : "#fde047";
    case "sql-result-table":
      return "#86efac";
    case "knob":
    case "summary-shape":
      return "#5eead4";
    default:
      return "#fde047";
  }
}

// A move changes the shape transform, but only changes to these edges need
// to invalidate the page-wide graph. Each outline tracks its own geometry.
const lineageEdges = createComputedCache<Editor, LineageEdge[], TLShape>(
  "Shape lineage edges",
  (editor, shape) => {
    if (shape.type === "arrow") {
      const { start, end } = getArrowBindings(editor, shape as TLArrowShape);
      if (start && end) return [{ from: start.toId, to: end.toId, arrowId: shape.id }];
    } else if (shape.type === "data-source" || isQueryNode(shape) || shape.type === "knob") {
      const { upstreamShapeIds, downstreamShapeIds } = (shape as DataSourceShape | QueryNodeShape | KnobShape).props;
      return [
        ...(upstreamShapeIds ?? []).map((from) => ({ from: from as TLShapeId, to: shape.id })),
        ...(downstreamShapeIds ?? []).map((to) => ({ from: shape.id, to: to as TLShapeId })),
      ];
    } else if (shape.type === "chart-shape" || shape.type === "sql-result-table" || shape.type === "lens-shape") {
      const { sourceShapeId } = (shape as ChartShape | SQLResultTableShape | LensShape).props;
      if (sourceShapeId) return [{ from: sourceShapeId as TLShapeId, to: shape.id }];
    }
  },
  {
    areRecordsEqual: (a, b) => a.type === b.type && a.props === b.props,
    areResultsEqual: (a, b) => {
      if (a === b) return true;
      if (!a || !b || a.length !== b.length) return false;
      return a.every((edge, i) => edge.from === b[i].from && edge.to === b[i].to && edge.arrowId === b[i].arrowId);
    },
  }
);

function getLineageShapeIds(editor: Editor, seeds: readonly TLShapeId[], direction: LineageDirection): Set<TLShapeId> {
  const selectedIds = new Set(seeds);
  const highlightedIds = new Set<TLShapeId>();
  if (selectedIds.size === 0) return highlightedIds;

  const pageIds = editor.getCurrentPageShapeIds();
  const upstream = new Map<TLShapeId, LineageEdge[]>();
  const downstream = new Map<TLShapeId, LineageEdge[]>();
  const upstreamSeeds = new Set(selectedIds);
  const downstreamSeeds = new Set(selectedIds);

  function addEdge(edge: LineageEdge) {
    const { from, to } = edge;
    // Older documents may retain references to deleted shapes.
    if (!pageIds.has(from) || !pageIds.has(to) || from === to) return;
    const outgoing = downstream.get(from) ?? [];
    outgoing.push(edge);
    downstream.set(from, outgoing);
    const incoming = upstream.get(to) ?? [];
    incoming.push(edge);
    upstream.set(to, incoming);
  }

  for (const id of pageIds) {
    for (const edge of lineageEdges.get(editor, id) ?? []) {
      addEdge(edge);
      const { from, to, arrowId } = edge;
      if (arrowId && selectedIds.has(arrowId)) {
        upstreamSeeds.add(from);
        downstreamSeeds.add(to);
      }
    }
  }

  function walk(seeds: Set<TLShapeId>, edges: Map<TLShapeId, LineageEdge[]>, direction: "from" | "to") {
    const visited = new Set(seeds);
    const pending = [...seeds];
    for (const id of seeds) highlightedIds.add(id);
    for (let index = 0; index < pending.length; index++) {
      for (const edge of edges.get(pending[index]) ?? []) {
        const nextId = edge[direction];
        highlightedIds.add(nextId);
        if (edge.arrowId) highlightedIds.add(edge.arrowId);
        if (!visited.has(nextId)) {
          visited.add(nextId);
          pending.push(nextId);
        }
      }
    }
  }

  // Keep the walks separate: an ancestor's other outputs and a descendant's
  // other inputs are not part of the selected node's lineage.
  if (direction !== "downstream") walk(upstreamSeeds, upstream, "from");
  if (direction !== "upstream") walk(downstreamSeeds, downstream, "to");
  return highlightedIds;
}

// Shape indicators may use hooks, so give each one its own component.
const LineageOutline = track(function LineageOutline({ shape }: { shape: TLShape }) {
  const editor = useEditor();
  return editor.getShapeUtil(shape).indicator(shape);
});

const LineageHighlight = track(function LineageHighlight({ shapeId }: { shapeId: TLShapeId }) {
  const editor = useEditor();
  const shape = editor.getShape(shapeId);
  if (!shape) return null;

  let colorShape = shape;
  let arrowStrokeWidth: number | undefined;
  if (shape.type === "arrow") {
    const arrow = shape as TLArrowShape;
    const upstreamId = getArrowBindings(editor, arrow).start?.toId;
    colorShape = (upstreamId && editor.getShape(upstreamId)) || shape;

    arrowStrokeWidth = STROKE_SIZES[arrow.props.size] * arrow.props.scale;
  }

  return (
    <svg
      className={`tl-overlays__item kavla-lineage-highlight${shape.type === "arrow" ? " kavla-lineage-arrow" : ""}`}
      aria-hidden="true"
      style={{
        transform: editor.getShapePageTransform(shape).toCssString(),
        clipPath: editor.getShapeClipPath(shape),
        color: getLineageColor(colorShape),
      }}
    >
      <g className="kavla-lineage-outline" style={{ strokeWidth: arrowStrokeWidth }}>
        <LineageOutline shape={shape} />
      </g>
    </svg>
  );
});

export function LineageHighlights() {
  const editor = useEditor();
  const lineageIds = useValue(
    "Selected shape lineage",
    () => {
      const focus = variableFocus(editor).get();
      if (!focus) return getLineageShapeIds(editor, editor.getSelectedShapeIds(), "all");
      // A producer can publish several values. Only follow the consumers
      // referencing this particular variable, not every outgoing edge.
      const ids = new Set(focus.nodes);
      if (ids.size > 1 || focus.table) {
        for (const id of editor.getCurrentPageShapeIds()) {
          for (const edge of lineageEdges.get(editor, id) ?? []) {
            if (edge.from !== focus.owner) continue;
            const target = editor.getShape(edge.to);
            // SQL, chart and table nodes can only consume the DataFrame.
            if (focus.table && target && !isPythonShape(target)) ids.add(edge.to);
            if (edge.arrowId && ids.has(edge.to)) ids.add(edge.arrowId);
          }
        }
      }
      return ids;
    },
    [editor]
  );
  const visibleIds = useValue(
    "Visible lineage shapes",
    () => {
      const culledIds = editor.getCulledShapes();
      return [...lineageIds].filter((id) => !culledIds.has(id) && !editor.isShapeHidden(id));
    },
    [editor, lineageIds]
  );

  function selectBranch(arrowId: TLShapeId, direction: LineageDirection) {
    const ids = [...getLineageShapeIds(editor, [arrowId], direction)].filter((id) => {
      const shape = editor.getShape(id);
      return shape && shape.type !== "arrow" && !editor.isShapeHidden(shape) && !editor.isShapeOrAncestorLocked(shape);
    });
    editor.setSelectedShapes(ids);
  }

  return (
    <>
      {visibleIds.map((shapeId) => (
        <LineageHighlight key={shapeId} shapeId={shapeId} />
      ))}
      <ConnectorLineageMenu
        onSelect={selectBranch}
        highlight={(id) => (lineageIds.has(id) ? null : <LineageHighlight shapeId={id} />)}
      />
    </>
  );
}
