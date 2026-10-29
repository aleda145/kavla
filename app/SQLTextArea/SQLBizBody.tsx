import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { format } from "sql-formatter";
import { useEditor, useToasts, useValue } from "tldraw";
import {
  ArrowDownWideNarrow,
  Blocks,
  Brush,
  Calculator,
  Columns3,
  Combine,
  Database,
  FileQuestion,
  Filter,
  GitBranch,
  GitMerge,
  Layers,
  ListFilter,
  Sigma,
  SquareFunction,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  getSQLBizCardWidth,
  getSQLBizFilterPreviews,
  getSQLBizColumns,
  getSQLBizStep,
  getSQLBizGroupLayout,
  SQL_BIZ_CARD_GAP,
  SQL_BIZ_PREVIEW_LIMIT,
  type BizOperation,
  type BizStep,
  type BizSummary,
} from "./sqlBizSummary";
import type { DbtMacroShape } from "../Dbt/dbtTypes";
import { dbtColors } from "../Dbt/dbtColors";
import { getDbtQueryBizSummary, traceDbtBizMacros } from "../Dbt/dbtBizSummary";
import { navigateToDbtShape } from "../Dbt/dbtMacros";

import { useSchemaRegistry } from "../hooks/useSchemaRegistry";
import { buildSqlSchemaIndex } from "./schema-index";
import { StaticSQLHighlighter, type SQLHighlightTarget } from "./StaticSQLHighlighter";
import { SQLIdentifierHover } from "./SQLIdentifierHover";
import { usePopupPlacement } from "./usePopupPlacement";
import { SQLPopupHoverContext, useExclusivePopup } from "./useExclusivePopup";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { extractSQLBizOperation, getSQLBizExtractionPlan, isSQLBizExtracting } from "./extractSQLBizOperation";
import { useData } from "../client/useLocalServer";
import { useSQLBizFilterStats } from "./useSQLBizStats";
import { formatBizPercentage, type BizFilterPlan } from "./sqlBizFilterStats";
import { SQLBizBucketCount, SQLBizOperationStats } from "./SQLBizOperationStatsView";
import { SQLBizAnalysisControls } from "./SQLBizAnalysisControls";
import { useTldrawScrollArea } from "../DataSource/useTldrawScrollArea";
import { TldrawScrollAreaIndicator } from "../DataSource/TldrawScrollAreaIndicator";
import { useSQLBizQuery } from "./useSQLBizQuery";
import { hasBigQueryDependency } from "./sqlDependencies";
import { walkSQLDag } from "./walkSQLDag";

const sqlTextStyle: CSSProperties = {
  fontFamily: "monospace",
  fontSize: 12,
  fontWeight: 400,
  lineHeight: 1.4,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const operations: Record<BizOperation, { Icon: LucideIcon; color: string }> = {
  MACRO: { Icon: SquareFunction, color: dbtColors.surface },
  CTE: { Icon: Layers, color: "#bfdbfe" },
  READ: { Icon: Database, color: "#bfdbfe" },
  JOIN: { Icon: GitMerge, color: "#fed7aa" },
  FILTER: { Icon: Filter, color: "#99f6e4" },
  CALCULATE: { Icon: Calculator, color: "#fde68a" },
  BUCKET: { Icon: Blocks, color: "#fed7aa" },
  CLEAN: { Icon: Brush, color: "#99f6e4" },
  CONDITIONAL: { Icon: GitBranch, color: "#fecaca" },
  AGGREGATE: { Icon: Sigma, color: "#fbcfe8" },
  "FILTER GROUPS": { Icon: Filter, color: "#99f6e4" },
  WINDOW: { Icon: Layers, color: "#a5f3fc" },
  "FILTER WINDOW": { Icon: Filter, color: "#99f6e4" },
  SELECT: { Icon: Columns3, color: "#fef08a" },
  DEDUPLICATE: { Icon: Layers, color: "#d9f99d" },
  SORT: { Icon: ArrowDownWideNarrow, color: "#bbf7d0" },
  SKIP: { Icon: ListFilter, color: "#e7e5e4" },
  LIMIT: { Icon: ListFilter, color: "#bae6fd" },
  COMBINE: { Icon: Combine, color: "#cbd5e1" },
};

function OperationBadge({
  operation,
  onClick,
  title,
}: {
  operation: BizOperation;
  onClick?: () => void;
  title?: string;
}) {
  const { Icon, color } = operations[operation];
  const label = operation === "MACRO" ? "Macro" : operation === "CONDITIONAL" ? "CLASSIFY" : operation;
  const Tag = onClick ? "button" : "span";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      title={title}
      aria-label={onClick ? title : undefined}
      onPointerDown={onClick ? (event) => event.stopPropagation() : undefined}
      onKeyDown={onClick ? (event) => event.stopPropagation() : undefined}
      onClick={
        onClick
          ? (event) => {
              event.stopPropagation();
              onClick();
            }
          : undefined
      }
      className={
        onClick
          ? "cursor-pointer hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black"
          : undefined
      }
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        fontSize: 10,
        lineHeight: "14px",
        fontWeight: 800,
        marginBottom: 8,
        alignSelf: "flex-start",
        padding: "3px 6px",
        borderRadius: 999,
        border: "1px solid #000",
        background: color,
        color: "#000",
        fontFamily: "inherit",
        whiteSpace: "nowrap",
      }}
    >
      <Icon size={13} strokeWidth={2} aria-hidden style={{ flexShrink: 0 }} />
      <span className={onClick && operation !== "MACRO" ? "kavla-control-label" : undefined}>{label}</span>
    </Tag>
  );
}

function OperationBadges({ step, analysisShape, onNavigate }: {
  step: BizStep;
  analysisShape?: SQLTextAreaShape;
  onNavigate: () => void;
}) {
  const editor = useEditor();
  const macros = [...new Map(step.macros?.map((macro) => [macro.shapeId, macro])).values()];
  return (
    <div style={{ display: "flex", alignItems: "flex-start", gap: 6, flexWrap: "wrap" }}>
      {macros.map((macro) => (
        <OperationBadge
          key={macro.shapeId}
          operation="MACRO"
          title={`Open macro ${macro.name} · ${macro.path}`}
          onClick={() => {
            onNavigate();
            navigateToDbtShape(editor, macro.shapeId);
          }}
        />
      ))}
      {(step.label !== "MACRO" || !macros.length) && <OperationBadge operation={step.label} />}
      {analysisShape && step.stats && "kind" in step.stats && step.stats.kind === "buckets" && (
        <SQLBizBucketCount shape={analysisShape} plan={step.stats} />
      )}
    </div>
  );
}

type SQLBizProps = { text: string; shape: SQLTextAreaShape; allowAnalysis: boolean };

export function SQLBizBody({ text, shape, allowAnalysis }: SQLBizProps) {
  const editor = useEditor();
  const traced = useValue("Biz macro calls", () => traceDbtBizMacros(editor, text), [editor, text]);
  const query = useSQLBizQuery(traced.text, shape.id);
  const allowCompiledAnalysis = useValue(
    "Biz analysis for compiled SQL",
    () => {
      if (!allowAnalysis || query.sql === undefined) return false;
      if (query.sql === text) return true;
      const dag = walkSQLDag(editor, query.sql, shape.id, { skipBigQueryKnobValues: true });
      return dag.ok && !hasBigQueryDependency(dag.plan.orderedDependencies);
    },
    [editor, shape.id, allowAnalysis, query.sql, text]
  );
  if (query.sql === undefined) {
    return (
      <div style={{ padding: 12, fontSize: 12, overflow: "auto", minHeight: 0 }}>
        {query.error ? (
          <>
            <pre role="alert" className="text-red-700 whitespace-pre-wrap">
              {query.error}
            </pre>
            <button
              className="mt-2 px-2 py-1 border-2 border-black rounded bg-white text-black font-bold cursor-pointer"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                query.retry();
              }}
            >
              Retry
            </button>
          </>
        ) : (
          "Compiling dbt SQL…"
        )}
      </div>
    );
  }
  return (
    <SQLBizPipeline
      text={query.sql}
      shape={shape}
      allowAnalysis={allowCompiledAnalysis}
      summary={getDbtQueryBizSummary(query.sql, traced.traces)}
    />
  );
}

export function SQLBizPipeline({
  text,
  shape,
  summary,
  allowAnalysis,
}: {
  text: string;
  shape: SQLTextAreaShape | DbtMacroShape;
  summary: BizSummary;
  allowAnalysis: boolean;
}) {
  const registry = useSchemaRegistry();
  const schema = useMemo(() => buildSqlSchemaIndex(registry), [registry]);
  const upstreamTableNames = (shape.props.upstreamShapeIds ?? []).flatMap((id) => {
    const entry = registry[id];
    return entry ? [entry.tableName] : [];
  });
  const renderIdentifier = (content: ReactNode, target: SQLHighlightTarget) => {
    if (target.kind === "column" && !allowAnalysis) return content;
    if (target.kind === "knob") {
      return (
        <SQLIdentifierHover target={target} ownerShapeId={shape.id}>
          {content}
        </SQLIdentifierHover>
      );
    }
    const tableName = target.kind === "column" ? target.column.tableName : target.tableName;
    return (
      <SQLIdentifierHover
        target={target}
        ownerShapeId={shape.id}
        tableId={schema.tableNameToId.get(tableName)}
        columns={schema.fullSchemaConfig[tableName]}
      >
        {content}
      </SQLIdentifierHover>
    );
  };
  const highlight = (sql: string) => (
    <StaticSQLHighlighter
      shapeId={shape.id}
      inline
      sql={sql}
      contextSql={text}
      validTableNames={schema.tableNames}
      sources={schema.sources}
      queries={schema.queries}
      columnMapping={schema.columnMapping}
      upstreamTableNames={upstreamTableNames}
      renderIdentifier={renderIdentifier}
    />
  );
  const container = useRef<HTMLDivElement | null>(null);
  const scrollArea = useTldrawScrollArea();
  const setScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      container.current = node;
      scrollArea.ref(node);
    },
    [scrollArea.ref]
  );
  const draggingScrollbar = useRef(false);
  useEffect(() => {
    const release = () => {
      draggingScrollbar.current = false;
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, []);
  const errorMessage = useRef<HTMLPreElement>(null);
  const [available, setAvailable] = useState({ w: 0, h: 0 });
  const columns = getSQLBizColumns(summary, available);
  const grid = columns.length > 1 && columns.length < summary.steps.length;

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => {
      const errorHeight = errorMessage.current ? errorMessage.current.offsetHeight + 12 : 0;
      const next = {
        w: Math.max(0, element.clientWidth - 28),
        h: Math.max(0, element.clientHeight - 24 - errorHeight),
      };
      setAvailable((previous) => (previous.w === next.w && previous.h === next.h ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (errorMessage.current) observer.observe(errorMessage.current);
    return () => observer.disconnect();
  }, [summary.error]);
  const [detail, setDetail] = useState<OperationDetail | null>(null);
  const [pinned, setPinned] = useState<OperationDetail | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelHoverTimer = () => clearTimeout(hoverTimer.current);
  const claimPopup = useExclusivePopup(Boolean(detail), () => {
    clearTimeout(hoverTimer.current);
    setDetail(null);
  });
  const claimPinnedPopup = useExclusivePopup(Boolean(pinned), () => setPinned(null), "pinned");
  const pinDetail = (next: OperationDetail) => {
    cancelHoverTimer();
    if (claimPinnedPopup(next.anchor)) {
      setDetail(null);
      setPinned(next);
    }
  };
  const closeHoverSoon = () => {
    cancelHoverTimer();
    hoverTimer.current = setTimeout(() => setDetail(null), 600);
  };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  useEffect(() => {
    clearTimeout(hoverTimer.current);
    setDetail(null);
    setPinned(null);
  }, [text]);
  useEffect(() => {
    if (!detail && !pinned) return;
    const dismiss = () => {
      clearTimeout(hoverTimer.current);
      setDetail(null);
      setPinned(null);
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-sql-popup], [data-sql-biz-card]")) return;
      dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [detail, pinned]);

  const pinnedStep = pinned ? getSQLBizStep(summary, pinned.path) : undefined;
  const activeStep = detail ? getSQLBizStep(summary, detail.path) : undefined;
  const renderStep = (step: BizStep, path: number[], availableWidth: number): ReactNode => {
    const group = step.children ? getSQLBizGroupLayout(step, availableWidth) : null;
    const label = step.label === "CONDITIONAL" ? "CLASSIFY" : step.label;
    const card = step.card ?? { primary: step.detail };
    const showDetail = (anchor: HTMLElement) => {
      pinDetail({ path, anchor });
    };
    const showHover = (anchor: HTMLElement) => {
      cancelHoverTimer();
      if (pinned?.path.join(".") === path.join(".")) return;
      hoverTimer.current = setTimeout(() => {
        if (claimPopup(anchor)) setDetail({ path, anchor });
      }, 200);
    };
    return (
      <li key={path.join(".")} style={{ display: "flex", minWidth: 0 }}>
        <div
          role="button"
          tabIndex={0}
          data-sql-biz-card
          onPointerEnter={(event) => {
            if (
              !(event.target instanceof Element) ||
              event.target.closest("[data-sql-biz-card]") !== event.currentTarget
            )
              return;
            if (event.target instanceof Element && event.target.closest("[data-sql-identifier]")) return;
            showHover(event.currentTarget);
          }}
          onPointerOver={(event) => {
            if (
              !(event.target instanceof Element) ||
              event.target.closest("[data-sql-biz-card]") !== event.currentTarget
            )
              return;
            if (event.target instanceof Element && event.target.closest("[data-sql-identifier]")) {
              cancelHoverTimer();
              setDetail(null);
            } else if (group) showHover(event.currentTarget);
          }}
          onPointerLeave={closeHoverSoon}
          aria-label={`${step.scope ? `${step.scope}: ` : ""}${label}: ${card.primary}${card.secondary ? `, ${card.secondary}` : ""}`}
          aria-expanded={pinned?.path.join(".") === path.join(".") || detail?.path.join(".") === path.join(".")}
          aria-haspopup="dialog"
          onPointerDown={(event) => event.stopPropagation()}
          onFocus={(event) => {
            if (event.target === event.currentTarget) showDetail(event.currentTarget);
          }}
          onClick={(event) => {
            event.stopPropagation();
            showDetail(event.currentTarget);
          }}
          onBlur={closeHoverSoon}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              setDetail(null);
              setPinned(null);
            }
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              showDetail(event.currentTarget);
            }
          }}
          className="hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
            width: getSQLBizCardWidth(step, availableWidth),
            minHeight: 82,
            padding: group ? "10px" : "10px 12px",
            boxSizing: "border-box",
            border: group ? "2px dashed #000" : "2px solid #000",
            borderRadius: 8,
            background: "#fff",
            color: "#000",
            textAlign: "left",
            fontFamily: "Inter, sans-serif",
            fontSize: 12,
            fontWeight: 400,
            lineHeight: 1.4,
            cursor: "pointer",
          }}
        >
          {step.scope && path.length === 1 && (
            <span
              style={{
                fontSize: 9,
                color: "#000",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                marginBottom: 4,
              }}
            >
              {step.scope}
            </span>
          )}
          {group ? (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <OperationBadge operation="CTE" />
                <span style={{ fontFamily: "monospace", fontSize: 12, fontWeight: 700 }}>{card.primary}</span>
              </div>
              <ol
                aria-label={`${step.cteName} CTE operations`}
                style={{
                  display: "grid",
                  gridTemplateColumns: group.columns.map((width) => `${width}px`).join(" "),
                  gap: SQL_BIZ_CARD_GAP,
                  listStyle: "none",
                  margin: 0,
                  padding: 0,
                  alignItems: "start",
                }}
              >
                {step.children?.map((child, index) =>
                  renderStep(child, [...path, index], group.columns[index % group.columns.length])
                )}
              </ol>
            </>
          ) : (
            <>
              <OperationBadges
                step={step}
                analysisShape={shape.type === "sql-text-area" && allowAnalysis ? shape : undefined}
                onNavigate={() => {
                  cancelHoverTimer();
                  setDetail(null);
                  setPinned(null);
                }}
              />
              {step.filter && !step.macros?.length && shape.type === "sql-text-area" ? (
                <FilterCounts
                  shape={shape}
                  plan={step.filter}
                  perCondition
                  preview={step}
                  highlight={highlight}
                  allowAnalysis={allowAnalysis}
                />
              ) : step.filterCards?.length && !step.macros?.length ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {getSQLBizFilterPreviews(step).map(({ card, index }) => (
                    <div key={index} style={{ display: "flex", flexDirection: "column" }}>
                      <BizCardText step={step} card={card} highlight={highlight} />
                    </div>
                  ))}
                  {step.filterCards.length > SQL_BIZ_PREVIEW_LIMIT && (
                    <span>+{step.filterCards.length - SQL_BIZ_PREVIEW_LIMIT} more</span>
                  )}
                </div>
              ) : (
                <>
                  <BizCardText step={step} highlight={highlight} />
                  {allowAnalysis && shape.type === "sql-text-area" && step.stats && (
                    <SQLBizOperationStats shape={shape} plan={step.stats} highlight={highlight} />
                  )}
                </>
              )}
            </>
          )}
        </div>
      </li>
    );
  };

  return (
    <div
      ref={setScrollRef}
      data-sql-biz-body
      aria-label="Query pipeline"
      onPointerDown={(event) => {
        const element = event.currentTarget;
        if (event.target !== element) return;
        const rect = element.getBoundingClientRect();
        const x = ((event.clientX - rect.left) * element.offsetWidth) / rect.width;
        const y = ((event.clientY - rect.top) * element.offsetHeight) / rect.height;
        // Include overlay scrollbars, whose width may not appear in clientWidth/clientHeight.
        const vertical =
          element.scrollHeight > element.clientHeight &&
          x >= element.offsetWidth - Math.max(16, element.offsetWidth - element.clientWidth);
        const horizontal =
          element.scrollWidth > element.clientWidth &&
          y >= element.offsetHeight - Math.max(16, element.offsetHeight - element.clientHeight);
        draggingScrollbar.current = vertical || horizontal;
        if (draggingScrollbar.current) event.stopPropagation();
      }}
      onPointerMove={(event) => {
        if (draggingScrollbar.current) event.stopPropagation();
      }}
      onPointerUp={(event) => {
        if (draggingScrollbar.current) event.stopPropagation();
        draggingScrollbar.current = false;
      }}
      onPointerCancel={() => {
        draggingScrollbar.current = false;
      }}
      onWheel={scrollArea.onWheel}
      onScroll={() => {
        cancelHoverTimer();
        setDetail(null);
      }}
      style={{
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        display: "flex",
        flexDirection: "column",
        padding: "12px 14px",
        background: "#fff",
      }}
    >
      <TldrawScrollAreaIndicator indicator={scrollArea.indicator} />
      {summary.steps.length ? (
        <ol
          aria-label="Query operations in order"
          style={{
            display: "grid",
            gridTemplateColumns: columns.map((width) => `${width}px`).join(" "),
            alignItems: "start",
            justifyItems: "center",
            gap: SQL_BIZ_CARD_GAP,
            listStyle: "none",
            width: "max-content",
            margin: grid ? "0 auto" : "auto",
            padding: 0,
            flexShrink: 0,
          }}
        >
          {summary.steps.map((step, index) => renderStep(step, [index], available.w))}
        </ol>
      ) : !summary.error ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            color: "#000",
            padding: "12px 0",
          }}
        >
          <FileQuestion size={22} aria-hidden />
          <span style={{ fontSize: 12 }}>{summary.note ?? "No query yet."}</span>
        </div>
      ) : null}
      {summary.error && (
        <pre
          ref={errorMessage}
          role="alert"
          onPointerDown={(event) => event.stopPropagation()}
          style={{
            margin: summary.steps.length ? "12px 0 0" : 0,
            fontSize: 12,
            color: "#b91c1c",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            userSelect: "text",
            flexShrink: 0,
          }}
        >
          {summary.error}
        </pre>
      )}
      {pinned && pinnedStep && (
        <OperationPopup
          detail={pinned}
          step={pinnedStep}
          pinned
          shape={shape}
          allowAnalysis={allowAnalysis}
          highlight={highlight}
          onClose={() => setPinned(null)}
          onPointerEnter={cancelHoverTimer}
          onPointerLeave={() => {}}
        />
      )}
      {detail && detail.path.join(".") !== pinned?.path.join(".") && activeStep && (
        <OperationPopup
          detail={detail}
          step={activeStep}
          pinned={false}
          shape={shape}
          allowAnalysis={allowAnalysis}
          highlight={highlight}
          onClose={() => setDetail(null)}
          onPointerEnter={cancelHoverTimer}
          onPointerLeave={closeHoverSoon}
        />
      )}
    </div>
  );
}

type OperationDetail = { path: number[]; anchor: HTMLElement };

function BizCardText({
  step,
  card = step.card ?? { primary: step.detail },
  highlight,
}: {
  step: BizStep;
  card?: NonNullable<BizStep["card"]>;
  highlight: (sql: string) => ReactNode;
}) {
  return (
    <>
      <span style={sqlTextStyle}>{highlight(card.primary)}</span>
      {card.secondary && <span style={{ ...sqlTextStyle, marginTop: 6 }}>{highlight(card.secondary)}</span>}
    </>
  );
}

function FilterCounts({
  shape,
  plan,
  perCondition = false,
  popup = false,
  preview,
  highlight,
  allowAnalysis,
}: {
  shape: SQLTextAreaShape;
  plan: BizFilterPlan;
  perCondition?: boolean;
  popup?: boolean;
  preview?: BizStep;
  highlight?: (sql: string) => ReactNode;
  allowAnalysis: boolean;
}) {
  const analysis = useSQLBizFilterStats(shape, plan, perCondition, allowAnalysis);
  const { state } = analysis;
  const previews = preview
    ? getSQLBizFilterPreviews(preview, state.status === "ready" ? state.counts.conditions : undefined)
    : [];
  const moreFilters = Math.max(0, (preview?.filterCards?.length ?? 1) - SQL_BIZ_PREVIEW_LIMIT);
  const conditions =
    popup && !("error" in plan)
      ? plan.conditions.map((sql, index) => ({ sql, index }))
      : previews.map(({ card, index }) => ({ sql: card.primary, index }));
  const percentage = (removed: number, input: number, nulls?: number) => (
    <span className="inline-flex shrink-0 items-baseline gap-1 whitespace-nowrap">
      <span
        title={`${removed.toLocaleString()} of ${input.toLocaleString()} input rows removed`}
        aria-label={`${removed.toLocaleString()} of ${input.toLocaleString()} input rows removed`}
        tabIndex={0}
        className="font-mono text-[10px] font-bold text-black tabular-nums text-right"
        style={{ whiteSpace: "nowrap", cursor: "help" }}
      >
        {formatBizPercentage(removed, input)}
      </span>
      {nulls !== undefined && nulls > 0 && (
        <span
          title={`${nulls.toLocaleString()} of ${input.toLocaleString()} input rows removed because the condition evaluated to NULL. Included in the removed percentage.`}
          aria-label={`${nulls.toLocaleString()} of ${input.toLocaleString()} input rows removed because the condition evaluated to NULL`}
          tabIndex={0}
          className="font-mono text-[9px] leading-3 text-black tabular-nums"
          style={{ cursor: "help" }}
        >
          ({formatBizPercentage(nulls, input)} NULL)
        </span>
      )}
    </span>
  );
  return (
    <div
      aria-live="polite"
      style={{ marginTop: preview ? 0 : 6, fontSize: 12, lineHeight: 1.4, overflowWrap: "anywhere" }}
    >
      {conditions.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", columnGap: 8 }}>
          {conditions.map(({ sql, index }) => (
            <div key={index} style={{ display: "contents" }}>
              <span style={{ ...sqlTextStyle, userSelect: popup ? "text" : undefined }}>
                {highlight ? highlight(sql) : sql}
              </span>
              {perCondition && state.status === "ready" ? (
                percentage(state.counts.conditions[index], state.counts.input, state.counts.conditionNulls[index])
              ) : (
                <span
                  className="font-mono text-[10px] text-black text-right"
                  title={state.status === "loading" ? "Counting rows removed" : undefined}
                >
                  {state.status === "loading" ? "…" : ""}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {moreFilters > 0 && <div className="mt-1">+{moreFilters} more</div>}
      {!popup && state.status === "loading" && <span className="font-mono text-[10px] text-black">Counting rows…</span>}
      {!popup && state.status === "waiting" && (
        <span className="font-mono text-[10px] text-black">Waiting for query…</span>
      )}
      {state.status === "error" && <div className="text-xs font-bold text-red-500">{state.error}</div>}
      {state.status === "ready" && (
        <div className="flex justify-between items-start gap-2 mt-1 pt-1 border-t border-gray-200">
          <span className="font-mono text-[10px] text-black">Total excluded</span>
          {percentage(state.counts.removed, state.counts.input, state.counts.nulls)}
        </div>
      )}
      {allowAnalysis && popup && !("error" in plan) && (
        <SQLBizAnalysisControls {...analysis} loading={state.status === "loading"} />
      )}
    </div>
  );
}

function OperationPopup({
  detail,
  step,
  pinned,
  shape,
  allowAnalysis,
  highlight,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: {
  detail: OperationDetail;
  step: BizStep;
  pinned: boolean;
  shape: SQLTextAreaShape | DbtMacroShape;
  allowAnalysis: boolean;
  highlight: (sql: string) => ReactNode;
  onClose: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const editor = useEditor();
  const data = useData();
  const { addToast } = useToasts();
  const extracting = useValue("SQL extraction running", () => isSQLBizExtracting(editor, shape.id), [editor, shape.id]);
  const tooltipId = useId();
  const popover = useRef<HTMLDivElement>(null);
  const position = usePopupPlacement(detail.anchor, popover, shape.id);
  const filterPlan = step.filter && !("error" in step.filter) ? step.filter : null;
  const popupWidth = filterPlan
    ? Math.min(640, Math.max(320, ...filterPlan.conditions.map((condition) => condition.length * 7.3 + 170)))
    : 320;
  const extraction = useValue(
    "Biz operation extraction",
    () => getSQLBizExtractionPlan(editor, shape.id, detail.path),
    [editor, shape.id, detail.path]
  );
  const formattedDetail = useMemo(() => {
    if (!step) return { sql: "", error: null };
    if (shape.type === "dbt-macro" && /\{[{%#]/.test(step.detail)) return { sql: step.detail, error: null };
    try {
      return {
        sql: format(step.detail, {
          language: "duckdb",
          keywordCase: "upper",
          tabWidth: 2,
          expressionWidth: 40,
          paramTypes: {
            custom: [
              { regex: "\\{[A-Za-z_][A-Za-z0-9_]*\\}" },
              // Keep the summary's separators alongside SQL fragments.
              { regex: "[·∩−]" },
            ],
          },
        }),
        error: null,
      };
    } catch (error) {
      return { sql: step.detail, error: error instanceof Error ? error.message : String(error) };
    }
  }, [step, shape.type]);

  return createPortal(
    <SQLPopupHoverContext.Provider value={{ onPointerEnter, onPointerLeave }}>
      <div
        ref={popover}
        data-sql-popup
        data-sql-biz-popup
        data-sql-popup-pinned={pinned || undefined}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onFocus={onPointerEnter}
        id={tooltipId}
        role="dialog"
        aria-label={`${step.label} operation details`}
        tabIndex={0}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") onClose();
        }}
        style={{
          position: "fixed",
          ...position,
          width: popupWidth,
          maxWidth: "calc(100vw - 16px)",
          maxHeight: filterPlan || step.stats ? "calc(100vh - 16px)" : "min(240px, calc(100vh - 16px))",
          overflow: "auto",
          padding: "10px 12px",
          boxSizing: "border-box",
          border: "2px solid #000",
          borderRadius: 8,
          boxShadow: "4px 4px 0 #000",
          background: "#fff",
          color: "#000",
          fontFamily: "Inter, sans-serif",
          fontSize: 12,
          pointerEvents: "all",
          zIndex: pinned ? 1000001 : 999999,
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
          <OperationBadges
            step={step}
            analysisShape={shape.type === "sql-text-area" && allowAnalysis ? shape : undefined}
            onNavigate={onClose}
          />
          <span style={{ display: "flex", gap: 8 }}>
            {shape.type === "sql-text-area" && (
              <span
                title={
                  extraction.enabled
                    ? extraction.direction === "upstream"
                      ? "Extracts Upstream"
                      : "Extract Downstream"
                    : extraction.reason
                }
              >
                <button
                  type="button"
                  disabled={!extraction.enabled || extracting}
                  aria-busy={extracting}
                  aria-label={extraction.enabled ? `Extract ${extraction.direction}` : "Extract"}
                  aria-describedby={extraction.enabled ? undefined : `${tooltipId}-extraction`}
                  className="h-7 px-2 rounded border-2 border-black bg-white text-xs font-bold cursor-pointer hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  onClick={async (event) => {
                    event.stopPropagation();
                    if (!extraction?.enabled || extracting) return;
                    try {
                      const extracted = await extractSQLBizOperation(
                        editor,
                        shape.id,
                        detail.path,
                        shape.props.text,
                        data
                      );
                      addToast({
                        title: `Extracted to ${extracted.name}`,
                        severity: "success",
                        actions: [
                          {
                            label: "Go to query",
                            type: "primary",
                            onClick: () => {
                              const bounds = editor.getShapePageBounds(extracted.id);
                              if (!bounds) return;
                              editor.select(extracted.id);
                              editor.zoomToBounds(bounds, {
                                targetZoom: editor.getZoomLevel(),
                                animation: { duration: 250 },
                              });
                            },
                          },
                        ],
                      });
                      onClose();
                    } catch (error) {
                      addToast({
                        title: "Could not extract operation",
                        description: error instanceof Error ? error.message : String(error),
                        severity: "error",
                      });
                    }
                  }}
                >
                  {extracting ? "Extracting…" : "Extract"}
                </button>
              </span>
            )}
            {pinned && (
              <button
                type="button"
                aria-label="Close operation details"
                onClick={onClose}
                className="h-7 w-7 flex items-center justify-center rounded border-2 border-black bg-white cursor-pointer hover:bg-gray-100"
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </span>
        </div>
        {shape.type === "sql-text-area" && !extraction.enabled && (
          <span id={`${tooltipId}-extraction`} className="sr-only">
            {extraction.reason}
          </span>
        )}
        {step.scope && <div style={{ marginTop: 4, color: "#000" }}>{step.scope}</div>}
        {step.macros && <div style={{ fontSize: 10, fontWeight: 800, margin: "8px 0" }}>COMPILED SQL</div>}
        {(!filterPlan || step.macros?.length) && (
          <pre
            style={{
              ...sqlTextStyle,
              margin: "6px 0 0",
              userSelect: "text",
            }}
          >
            {highlight(formattedDetail.sql)}
          </pre>
        )}
        {!filterPlan && formattedDetail.error && (
          <pre role="alert" style={{ color: "#b91c1c", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {formattedDetail.error}
          </pre>
        )}
        {shape.type === "sql-text-area" && step.filter && (
          <FilterCounts
            shape={shape}
            plan={step.filter}
            perCondition
            popup
            highlight={highlight}
            allowAnalysis={allowAnalysis}
          />
        )}
        {allowAnalysis && shape.type === "sql-text-area" && step.stats && (
          <SQLBizOperationStats shape={shape} plan={step.stats} popup highlight={highlight} />
        )}
      </div>
    </SQLPopupHoverContext.Provider>,
    document.body
  );
}
