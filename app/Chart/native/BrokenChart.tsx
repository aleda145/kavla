import { useValue, type Editor, type TLShapeId } from "tldraw";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";

export function BrokenChart({ editor, sourceId, reason }: { editor: Editor; sourceId: string | null; reason: string }) {
  const query = useValue(
    "broken chart source",
    () => {
      const shape = sourceId && editor.getShape<SQLTextAreaShape>(sourceId as TLShapeId);
      return shape && shape.type === "sql-text-area" ? shape : null;
    },
    [editor, sourceId]
  );

  return (
    <div role="status" className="kavla-scatter__message kavla-chart__broken">
      <strong>Broken chart 💔</strong>
      {query ? (
        <button
          type="button"
          title={reason}
          aria-description={reason}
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
          Go to <span>{query.props.name || "source query"}</span>
        </button>
      ) : (
        "Connect a SQL query."
      )}
    </div>
  );
}
