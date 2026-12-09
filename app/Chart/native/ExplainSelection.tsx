import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CircleQuestionMark, X } from "lucide-react";
import { react, type Editor, type TLShapeId } from "tldraw";
import { useEscapeKey } from "../../util/useEscapeKey";
import { useJustIcons } from "../../client/justIcons";
import { formatSQL } from "../../SQLTextArea/formatSQL";
import { StaticSQLHighlighter } from "../../SQLTextArea/StaticSQLHighlighter";
import { getSelectedAreaSource, isPlainSelectionQuery, type ChartRowsRelation } from "../../SQLTextArea/selected-area";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import type { ChartShape } from "../chart-shape-types";
import { chartAreaValue, readChartSelections } from "./chart-selection";
import { scatterSource } from "./source";
import { useVisualizationSession } from "./VisualizationProvider";
import {
  exactSelectionFilter,
  explanationQuery,
  previewRule,
  type Explanation,
  type SelectionSearch,
} from "./explain-selection";
import type { SearchStage } from "./selection-search-session";
import type { Point } from "./selection";
import "./native-scatter.css";

type Props = {
  editor: Editor;
  chartId: TLShapeId;
  relation: ChartRowsRelation;
  queryId?: TLShapeId;
  plot?: RefObject<HTMLDivElement | null>;
  project?: (point: Point) => Point;
  onApply: (sourceId: TLShapeId, sql: string) => void;
};

function selectionSnapshot(editor: Editor, chartId: TLShapeId, relation: ChartRowsRelation, queryId?: TLShapeId) {
  const chart = editor.getShape<ChartShape>(chartId);
  if (!chart || (chart.props.chartType ?? "scatter") !== "scatter" || relation.kind === "clustered")
    throw new Error("Choose an area on a scatterplot to explain it.");
  if (queryId) {
    const query = editor.getShape<SQLTextAreaShape>(queryId);
    if (
      !query ||
      !isPlainSelectionQuery(query.props.text, relation) ||
      getSelectedAreaSource(editor, query.props.text, query)?.chartId !== chartId
    )
      throw new Error("The selection query has changed.");
  }
  const source = scatterSource(editor, chart);
  if (!source?.selectionInputSQL) throw new Error("Run the chart’s source query before explaining its selection.");
  const value = chartAreaValue(editor, chart);
  const regions = readChartSelections(value, chartId).filter(
    (region) =>
      region.sourceId === source.id &&
      (relation.kind === "cluster"
        ? Boolean(region.groupName)
        : !relation.drawingId || region.drawingId === relation.drawingId)
  );
  if (!regions.length || regions.some((r) => r.series?.kind === "bar" || r.series?.kind === "line"))
    throw new Error("There are no scatterplot drawings in this selection.");
  const search: SelectionSearch = {
    input: source.selectionInputSQL,
    regions: regions.map((r) => ({ ...r, sourceRevision: source.revision })),
    schema: source.schema,
    clusterLabel: relation.kind === "cluster" ? relation.label : undefined,
  };
  return {
    search,
    sourceId: source.id,
    name: source.name,
    limit: chart.props.limit,
    key: JSON.stringify([source.id, source.revision, source.name, source.schema, value, relation]),
  };
}

type Snapshot = ReturnType<typeof selectionSnapshot>;
type Choice = { rule: Explanation; predicate: string };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function ExplainSelection({ editor, chartId, relation, queryId, plot, project, onApply }: Props) {
  const { coordinator, selectionSearch } = useVisualizationSession();
  const justIcons = useJustIcons();
  const dialogId = useId();
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [stage, setStage] = useState<SearchStage | null>(null);
  const [error, setError] = useState("");
  const [hover, setHover] = useState<Explanation | null>(null);
  const [points, setPoints] = useState<Awaited<ReturnType<typeof previewRule>>>([]);
  const [previewError, setPreviewError] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    setOpen(false);
    setSnapshot(null);
    setHover(null);
    return () => request.current?.abort();
  }, [selectionSearch]);

  function close(focus = true) {
    request.current?.abort();
    setOpen(false);
    setSnapshot(null);
    setHover(null);
    if (focus) trigger.current?.focus({ preventScroll: true });
  }
  useEscapeKey(close, open);

  // Only a click on the question mark starts a search. Editing an open selection invalidates it.
  async function explain() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setOpen(true);
    setHover(null);
    setChoices([]);
    setError("");
    setStage("Sampling rows…");
    try {
      const current = selectionSnapshot(editor, chartId, relation, queryId);
      setSnapshot(current);
      const rules = await selectionSearch.search(current.search, controller.signal, setStage);
      if (controller.signal.aborted) return;
      setChoices(
        rules.map((rule) => ({
          rule,
          predicate: formatSQL(`WHERE ${rule.sql}`),
        }))
      );
    } catch (err) {
      if (!controller.signal.aborted) setError(message(err));
    } finally {
      if (!controller.signal.aborted) setStage(null);
    }
  }

  useEffect(() => {
    if (!open || !snapshot) return;
    return react("current selection explanation", () => {
      let key: string | undefined;
      try {
        key = selectionSnapshot(editor, chartId, relation, queryId).key;
      } catch {
        // A removed drawing or dirty upstream also invalidates the displayed result.
      }
      if (key === snapshot.key) return;
      request.current?.abort();
      setSnapshot(null);
      setChoices([]);
      setHover(null);
      setStage(null);
      setError("The selection or source changed. Search again to check the current rows.");
    });
  }, [open, snapshot, editor, chartId, relation, queryId]);

  function apply(choice: Choice) {
    try {
      const current = selectionSnapshot(editor, chartId, relation, queryId);
      if (current.key !== snapshot?.key)
        throw new Error("The selection changed. Search again before using this filter.");
      if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(queryId ?? chartId))
        throw new Error("Unlock the node to use this filter.");
      const sql = explanationQuery(
        current.name,
        current.limit,
        current.search.regions[0],
        choice.rule,
        current.search.clusterLabel
      );
      onApply(current.sourceId, formatSQL(sql));
      close();
    } catch (err) {
      setError(message(err));
    }
  }

  useEffect(() => {
    setPoints([]);
    setPreviewError("");
    if (!open || !plot || !snapshot || !hover || exactSelectionFilter(hover)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const query = async (sql: string) =>
        (await coordinator.query(sql, { signal: controller.signal, cache: false })).toArray();
      void previewRule(query, snapshot.search.input, snapshot.search.regions[0], hover.qualified).then(
        (result) => {
          if (!controller.signal.aborted) setPoints(result);
        },
        (err) => {
          if (!controller.signal.aborted) setPreviewError(message(err));
        }
      );
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, hover, plot, snapshot, coordinator]);

  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    const card = panel.current,
      button = trigger.current;
    const anchor = plot?.current ?? document.getElementById(queryId ?? chartId) ?? button;
    const place = () => {
      const bounds = anchor.getBoundingClientRect();
      const right = bounds.right + 8;
      card.style.left = `${Math.max(
        8,
        right + card.offsetWidth + 8 <= window.innerWidth
          ? right
          : Math.min(bounds.left - 8 - card.offsetWidth, window.innerWidth - 8 - card.offsetWidth)
      )}px`;
      card.style.top = `${Math.max(8, Math.min(button.getBoundingClientRect().top, window.innerHeight - 8 - card.offsetHeight))}px`;
    };
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !card.contains(e.target) && !button.contains(e.target)) close(false);
    };
    place();
    card.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(card);
    observer.observe(anchor);
    const unsubscribe = editor.store.listen(place);
    window.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer.disconnect();
      unsubscribe();
      window.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [open, plot, editor, chartId, queryId]);

  const highlight = useMemo(
    () =>
      snapshot && {
        validTableNames: new Set([snapshot.name]),
        queries: new Set([snapshot.name]),
        upstreamTableNames: [snapshot.name],
        columnMapping: Object.fromEntries(
          snapshot.search.schema.map((col) => [col.name.toLowerCase(), [{ ...col, tableName: snapshot.name }]])
        ),
      },
    [snapshot]
  );
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={queryId ? "kavla-selection-explain-tab" : "kavla-scatter__button kavla-scatter__button--icon"}
        aria-label={queryId ? "Explain" : "Explain selection"}
        title={queryId ? "Explain" : "Explain selection"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else void explain();
        }}
      >
        <CircleQuestionMark size={queryId ? 17 : 14} aria-hidden />
        {queryId && !justIcons && <span>Explain</span>}
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            tabIndex={-1}
            role="dialog"
            id={dialogId}
            aria-label="Explain selection"
            data-explain-chart={chartId}
            className="kavla-scatter__settings kavla-chart__explanation"
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <div className="kavla-scatter__settings-heading">
              Explain
              <button
                type="button"
                aria-label="Close explanation"
                className="kavla-scatter__button kavla-scatter__button--icon"
                onClick={() => close()}
              >
                <X size={14} aria-hidden />
              </button>
            </div>
            {(error || stage || !choices.length) && <div role="status">{error || stage || "No matching filters."}</div>}
            {error && (
              <button type="button" className="kavla-scatter__button" onClick={() => void explain()}>
                Search again
              </button>
            )}
            {!error &&
              choices.map((choice) => (
                <div
                  className="kavla-chart__rule"
                  key={choice.predicate}
                  onPointerEnter={() => setHover(choice.rule)}
                  onPointerLeave={() => setHover(null)}
                  onFocus={() => setHover(choice.rule)}
                  onBlur={() => setHover(null)}
                >
                  {exactSelectionFilter(choice.rule) ? (
                    <strong>Exact match</strong>
                  ) : (
                    <span>
                      {choice.rule.matched.toLocaleString()} of {choice.rule.selected.toLocaleString()} selected ·{" "}
                      {choice.rule.extra.toLocaleString()} extra
                    </span>
                  )}
                  <pre>
                    <StaticSQLHighlighter inline sql={choice.predicate} {...highlight} />
                  </pre>
                  <button type="button" className="kavla-scatter__button" onClick={() => apply(choice)}>
                    {queryId ? "Apply filter" : "Create query"}
                  </button>
                </div>
              ))}
            {plot && hover && !exactSelectionFilter(hover) && (
              <span>
                ○ Missed · + Extra
                {Math.max(hover.selected - hover.matched, hover.extra) > 250 ? " · Up to 250 of each shown" : ""}
              </span>
            )}
            {previewError && <span role="status">{previewError}</span>}
          </div>,
          document.body
        )}
      {open &&
        points.length > 0 &&
        plot?.current &&
        project &&
        createPortal(
          <svg className="kavla-chart__rule-preview" aria-hidden>
            {points.map((point, index) => {
              const { x, y } = project(point);
              return point.missed ? (
                <circle key={index} cx={x} cy={y} r={5} fill="none" stroke="#dc2626" strokeWidth={2} />
              ) : (
                <path key={index} d={`M${x - 5} ${y}h10 M${x} ${y - 5}v10`} stroke="#0369a1" strokeWidth={2.5} />
              );
            })}
          </svg>,
          plot.current
        )}
    </>
  );
}
