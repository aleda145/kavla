import { StaticSQLHighlighter } from "./StaticSQLHighlighter";
import type { SQLTextAreaShape } from "./sql-text-area-types";

export function SelectionFilterHint({ hint }: { hint: SQLTextAreaShape["meta"][string] }) {
  if (!hint || typeof hint !== "object" || Array.isArray(hint)) return null;
  const { predicate, selected, matched, extra, applied } = hint;
  if (
    typeof predicate !== "string" ||
    typeof selected !== "number" ||
    typeof matched !== "number" ||
    typeof extra !== "number" ||
    applied !== false
  )
    return null;
  const exact = matched === selected && extra === 0;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 border-b border-black bg-teal-100 px-2 py-1 text-xs">
      <span>
        Suggested filter ·{" "}
        {exact
          ? `matched all ${selected.toLocaleString()} selected rows when checked`
          : `${matched.toLocaleString()} of ${selected.toLocaleString()} selected · ${extra.toLocaleString()} extra when checked`}
      </span>
      <code className="truncate select-text" title={predicate}>
        <StaticSQLHighlighter inline sql={predicate} />
      </code>
    </div>
  );
}
