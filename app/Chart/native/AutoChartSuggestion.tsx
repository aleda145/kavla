import { useCallback, useMemo } from "react";
import type { Editor } from "tldraw";
import { useData } from "../../client/useLocalServer";
import { useQueryResultRows } from "../../client/useQueryResultRows";
import { restoreRemoteQueryView } from "../../SQLTextArea/restoreRemoteQueryView";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { guessChartOptions, type HeuristicResult } from "../chart-heuristics";
import { normalizeChartRow } from "../chartOptions";
import { chartFailure, UpstreamChartError } from "./chart-error";
import { BrokenChart } from "./BrokenChart";
import type { scatterSource } from "./source";

export function AutoChartSuggestion({
  editor,
  errorFooter,
  source,
  limit,
  onApply,
}: {
  editor: Editor;
  errorFooter: HTMLDivElement | null;
  source: NonNullable<ReturnType<typeof scatterSource>>;
  limit: number | null;
  onApply: (options: HeuristicResult) => void;
}) {
  const { runRemoteQuery } = useData();
  const restore = useCallback(async () => {
    const query = editor.getShape<SQLTextAreaShape>(source.id);
    if (!query) throw new Error("The query for this chart no longer exists.");
    try {
      await restoreRemoteQueryView(editor, query, runRemoteQuery);
    } catch (error) {
      throw new UpstreamChartError(error instanceof Error ? error.message : String(error));
    }
  }, [editor, source.id, runRemoteQuery]);
  const { data, columns, error, errorCause, isLoading } = useQueryResultRows({
    sourceShapeId: source.id,
    sourceTableName: source.name,
    schema: source.schema,
    revision: source.revision,
    limit: Math.min(limit ?? 100, 100),
    normalizeRow: normalizeChartRow,
    restoreServerResult: restore,
  });
  const suggestion = useMemo(() => guessChartOptions(data, columns), [data, columns]);

  if (error) return <BrokenChart editor={editor} failure={chartFailure(errorCause ?? error)} footer={errorFooter} />;
  if (isLoading)
    return (
      <div role="status" className="kavla-scatter__message">
        Loading data…
      </div>
    );
  if (!data.length)
    return (
      <div role="status" className="kavla-scatter__message">
        No rows returned.
      </div>
    );
  if (!suggestion) return null;

  return (
    <div className="kavla-scatter__message kavla-chart__suggestion">
      <strong>Auto Chart?</strong>
      <dl>
        <dt>Type</dt>
        <dd>{suggestion.chartType}</dd>
        <dt>X-axis</dt>
        <dd>{suggestion.x}</dd>
        <dt>Y-axis</dt>
        <dd>{suggestion.y}</dd>
        {suggestion.color && (
          <>
            <dt>Color</dt>
            <dd>{suggestion.color}</dd>
          </>
        )}
      </dl>
      <button
        type="button"
        className="kavla-scatter__button"
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={() => onApply(suggestion)}
      >
        Looks Good to Me
      </button>
    </div>
  );
}
