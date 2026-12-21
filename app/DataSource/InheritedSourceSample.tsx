import { pythonDependencyPlan } from "../Python/dependencies";
import { isQueryNode, isPythonShape } from "../QueryNode/types.ts";
import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Pipette } from "lucide-react";
import { useValue, type Editor, type TLShapeId } from "tldraw";
import type { DataSourceShape } from "./data-source-types";
import type { SummaryShape } from "../Summary/summary-shape-types";
import { sqlPageShapes } from "../SQLTextArea/sqlPageShapes";
import { getOrderedDependenciesForSQL } from "../SQLTextArea/sqlDependencies";
import "./data-source-sample.css";

function getSourceSamples(editor: Editor, shapeId: TLShapeId) {
  // Avoid parsing every query on a page when no source is sampled.
  const hasSample = sqlPageShapes(editor).some(
    (shape) => shape.type === "data-source" && ((shape as DataSourceShape).props.samplePercent ?? 100) < 100
  );
  if (!hasSample) return [];
  const sources = new Map<TLShapeId, DataSourceShape>();
  const visited = new Set<TLShapeId>();
  const visit = (id: TLShapeId) => {
    if (visited.has(id)) return;
    visited.add(id);
    const shape = editor.getShape(id);
    if (!shape) return;
    if (shape.type === "data-source") {
      sources.set(id, shape as DataSourceShape);
    } else if (isQueryNode(shape)) {
      // SQL plans stop at a materialized Python table. Follow those nodes
      // separately to retain the original sources across language boundaries.
      const plan = isPythonShape(shape)
        ? pythonDependencyPlan(editor, shape)
        : getOrderedDependenciesForSQL(editor, shape.props.text, shape.id);
      for (const dependency of plan.orderedDependencies) {
        if (dependency.type === "data-source" || isPythonShape(dependency)) visit(dependency.id);
      }
    } else if (shape.type === "summary-shape") {
      for (const artifact of (shape as SummaryShape).props.artifacts) visit(artifact.shapeId as TLShapeId);
    } else if ("sourceShapeId" in shape.props && typeof shape.props.sourceShapeId === "string") {
      visit(shape.props.sourceShapeId as TLShapeId);
    }
  };
  visit(shapeId);
  return Array.from(sources.values(), (source) => ({
    id: source.id,
    name: source.props.name,
    percent: source.props.samplePercent ?? 100,
  }));
}

export function InheritedSourceSample({
  editor,
  shapeId,
  compact = false,
}: {
  editor: Editor;
  shapeId: TLShapeId;
  compact?: boolean;
}) {
  const sources = useValue("Inherited source sampling", () => getSourceSamples(editor, shapeId), [editor, shapeId]);
  const [tooltipRect, setTooltipRect] = useState<DOMRect | null>(null);
  const tooltipId = useId();
  const sampledSources = sources.filter((source) => source.percent < 100);
  if (!sampledSources.length) return null;

  const percentages = new Set(sources.map((source) => source.percent));
  const label = percentages.size === 1 ? `${sources[0].percent}%` : "Mixed";
  const description = sources.map((source) => `${source.name}: ${source.percent}%`).join(", ");

  return (
    <div className="kavla-source-sample">
      <button
        type="button"
        className={`kavla-source-sample-tab kavla-source-sample-inherited${compact ? " kavla-source-sample-compact" : ""}`}
        data-sampling="true"
        aria-label={`Go to sample source${sampledSources.length > 1 ? "s" : ""}: ${description}`}
        aria-describedby={tooltipRect ? tooltipId : undefined}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setTooltipRect(null);
          editor.select(...sampledSources.map((source) => source.id));
          editor.zoomToSelection({ animation: { duration: 250 } });
        }}
        onMouseEnter={(event) => setTooltipRect(event.currentTarget.getBoundingClientRect())}
        onMouseLeave={() => setTooltipRect(null)}
        onFocus={(event) => setTooltipRect(event.currentTarget.getBoundingClientRect())}
        onBlur={() => setTooltipRect(null)}
      >
        <Pipette size={compact ? 14 : 18} aria-hidden />
        <span>{label}</span>
      </button>
      {tooltipRect &&
        createPortal(
          <div
            id={tooltipId}
            role="tooltip"
            className="kavla-source-sample-tooltip"
            style={{ left: tooltipRect.left + tooltipRect.width / 2, top: tooltipRect.top - 12 }}
          >
            Source sample
            <div className="kavla-source-sample-tooltip-details">
              {sources.map((source) => (
                <div key={source.id}>
                  {source.name}: {source.percent}%
                </div>
              ))}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
