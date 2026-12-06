import { createPortal } from "react-dom";
import { useValue, type Editor } from "tldraw";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { ErrorPanel } from "../../util/ErrorPanel";
import type { ChartFailure } from "./chart-error";

export function BrokenChart({
  editor,
  failure,
  footer,
}: {
  editor: Editor;
  failure: ChartFailure;
  footer: HTMLDivElement | null;
}) {
  const queryId = failure.origin === "upstream" ? failure.queryId : undefined;
  const query = useValue(
    "broken chart query",
    () => {
      const shape = queryId && editor.getShape<SQLTextAreaShape>(queryId);
      return shape?.type === "sql-text-area" ? shape : null;
    },
    [editor, queryId]
  );

  return (
    <>
      <div role="status" className="kavla-scatter__message kavla-chart__broken">
        <h3>
          {failure.origin === "upstream" ? "Broken Upstream" : "Broken"} <span aria-hidden="true">💔</span>
        </h3>
        {query && (
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              const page = editor.getAncestorPageId(query.id);
              if (!page) return;
              if (page !== editor.getCurrentPageId()) editor.setCurrentPage(page);
              editor.select(query.id);
              editor.zoomToSelection({ animation: { duration: 250 } });
            }}
          >
            {query.props.name || "Source query"}
          </button>
        )}
      </div>
      {footer &&
        createPortal(
          <div className="kavla-chart__error-footer" onPointerDown={(event) => event.stopPropagation()}>
            <ErrorPanel label="Chart error" errorMessage={failure.message} />
          </div>,
          footer
        )}
    </>
  );
}
