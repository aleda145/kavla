import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  HTMLContainer,
  getDefaultColorTheme,
  STROKE_SIZES,
  useToasts,
  useValue,
  type Editor,
  type TLDrawShape,
  type TLShapeId,
} from "tldraw";
import {
  ArrowUpRight,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUpLeft,
  ArrowDownRight,
  ArrowDownLeft,
  CircleAlert,
  Contrast,
  Spline,
  Tag,
  Lasso,
  ScatterChart,
  SquareDashed,
  Settings2,
  Search,
  X,
  LineChart,
  BarChart3,
} from "lucide-react";
import { densityScale, densityOpacity, groupColor, groupLabel } from "./appearance";
import "./native-scatter.css";
import { Priority } from "@uwdata/mosaic-core";
import { barAggregationLabels, type ChartShape } from "../chart-shape-types";
import { ChartSelect } from "../ChartSelect";
import { ActionButtonMenu, type ActionButtonOption } from "../../src/components/ActionButtonMenu";
import { useTldrawScrollArea } from "../../DataSource/useTldrawScrollArea";
import { TldrawScrollAreaIndicator } from "../../DataSource/TldrawScrollAreaIndicator";
import { createBarQuery } from "./create-bar-query";
import type { GroupBarsBy } from "./bar-query";
import { BrokenChart } from "./BrokenChart";
import { ExplainSelection } from "./ExplainSelection";
import { SelectionFilterPreview, selectionFilterPreview } from "./SelectionFilterPreview";
import { AutoChartSuggestion } from "./AutoChartSuggestion";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { useData } from "../../client/useLocalServer";
import { useJustIcons } from "../../client/justIcons";
import { queryActionButtonClass } from "../../SQLTextArea/SQLTextAreaActionBar";
import { SQL_RESULT_BUTTON_CLASS } from "../../SQLResultArea/sql-result-area-styles";
import { setSQLResultSort } from "../../SQLResultArea/sql-result-sorting";
import { executeSQLShape } from "../../SQLTextArea/executeSQLShape";
import { toValidSqlName } from "../../util/sql";
import { getUniqueName } from "../../util/getUniqueName";
import { createLinkedQuery } from "../../SQLTextArea/createLinkedQuery";
import { chartSlice, type SliceSide } from "./chart-slice";
import {
  drawingVertices,
  registerChartLasso,
  removeCapturedDrawings,
  restoredDrawing,
  type CaptureMode,
  type ChartDrawing,
} from "./chart-lasso";
import { lassoLoop, limitLassoVertices } from "./lasso-loop";
import { createStrokeBand, strokeBandRegion } from "./stroke-band";
import { enclosesArea, joinLassoStrokes } from "./join-lasso-strokes";
import {
  chartGeometry,
  chartHighlights,
  drawingToPlotPoints,
  firstPlotEntry,
  selectionBounds,
  selectionRegion,
} from "./geometry";
import { useSelectionDrag } from "./useSelectionDrag";
import {
  ChartConfigurationError,
  RepeatedBarKeysError,
  TooManyBarsError,
  loadChartData,
  chartYLabel,
  isNumericColumn,
  xKindFor,
  yBaseline,
  type ChartData,
  type ChartKind,
  type ChartQuery,
} from "./chart-data";
import { SeriesMarks } from "./SeriesMarks";
import { restoreRemoteQueryView } from "../../SQLTextArea/restoreRemoteQueryView";
import { exportNativeChart } from "./export-chart";
import {
  identifier,
  selectsPoint,
  hasSelectableArea,
  serializeSelections,
  selectionSQL,
  validatePolygon,
  type ChartSelection,
  type Point,
} from "./selection";
import {
  chartRowsRelations,
  getSelectedAreaSource,
  queriesForSelectedArea,
  type ChartRowsRelation,
} from "../../SQLTextArea/selected-area";
import { scatterSource } from "./source";
import { areaOnPlot, chartAreaValue, readChartSelections, setChartArea } from "./chart-selection";
import { ScatterMarks } from "./ScatterMarks";
import { ScatterAxes } from "./ScatterAxes";
import { ScatterTooltip } from "./ScatterTooltip";
import { useVisualizationSession } from "./VisualizationProvider";

const headerHeight = 42;
const axisBarHeight = 64;
const iconBarWidth = 56;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
type Loaded = ChartData & { revision: string };

const sideIcons = {
  Above: ArrowUp,
  Below: ArrowDown,
  Left: ArrowLeft,
  Right: ArrowRight,
  "Upper left": ArrowUpLeft,
  "Upper right": ArrowUpRight,
  "Lower left": ArrowDownLeft,
  "Lower right": ArrowDownRight,
  "Along stroke": Spline,
  "Close outline": Lasso,
};

type StrokeChoice = SliceSide | "Along stroke" | "Close outline";
type PendingSlice = {
  drawing: ChartDrawing;
  chartTransform: string;
  drawingTransform: string;
  requestKey: string;
  width: number;
  height: number;
  choices: { label: StrokeChoice; selection: ChartSelection }[];
};

class ChartSourceError extends Error {}

function stopControlPointerDown(event: React.PointerEvent<HTMLDivElement>) {
  if (event.target instanceof Element && event.target.closest("button, [role='menu']")) {
    event.stopPropagation();
  }
}

async function withResultView<T>(
  load: () => PromiseLike<T>,
  sourceId: TLShapeId,
  editor: Editor,
  runRemoteQuery: ReturnType<typeof useData>["runRemoteQuery"],
  isCurrent: () => boolean
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!isCurrent() || !/_kavla_result_[a-f0-9]+.*does not exist/is.test(message(error))) throw error;
    const sourceShape = editor.getShape<SQLTextAreaShape>(sourceId);
    if (!sourceShape) throw new ChartSourceError("The source query no longer exists.");
    try {
      await restoreRemoteQueryView(editor, sourceShape, runRemoteQuery);
    } catch (restoreError) {
      throw new ChartSourceError(message(restoreError));
    }
    if (!isCurrent()) throw error;
    return await load();
  }
}

export function NativeChart({ editor, shape }: { editor: Editor; shape: ChartShape }) {
  const actionBarWidth = useJustIcons() ? iconBarWidth : 128;
  const { coordinator } = useVisualizationSession();
  const data = useData();
  const { addToast } = useToasts();
  const visible = useValue("native scatter visible", () => !editor.getCulledShapes().has(shape.id), [editor, shape.id]);
  const sourceState = useValue(
    "native scatter source",
    () => {
      try {
        return JSON.stringify({ source: scatterSource(editor, shape) });
      } catch (error) {
        return JSON.stringify({ error: message(error) });
      }
    },
    [editor, shape.props.sourceShapeId, shape.props.limit]
  );
  const sourceInfo = useMemo(
    () => JSON.parse(sourceState) as { source?: ReturnType<typeof scatterSource>; error?: string },
    [sourceState]
  );
  const source = sourceInfo.source;
  const compact = shape.props.w < 280 || shape.props.h < 260;
  const kind = (shape.props.chartType ?? "scatter") as ChartKind;
  const barAggregation = kind === "bar" ? (shape.props.barAggregation ?? "sum") : undefined;
  const hasAxes = Boolean(shape.props.x && (shape.props.y || barAggregation === "count"));
  const xKind = xKindFor(
    shape.props.x ?? "",
    source?.schema.find((column) => column.name === shape.props.x)?.type ?? "",
    kind
  );
  const stacked = Boolean(shape.props.color && shape.props.isStacked && kind === "bar");
  const selectionInputSQL = source?.selectionInputSQL;
  const canSelect = Boolean(selectionInputSQL) && (kind === "line" || kind === "bar" || kind === "scatter");
  const areaValue = useValue("placed chart area", () => chartAreaValue(editor, shape), [editor, shape]);
  const saved = useMemo(() => {
    try {
      return { regions: readChartSelections(areaValue, shape.id), error: null };
    } catch (error) {
      return { regions: [], error: message(error) };
    }
  }, [areaValue, shape.id]);
  const { regions } = saved;
  const firstRegion = regions[0];
  const chartRows = useMemo(() => chartRowsRelations(shape.props.name, regions), [shape.props.name, regions]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [labelEditor, setLabelEditor] = useState<{ drawingId: string; initialValue: string } | null>(null);
  const { exploredId, groupedId } = useValue(
    "chart drawing queries",
    () => {
      const queries = queriesForSelectedArea(editor, shape.id);
      const uses = (query: SQLTextAreaShape, kind: ChartRowsRelation["kind"]) =>
        getSelectedAreaSource(editor, query.props.text, query)?.bindings.some((row) => row.kind === kind);
      return {
        exploredId: queries.find((query) => uses(query, "selection"))?.id,
        groupedId: queries.find((query) => uses(query, "clustered"))?.id,
      };
    },
    [editor, shape.id]
  );
  const plotElement = useRef<HTMLDivElement>(null);
  const sliceMenu = useRef<HTMLDivElement>(null);
  const [pendingSlice, setPendingSlice] = useState<PendingSlice | null>(null);
  const dismissSlice = () => {
    setPendingSlice((current) => (current === pendingSlice ? null : current));
    setHoveredSide(null);
  };
  const [hoveredQuery, setHoveredQuery] = useState<string | null>(null);
  const [hoveredSide, setHoveredSide] = useState<StrokeChoice | null>(null);
  const sliceDrawingCurrent = useValue(
    "chart slice drawing",
    () => {
      if (
        !pendingSlice ||
        editor.getShape(pendingSlice.drawing.id) !== pendingSlice.drawing ||
        !editor.getShape(shape.id)
      )
        return false;
      return (
        !editor.getIsReadonly() &&
        !editor.isShapeOrAncestorLocked(shape.id) &&
        !editor.isShapeOrAncestorLocked(pendingSlice.drawing.id) &&
        editor.getShapePageTransform(shape.id).toCssString() === pendingSlice.chartTransform &&
        editor.getShapePageTransform(pendingSlice.drawing.id).toCssString() === pendingSlice.drawingTransform
      );
    },
    [editor, shape.id, pendingSlice]
  );
  const currentTool = useValue("chart outline tool", () => editor.getCurrentToolId(), [editor]);
  const capturing = (currentTool === "draw" || currentTool === "geo" || currentTool === "line") && canSelect;
  const controlsHeight = compact ? 0 : 28 + (shape.props.color ? 24 : 0);
  const [exporting, setExporting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsId = useId();
  const settingsRef = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const zoomLevel = useValue("native scatter zoom", () => editor.getZoomLevel(), [editor]);
  useLayoutEffect(() => {
    if (!settingsOpen) return;
    const panel = settingsRef.current;
    const button = settingsButton.current;
    const chart = document.getElementById(shape.id);
    if (!panel || !button || !chart) return;
    const place = () => {
      const bounds = chart.getBoundingClientRect();
      const gap = 8;
      const right = bounds.right + gap;
      const left = bounds.left - gap - panel.offsetWidth;
      panel.style.left = `${right + panel.offsetWidth + gap > window.innerWidth && left >= gap ? left : right}px`;
      const top = button.getBoundingClientRect().bottom - panel.offsetHeight;
      panel.style.top = `${Math.max(gap, Math.min(top, window.innerHeight - panel.offsetHeight - gap))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(chart);
    const unsubscribe = editor.store.listen(place);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      unsubscribe();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [editor, settingsOpen, shape.id]);
  useEffect(() => {
    if (!settingsOpen) return;
    settingsRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (settingsRef.current?.contains(target)) return;
      if (event.button === 0 && settingsButton.current?.contains(target)) return;
      setSettingsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setSettingsOpen(false);
        settingsButton.current?.focus();
      }
    };
    // Right-click panning consumes pointerdown during document capture.
    window.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [settingsOpen]);
  const innerWidth = shape.props.w - 8;
  const width = Math.max(1, innerWidth - actionBarWidth),
    height = Math.max(1, shape.props.h - headerHeight - controlsHeight - axisBarHeight - 8);
  const xLog = shape.meta.nativeXLog === true && xKind === "number",
    yLog = shape.meta.nativeYLog === true && kind !== "bar";
  // Plan for the widest plot so toggling toolbar labels only reprojects the existing marks.
  const queryWidth = Math.max(1, innerWidth - iconBarWidth - 90);
  const queryHeight = Math.max(1, height - 64);
  const [querySize, setQuerySize] = useState({ width: queryWidth, height: queryHeight });
  const [pixelRatio, setPixelRatio] = useState(zoomLevel);
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuerySize({ width: queryWidth, height: queryHeight });
      setPixelRatio(zoomLevel);
    }, 150);
    return () => clearTimeout(timer);
  }, [queryWidth, queryHeight, zoomLevel]);
  const [pickerActivated, setPickerActivated] = useState(false);
  const [columnLabels, setColumnLabels] = useState<Map<string, string> | null>(null);
  const [columnStatsError, setColumnStatsError] = useState<string | null>(null);
  const { runRemoteQuery } = data;
  useEffect(() => {
    setColumnLabels(null);
    setColumnStatsError(null);
    if (!pickerActivated || !visible || !source?.schema.length) return;
    const controller = new AbortController();
    const counts = source.schema.map(({ name }, i) => `count(*) - count(s.${identifier(name)}) AS n${i}`);
    const sql = `/* kavla-null-counts ${encodeURIComponent(source.revision)} */
      SELECT count(*) AS total, ${counts.join(", ")} FROM (${source.sql}) s`;
    const load = () => coordinator.query(sql, { signal: controller.signal });
    void withResultView(load, source.id, editor, runRemoteQuery, () => !controller.signal.aborted).then(
      (table) => {
        if (controller.signal.aborted) return;
        const row = table.toArray()[0];
        const labels = new Map<string, string>();
        source.schema.forEach(({ name }, i) => {
          const count = Number(row[`n${i}`]);
          if (count === 0) return;
          const total = Number(row.total);
          const rounded = Math.round((100 * count) / total);
          const percent = rounded === 0 ? "<1" : rounded === 100 && count < total ? ">99" : String(rounded);
          labels.set(name, `${name} (${percent}% NULL)`);
        });
        setColumnLabels(labels);
      },
      (error) => {
        if (!controller.signal.aborted) setColumnStatsError(message(error));
      }
    );
    return () => controller.abort();
  }, [coordinator, editor, runRemoteQuery, source, pickerActivated, visible]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loadingPlot, setLoadingPlot] = useState(false);
  const busy = source === null || loadingPlot;
  const [count, setCount] = useState<number | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const setMeta = useCallback(
    (patch: Record<string, string | boolean | null>) => {
      const current = editor.getShape(shape.id);
      if (current) editor.updateShape({ id: shape.id, type: "chart-shape", meta: { ...current.meta, ...patch } });
    },
    [editor, shape.id]
  );
  // Older documents kept the last failed drawing's message on the chart.
  useEffect(() => {
    const { nativeLassoError, nativeLassoDrawing } = shape.meta;
    if (typeof nativeLassoError !== "string" || typeof nativeLassoDrawing !== "string" || editor.getIsReadonly())
      return;
    const drawing = editor.getShape<TLDrawShape>(nativeLassoDrawing as TLShapeId);
    editor.run(
      () => {
        if (drawing?.type === "draw" && !drawing.meta.nativeLassoError) {
          editor.updateShape({ id: drawing.id, type: drawing.type, meta: { ...drawing.meta, nativeLassoError } });
        }
        setMeta({ nativeLassoError: null });
      },
      { history: "ignore" }
    );
  }, [editor, shape.meta.nativeLassoError, shape.meta.nativeLassoDrawing, setMeta]);
  const baseline = yBaseline(shape.props);
  const requestKey = JSON.stringify([
    source?.revision,
    shape.props.x,
    shape.props.y,
    shape.props.color,
    kind,
    barAggregation,
    shape.props.isStacked,
    baseline,
    shape.props.limit,
    xLog,
    yLog,
  ]);

  useEffect(() => {
    setError(null);
    if (!visible) {
      setLoadingPlot(false);
      return;
    }
    if (!source || !hasAxes) {
      setLoadingPlot(false);
      setLoaded(null);
      return;
    }
    let current = true;
    const requests: ReturnType<typeof coordinator.query>[] = [];
    // The revision is part of SQL because Mosaic 0.33 keys its cache by SQL.
    const stamp = `/* kavla-view ${encodeURIComponent(source.revision)} */\n`;
    const query: ChartQuery = (sql) => {
      if (!current) throw new DOMException("Chart query was cancelled.", "AbortError");
      const request = coordinator.query(sql);
      requests.push(request);
      return request;
    };
    setLoadingPlot(true);
    void (async () => {
      const load = () =>
        loadChartData(query, { ...source, sql: stamp + source.sql }, shape.props, {
          xLog,
          yLog,
          ...querySize,
        });
      const result = await withResultView(load, source.id, editor, data.runRemoteQuery, () => current);
      if (current) setLoaded({ ...result, revision: requestKey });
    })()
      .catch((error) => {
        if (current) {
          setError(error instanceof Error ? error : new Error(message(error)));
          setLoaded(null);
        }
      })
      .finally(() => {
        if (current) setLoadingPlot(false);
      });
    return () => {
      current = false;
      coordinator.cancel(requests);
    };
  }, [coordinator, requestKey, querySize.width, querySize.height, sourceState, visible]);

  const currentPlot = loaded?.revision === requestKey ? loaded : null;
  const autoIncludesZero =
    baseline === "auto" && currentPlot !== null && currentPlot.y.domain[0] <= 0 && currentPlot.y.domain[1] >= 0;
  const canEditSource = useValue(
    "chart source editable",
    () => Boolean(source && !editor.getIsReadonly() && !editor.isShapeOrAncestorLocked(source.id)),
    [editor, source]
  );
  const canGroupBars = useValue(
    "bar chart editable",
    () => Boolean(canEditSource && !editor.isShapeOrAncestorLocked(shape.id)),
    [editor, canEditSource, shape.id]
  );
  async function groupBars(mode: GroupBarsBy) {
    try {
      await createBarQuery(editor, data, shape, mode, new AbortController().signal);
    } catch (error) {
      addToast({ title: "Could not group bars", description: message(error), severity: "error" });
    }
  }
  async function orderSourceByX() {
    if (!source || !currentPlot?.lineBacktracks || !canEditSource) return;
    const upstream = editor.getShape<SQLTextAreaShape>(source.id);
    if (!upstream || upstream.props.isRunning || upstream.props.isDirty) return;
    try {
      const columns = (upstream.props.outputSchema ?? []).map((column) => column.name);
      const sql = setSQLResultSort(upstream.props.text, currentPlot.x.field, columns, "asc");
      editor.markHistoryStoppingPoint("order query by chart X");
      const result = await executeSQLShape(editor, data, upstream.id, sql, new AbortController().signal, {
        createMissingKnobs: false,
        includeSampleRows: false,
      });
      if (!result.success) throw new Error(result.error || "Could not sort the query.");
    } catch (error) {
      addToast({ title: "Could not order the source query", description: message(error), severity: "error" });
    }
  }
  const geometry = useMemo(
    () => (currentPlot ? chartGeometry(width, height, currentPlot.x, currentPlot.y) : null),
    [width, height, currentPlot]
  );
  // Rebind to the current categories and scales when the plot changes.
  const refreshArea = useEffectEvent(() => {
    if (
      !canSelect ||
      !regions.length ||
      !currentPlot ||
      !geometry ||
      !source ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    const next = regions.map((area) => areaOnPlot(area, shape, currentPlot, geometry, source));
    if (serializeSelections(next) !== areaValue) {
      editor.run(() => setChartArea(editor, shape.id, next), { history: "ignore" });
    }
  });
  useEffect(() => {
    refreshArea();
  }, [currentPlot, geometry, canSelect, areaValue]);
  function matchesPlot(area: ChartSelection) {
    if (
      !currentPlot ||
      area.sourceId !== source?.id ||
      area.x.field !== currentPlot.x.field ||
      area.y.field !== currentPlot.y.field
    )
      return false;
    const series = area.series;
    if (!series) return kind === "scatter" && xKind === "number";
    if (series.kind === "bar")
      return (
        kind === "bar" &&
        series.color === shape.props.color &&
        series.stacked === stacked &&
        (series.aggregation ?? "first") === barAggregation
      );
    return kind === series.kind && series.xKind === xKind;
  }
  const selectionCurrent = Boolean(
    canSelect &&
    regions.length &&
    regions.every(
      (area) =>
        matchesPlot(area) &&
        area.sourceRevision === source?.revision &&
        area.x.type === currentPlot?.x.type &&
        area.y.type === currentPlot?.y.type
    )
  );
  const slice =
    pendingSlice &&
    sliceDrawingCurrent &&
    currentPlot &&
    pendingSlice.requestKey === requestKey &&
    pendingSlice.width === shape.props.w &&
    pendingSlice.height === shape.props.h &&
    pendingSlice.choices[0].selection.sourceId === source?.id
      ? pendingSlice
      : null;
  useEffect(() => {
    if (pendingSlice && !slice) dismissSlice();
  }, [pendingSlice, slice]);
  useEffect(() => {
    if (!slice) return;
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !sliceMenu.current?.contains(event.target)) {
        setPendingSlice((current) => (current === slice ? null : current));
        setHoveredSide(null);
      }
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [slice]);
  const hoveredSelection = slice?.choices.find((choice) => choice.label === hoveredSide)?.selection;
  const placed = useMemo(() => (selectionCurrent ? regions : []), [selectionCurrent, regions]);
  const canMove = useValue(
    "move chart selection",
    () => editor.isIn("select.idle") && !editor.getIsReadonly() && !editor.isShapeOrAncestorLocked(shape.id),
    [editor, shape.id]
  );
  const chartRotation = useValue(
    "chart drawing cursor angle",
    () => editor.getShapePageTransform(shape.id).rotation(),
    [editor, shape.id]
  );
  function updateDrawing(next: ChartSelection) {
    if (
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    editor.markHistoryStoppingPoint("edit chart drawing");
    setCount(null);
    setSelectionError(null);
    const updated = regions.map((r) => (r.drawingId === next.drawingId ? next : r));
    setChartArea(editor, shape.id, updated);
    setMeta({ nativeLassoError: null, nativeLassoDrawing: null });
    editor.markHistoryStoppingPoint("chart drawing edited");
  }
  const drag = useSelectionDrag(
    editor,
    canMove && !slice && !settingsOpen ? placed : [],
    geometry,
    currentPlot,
    shape.props.color,
    chartRotation,
    focusedId,
    setFocusedId,
    updateDrawing
  );
  const displayed = useMemo(() => {
    if (hoveredSelection) return [...placed, hoveredSelection];
    const draft = drag.draft;
    if (draft) return placed.map((r) => (r.drawingId === draft.drawingId ? draft : r));
    return placed;
  }, [placed, hoveredSelection, drag.draft]);
  const drawingAction = useValue(
    "adopt chart filter drawing",
    () => {
      const preview = selectionFilterPreview(editor).get();
      if (preview?.chartId !== shape.id || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shape.id))
        return null;
      return preview.drawingAction;
    },
    [editor, shape.id]
  );
  const focused =
    (canMove || capturing) && !slice && !settingsOpen ? displayed.find((r) => r.drawingId === focusedId) : undefined;
  const previewDrawing =
    drawingAction && !slice && !settingsOpen && !drag.draft
      ? placed.find((r) => r.drawingId === drawingAction.drawingId)
      : undefined;
  const canRename =
    canSelect &&
    !slice &&
    !settingsOpen &&
    (canMove || (capturing && !editor.getIsReadonly() && !editor.isShapeOrAncestorLocked(shape.id)));

  useEffect(() => {
    if (!focusedId) return;
    const dismiss = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-explain-chart]")?.getAttribute("data-explain-chart") === shape.id
      )
        return;
      if (
        target instanceof Element &&
        target.closest(".kavla-scatter")?.id === shape.id &&
        target.closest("[data-chart-drawing]")
      )
        return;
      setFocusedId(null);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [focusedId, shape.id]);

  function commitSelection(next: ChartSelection, drawings: ChartDrawing[], separateHistory: boolean) {
    if (
      !currentPlot ||
      !geometry ||
      !source ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      drawings.some((d) => editor.getShape(d.id) !== d || editor.isShapeOrAncestorLocked(d.id))
    )
      return;
    setCount(null);
    setSelectionError(null);
    setPendingSlice(null);
    setFocusedId(next.drawingId);
    setHoveredSide(null);
    const previous = readChartSelections(chartAreaValue(editor, shape), shape.id).filter(
      (r) => r.drawingId !== next.drawingId
    );
    const areas = [...previous, next].map((r) => areaOnPlot(r, shape, currentPlot, geometry, source));
    // Automatic lasso capture joins the drawing gesture. A later side choice or
    // adoption of an existing drawing has its own undo boundary.
    if (separateHistory || drawings.length > 1) editor.markHistoryStoppingPoint("attach chart outline");
    editor.run(() => {
      setChartArea(editor, shape.id, areas);
      setMeta({ nativeLassoError: null, nativeLassoDrawing: null });
      removeCapturedDrawings(editor, shape.id, drawings);
    });
    editor.markHistoryStoppingPoint("chart outline attached");
  }

  function markDrawingError(drawing: ChartDrawing, reason: string) {
    if (editor.getIsReadonly()) return;
    editor.updateShape({
      id: drawing.id,
      type: drawing.type,
      meta: { ...drawing.meta, nativeLassoError: reason, nativeOpenOutlineChart: null },
    });
    setMeta({ nativeLassoDrawing: drawing.id, nativeLassoError: null });
  }

  function getLassoTarget(drawing: ChartDrawing, mode: CaptureMode) {
    if (!canSelect || !geometry || !source || !currentPlot) return null;
    const transform = editor.getShapePageTransform(drawing);
    const pageToChart = editor.getShapePageTransform(shape.id).clone().invert();
    const plotPoints = (stroke: ChartDrawing) => {
      const strokeToPage = editor.getShapePageTransform(stroke);
      return drawingToPlotPoints(
        drawingVertices(editor, stroke),
        (p) => strokeToPage.applyToPoint(p),
        (p) => pageToChart.applyToPoint(p),
        { x: 4, y: 4 + headerHeight }
      );
    };
    const points = plotPoints(drawing);
    if (!points.length) return null;
    const polygon = points.map(geometry.toAnalytical);
    const start = points[0];
    // A tap can pick an outline while the pen is active. Longer strokes can start inside any outline.
    const first = polygon[0];
    if (
      drawing.type === "draw" &&
      mode === "gesture" &&
      first.x >= 0 &&
      first.x <= 1 &&
      first.y >= 0 &&
      first.y <= 1 &&
      points.every((p) => Math.hypot(p.x - start.x, p.y - start.y) * editor.getZoomLevel() < 3)
    ) {
      const hit = [...placed].reverse().find((r) => selectsPoint(first, r));
      if (hit) {
        return {
          entry: 0,
          attach: () => {
            editor.deleteShapes([drawing.id]);
            editor.setCurrentTool("select");
            setFocusedId(hit.drawingId);
          },
        };
      }
    }
    const solo =
      drawing.type === "geo"
        ? polygon
        : lassoLoop(points, drawing.type === "draw" && drawing.props.isClosed)?.map(geometry.toAnalytical);
    let loop = solo && hasSelectableArea(solo) && enclosesArea(solo) ? solo : null;
    let drawings = [drawing];
    if (drawing.type === "geo" && !loop) return null;
    if (drawing.type === "draw" && !loop && points.length >= 2) {
      const chartBounds = editor.getShapeMaskedPageBounds(shape);
      const others = editor.getCurrentPageShapes().filter((s): s is TLDrawShape => {
        if (
          !editor.isShapeOfType<TLDrawShape>(s, "draw") ||
          s.id === drawing.id ||
          !s.props.isComplete ||
          s.props.isClosed ||
          editor.isShapeOrAncestorLocked(s.id) ||
          editor.isShapeHidden(s) ||
          (mode === "existing" && restoredDrawing(editor, s))
        )
          return false;
        if (s.meta.nativeOpenOutlineChart === shape.id) return true;
        const bounds = editor.getShapeMaskedPageBounds(s);
        if (!bounds || !chartBounds?.collides(bounds)) return false;
        if (typeof s.meta.nativeOpenOutlineChart === "string") {
          const owner = editor.getShape(s.meta.nativeOpenOutlineChart as TLShapeId);
          if (owner && editor.getShapeMaskedPageBounds(owner)?.collides(bounds)) return false;
        }
        return true;
      });
      const joined = joinLassoStrokes(
        { drawing, points },
        others.map((d) => ({ drawing: d, points: plotPoints(d) }))
      );
      if (joined) {
        const joinedLoop = joined.polygon.map(geometry.toAnalytical);
        if (firstPlotEntry(joinedLoop, true) !== null) {
          loop = joinedLoop;
          drawings = joined.drawings;
        }
      }
    }
    // A loose tail alone must not give its chart ownership of a loop drawn on another chart.
    if (mode === "existing" && (loop ? !enclosesArea(loop, true) : !editor.getSelectedShapeIds().includes(drawing.id)))
      return null;
    if (!loop && points.every((p) => Math.hypot(p.x - start.x, p.y - start.y) * editor.getZoomLevel() < 3)) return null;
    const loopEntry = loop ? firstPlotEntry(loop, true) : null;
    const entry = loop && loopEntry === null ? null : (firstPlotEntry(polygon, false) ?? loopEntry);
    const legacy = regions.find((r) => r.drawingId === drawing.id && !r.outline && matchesPlot(r));
    if (entry === null) return null;

    const attach = () => {
      try {
        if (
          editor.getIsReadonly() ||
          editor.isShapeOrAncestorLocked(shape.id) ||
          editor.isShapeOrAncestorLocked(drawing.id)
        )
          throw new Error("Unlock the chart and drawing before attaching an outline.");
        if (drawing.type === "draw" && !drawing.props.isComplete)
          throw new Error("Finish the drawing before selecting.");
        const outline = {
          color: getDefaultColorTheme({ isDarkMode: false })[drawing.props.color].solid,
          width: (STROKE_SIZES[drawing.props.size] + (drawing.type === "draw" ? 1 : 0)) * drawing.props.scale,
          opacity: drawing.opacity,
          dash: drawing.props.dash,
        };
        const makeSelection = (region: Point[], holes?: Point[][]): ChartSelection => {
          return legacy
            ? { ...legacy, outline }
            : {
                ...selectionRegion(currentPlot, geometry, validatePolygon(region), shape.props.color, false, holes),
                semantics: "observations",
                policy: "live",
                sourceId: source.id,
                sourceRevision: source.revision,
                sourceSQL: source.sql,
                chartId: shape.id,
                drawingId: drawing.id,
                outline,
              };
        };
        if (drawing.type !== "geo" && !loop && !legacy) {
          const stroke = limitLassoVertices(polygon, 508);
          const sides = chartSlice(stroke, geometry.plot.width, geometry.plot.height);
          const band = strokeBandRegion(createStrokeBand(points, geometry.toAnalytical));
          const choices: PendingSlice["choices"] = [
            {
              label: "Along stroke",
              selection: { ...makeSelection(band.polygon, band.holes), strokeBand: band.strokeBand },
            },
            ...(sides ?? []).map(({ label, polygon }) => ({ label, selection: makeSelection(polygon) })),
          ];
          if (!sides && polygon.some(({ x, y }) => x <= 0 || x >= 1 || y <= 0 || y >= 1)) {
            const outline = limitLassoVertices(polygon);
            if (hasSelectableArea(outline)) choices.push({ label: "Close outline", selection: makeSelection(outline) });
          }
          if (
            drawing.type === "draw" &&
            (drawing.meta.nativeLassoError || drawing.meta.nativeOpenOutlineChart !== shape.id)
          ) {
            editor.updateShape({
              id: drawing.id,
              type: drawing.type,
              meta: { ...drawing.meta, nativeLassoError: null, nativeOpenOutlineChart: shape.id },
            });
          }
          setSelectionError(null);
          setHoveredSide(null);
          setPendingSlice({
            drawing: editor.getShape<ChartDrawing>(drawing.id)!,
            requestKey,
            choices,
            width: shape.props.w,
            height: shape.props.h,
            drawingTransform: transform.toCssString(),
            chartTransform: editor.getShapePageTransform(shape.id).toCssString(),
          });
        } else {
          commitSelection(makeSelection(loop ?? polygon), drawings, mode === "existing");
        }
      } catch (error) {
        if (mode === "gesture") markDrawingError(drawing, message(error));
        else setSelectionError(message(error));
      }
    };
    return { entry, attach };
  }

  const targetDrawing = useEffectEvent(getLassoTarget);
  const readyForDrawings = Boolean(visible && canSelect && geometry);
  useEffect(() => {
    if (readyForDrawings) return registerChartLasso(editor, shape.id, (drawing, mode) => targetDrawing(drawing, mode));
  }, [editor, shape.id, readyForDrawings, width, height]);

  useEffect(() => {
    setCount(null);
    if (!selectionCurrent || !selectionInputSQL || !visible) return;
    const controller = new AbortController();
    let current = true;
    // Authoritative counts are always live and never use the result cache.
    const request = coordinator.query(`SELECT count(*) AS count FROM (${selectionSQL(selectionInputSQL, regions)})`, {
      cache: false,
      priority: Priority.High,
      signal: controller.signal,
    });
    void request.then(
      (table) => {
        if (current) {
          setCount(Number(table.toArray()[0].count));
          setSelectionError(null);
        }
      },
      (error) => {
        if (current) setSelectionError(message(error));
      }
    );
    return () => {
      current = false;
      controller.abort();
      coordinator.cancel([request]);
    };
  }, [coordinator, regions, selectionInputSQL, selectionCurrent, visible]);

  const branchController = useRef<AbortController | null>(null);
  useEffect(() => () => branchController.current?.abort(), []);
  function createDrawingQuery(relation: ChartRowsRelation, focus = true) {
    const table = /^[a-z_][a-z0-9_]*$/i.test(relation.name) ? relation.name : identifier(relation.name);
    const text = `SELECT\n  *\nFROM\n  ${table}`;
    const id = createLinkedQuery(
      editor,
      shape.id,
      { name: getUniqueName(editor, `${toValidSqlName(relation.name)}_query`), text },
      { focus, meta: { selectedAreaChartId: shape.id, chartRows: relation } }
    );
    return { id, text };
  }

  async function openGroupedRows() {
    if (groupedId && editor.getShape(groupedId)) {
      editor.select(groupedId);
      editor.zoomToSelection({ animation: { duration: 250 } });
      return;
    }
    if (!source || !selectionCurrent) return;
    try {
      const { id, text } = createDrawingQuery(chartRows.clustered);
      const controller = new AbortController();
      branchController.current = controller;
      const result = await executeSQLShape(editor, data, id, text, controller.signal, { createMissingKnobs: false });
      if (!result.success) throw new Error(result.error ?? "The grouped query failed.");
    } catch (error) {
      setSelectionError(message(error));
    }
  }

  const sourceError = sourceInfo.error || (source && error instanceof ChartSourceError ? error.message : null);
  const canQuerySelection = selectionCurrent && !drag.draft;
  const queryHint = canQuerySelection
    ? "Create a query from selected rows"
    : drag.draft
      ? "Finish adjusting the selection to query it"
      : "Draw a selection on the chart to query its rows";
  const queryOptions: ActionButtonOption[] = [];
  if (canQuerySelection && source) {
    queryOptions.push({
      key: "all",
      label: "All selected rows",
      onSelect: () => createDrawingQuery(regions.length === 1 ? chartRows.selected : chartRows.allSelected),
    });
    if (regions.length > 1) {
      regions.forEach((region, index) => {
        if (region.groupName) return;
        queryOptions.push({
          key: `area:${region.drawingId}`,
          label: `Area ${index + 1}`,
          onSelect: () => createDrawingQuery(chartRows.areas[index]),
        });
      });
      if (chartRows.clusters.size) {
        queryOptions.push({
          key: "grouped",
          label: "All rows (with cluster column)",
          onSelect: () => void openGroupedRows(),
        });
        for (const [cluster, relation] of chartRows.clusters) {
          queryOptions.push({
            key: `cluster:${cluster}`,
            label: cluster,
            onSelect: () => createDrawingQuery(relation),
          });
        }
      }
    }
  }
  const previewKey = hoveredQuery && queryOptions.some((option) => option.key === hoveredQuery) ? hoveredQuery : null;
  const highlightRegions = previewKey ? regions : displayed;
  const highlights = useMemo(
    () => currentPlot && chartHighlights(currentPlot, highlightRegions, previewKey),
    [currentPlot, highlightRegions, previewKey]
  );
  const errorText = sourceError || (source && error?.message);
  let plotMessage: string | null = null;
  if (source && error && !sourceError) plotMessage = error.message;
  else if (currentPlot?.total === 0) plotMessage = "No rows returned.";
  else if (currentPlot && !currentPlot.valid) plotMessage = "No rows can be plotted with these axes and scales.";
  else if (source && hasAxes && !currentPlot) plotMessage = "Plotting…";
  const chartNotice = selectionError || saved.error || columnStatsError || (currentPlot?.valid ? errorText : null);
  const autoRenderer = useMemo(() => {
    let shapes = 0;
    for (const mark of currentPlot?.marks ?? []) {
      shapes += mark.groups?.length ?? 1;
      if (shapes >= 1000) return "canvas";
    }
    return "svg";
  }, [currentPlot]);
  const renderer =
    shape.meta.nativeRenderer === "svg" ? "svg" : shape.meta.nativeRenderer === "canvas" ? "canvas" : autoRenderer;
  const maximum = useMemo(
    () => currentPlot?.marks.reduce((max, mark) => Math.max(max, mark.count), 1) ?? 1,
    [currentPlot]
  );
  const legendColor = densityScale(maximum);
  const legendGradient = `linear-gradient(to right, ${[0, 0.25, 0.5, 0.75, 1]
    .map((t) =>
      shape.props.color
        ? `rgba(0,0,0,${densityOpacity(Math.pow(maximum, t), maximum)})`
        : legendColor(Math.pow(maximum, t))
    )
    .join(", ")})`;
  const numericColumns =
    source?.schema.filter((column) => isNumericColumn(column.type) || column.name === shape.props.y) ?? [];
  const excluded = currentPlot?.excluded ?? 0;
  let rowTooltip = currentPlot && `${currentPlot.total.toLocaleString()} rows`;
  if (currentPlot && excluded > 0) {
    const percent = (excluded / currentPlot.total).toLocaleString(undefined, {
      style: "percent",
      maximumFractionDigits: 1,
    });
    rowTooltip += `, ${excluded.toLocaleString()} missing due to NULL or invalid coordinates (${percent})`;
  }
  const download = async (format: "svg" | "png") => {
    if (!currentPlot) return;
    setExporting(true);
    try {
      await exportNativeChart(currentPlot, width, height, displayed, source?.name ?? "chart", format);
    } catch (error) {
      setSelectionError(message(error));
    } finally {
      setExporting(false);
    }
  };
  const updateProps = (props: Partial<ChartShape["props"]>) =>
    editor.updateShape<ChartShape>({ id: shape.id, type: "chart-shape", props });
  const groupDrawing = canSelect ? focused : undefined;
  const editingLabelId = groupDrawing?.drawingId;
  useEffect(() => {
    if (labelEditor && labelEditor.drawingId !== editingLabelId) setLabelEditor(null);
  }, [labelEditor, editingLabelId]);
  const selectedDrawingId = focused?.drawingId;
  useLayoutEffect(() => {
    if (!selectedDrawingId) return;
    const chart = document.getElementById(shape.id);
    if (!chart) return;
    const selector = `[data-chart-drawing="${CSS.escape(selectedDrawingId)}"]`;
    const active = document.activeElement;
    if (active && chart.contains(active) && active.closest(selector)) return;
    chart.querySelector<SVGPathElement>(`path${selector}`)?.focus({ preventScroll: true });
  }, [shape.id, selectedDrawingId]);
  function nameDrawing(value: string) {
    if (
      !groupDrawing ||
      !source ||
      !selectionCurrent ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    const groupName = value.trim() || undefined;
    if (groupName === groupDrawing.groupName) return;
    editor.markHistoryStoppingPoint("name chart group");
    editor.run(() => {
      if (groupName && !groupedId) createDrawingQuery(chartRows.clustered, false);
      // Updating the page schedules the linked query and its dependents, including on undo.
      setChartArea(
        editor,
        shape.id,
        regions.map((region) => (region.drawingId === groupDrawing.drawingId ? { ...region, groupName } : region))
      );
    });
    editor.markHistoryStoppingPoint("chart group named");
  }

  function invertDrawing() {
    if (
      !focused ||
      !currentPlot ||
      !geometry ||
      !source ||
      !canSelect ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    const inverted = areaOnPlot({ ...focused, inverted: !focused.inverted }, shape, currentPlot, geometry, source);
    editor.markHistoryStoppingPoint("invert chart drawing");
    setChartArea(
      editor,
      shape.id,
      regions.map((r) => (r.drawingId === focused.drawingId ? inverted : r))
    );
    setCount(null);
    setSelectionError(null);
    editor.markHistoryStoppingPoint("chart drawing inverted");
  }

  function deleteDrawing(id: string | null) {
    if (
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    editor.markHistoryStoppingPoint("delete chart drawing");
    setChartArea(editor, shape.id, id === null ? [] : regions.filter((r) => r.drawingId !== id));
    setCount(null);
    setFocusedId(null);
    setSelectionError(null);
    setMeta({ nativeLassoError: null, nativeLassoDrawing: null });
    editor.markHistoryStoppingPoint("chart drawing deleted");
  }
  // Anchor the choices to the same band that becomes the selected drawing on commit.
  const toolbarDrawing = previewDrawing ?? focused ?? slice?.choices[0].selection;
  const bounds = toolbarDrawing && selectionBounds(toolbarDrawing.polygon);
  let drawingActionsPosition;
  if (bounds && geometry) {
    const corner = geometry.fromAnalytical({ x: bounds.right, y: bounds.top });
    const left = geometry.fromAnalytical({ x: bounds.left, y: bounds.top }).x;
    drawingActionsPosition = {
      x: corner.x + 44 <= width ? corner.x + 12 : Math.max(2, left - 40),
      y: Math.max(
        14,
        Math.min(
          corner.y,
          height -
            (groupDrawing && kind === "scatter" ? 114 : slice || groupDrawing ? 80 : 48) -
            (previewDrawing && focused ? 31 : 0)
        )
      ),
    };
  }
  const axes = geometry && currentPlot && (
    <ScatterAxes
      geometry={geometry}
      width={width}
      height={height}
      xLabel={currentPlot.x.field + (xLog ? " · log" : "")}
      yLabel={chartYLabel(currentPlot) + (yLog ? " · log" : "")}
      selections={displayed}
      previewId={hoveredSelection?.drawingId}
      previewOutlines={highlights?.outlines}
      focusedId={focused?.drawingId}
      zoom={zoomLevel}
      xKind={currentPlot.xKind}
      categories={currentPlot.categories}
      handlersFor={canMove && !slice && !settingsOpen ? drag.handlersFor : undefined}
      onRename={
        canRename
          ? (drawingId, name) => {
              setFocusedId(drawingId);
              setLabelEditor({ drawingId, initialValue: name });
            }
          : undefined
      }
    />
  );
  const slicePrompt = slice && drawingActionsPosition && (
    <div
      ref={sliceMenu}
      className="kavla-chart__drawing-actions kavla-chart__slice-choice"
      data-label-side={drawingActionsPosition.x > (width - 28) / 2 ? "left" : "right"}
      style={{ left: drawingActionsPosition.x, top: drawingActionsPosition.y }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      role="group"
      aria-label="Choose what the stroke selects"
      onKeyDown={(event) => {
        if (event.key === "Escape") dismissSlice();
        event.stopPropagation();
      }}
    >
      {slice.choices.map(({ label, selection: side }) => {
        const Icon = sideIcons[label];
        return (
          <button
            key={label}
            type="button"
            className="kavla-scatter__button"
            title={label}
            aria-label={label}
            onPointerEnter={() => setHoveredSide(label)}
            onPointerLeave={() => setHoveredSide(null)}
            onFocus={() => setHoveredSide(label)}
            onBlur={() => setHoveredSide(null)}
            onClick={() => commitSelection(side, [slice.drawing], true)}
          >
            <Icon size={14} aria-hidden />
            <span className="kavla-control-label">{label}</span>
          </button>
        );
      })}
    </div>
  );
  return (
    <HTMLContainer
      id={shape.id}
      className="kavla-scatter"
      tabIndex={-1}
      onKeyDownCapture={(event) => {
        if (event.key !== "Delete" && event.key !== "Backspace") return;
        const target = event.target;
        if (event.repeat && target === event.currentTarget) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          !selectedDrawingId ||
          !(target instanceof Element) ||
          target.closest("[data-chart-drawing]")?.getAttribute("data-chart-drawing") !== selectedDrawingId ||
          target.closest("input, textarea, select, [contenteditable]")
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus({ preventScroll: true });
        deleteDrawing(selectedDrawingId);
      }}
      style={{
        width: shape.props.w,
        height: shape.props.h,
        border: "4px solid black",
        borderRadius: 12,
        background: "white",
        boxSizing: "border-box",
        pointerEvents: "all",
      }}
    >
      <div className="kavla-scatter__header" style={{ height: headerHeight }}>
        <strong className="kavla-scatter__title" title={shape.props.name}>
          {shape.props.name}
        </strong>
        {currentPlot?.lineBacktracks && canEditSource && (
          <button
            type="button"
            className="kavla-scatter__button kavla-chart__order-source"
            title={`This line doubles back. Order ${source?.name} by ${currentPlot.x.field} and rerun it.`}
            disabled={busy}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={() => void orderSourceByX()}
          >
            <span>Order by {currentPlot.x.field}</span>
          </button>
        )}
        {chartNotice && (
          <span role="status" aria-label={chartNotice} title={chartNotice}>
            <CircleAlert size={16} />
          </span>
        )}
      </div>
      <div className="kavla-chart__body" style={{ height: height + controlsHeight }}>
        <div className="kavla-chart__content" style={{ width }}>
          <div ref={plotElement} style={{ position: "relative", width, height, overflow: "hidden" }} aria-busy={busy}>
            {geometry && currentPlot && currentPlot.valid > 0 && (
              <>
                {kind === "scatter" ? (
                  <ScatterMarks
                    marks={currentPlot.marks}
                    geometry={geometry}
                    plan={currentPlot.plan}
                    highlighted={highlights?.marks ?? null}
                    previewing={previewKey !== null}
                    width={width}
                    height={height}
                    renderer={renderer}
                    pixelRatio={pixelRatio}
                    colorBy={Boolean(shape.props.color)}
                  />
                ) : (
                  <SeriesMarks
                    data={currentPlot}
                    highlighted={highlights?.marks ?? null}
                    previewing={previewKey !== null}
                    geometry={geometry}
                    width={width}
                    height={height}
                    renderer={renderer}
                    pixelRatio={pixelRatio}
                  />
                )}
                {!settingsOpen && !slice ? (
                  <ScatterTooltip
                    editor={editor}
                    shapeId={shape.id}
                    marks={currentPlot.marks}
                    geometry={geometry}
                    plan={currentPlot.plan}
                    width={width}
                    height={height}
                    avoid={focused?.inverted ? { left: 0, right: 1, bottom: 0, top: 1 } : bounds}
                    plotOffset={{ x: 4, y: 4 + headerHeight }}
                    xLabel={currentPlot.x.field}
                    yLabel={chartYLabel(currentPlot)}
                    data={currentPlot}
                  >
                    {axes}
                  </ScatterTooltip>
                ) : (
                  axes
                )}
                {kind === "scatter" && selectionCurrent && (
                  <SelectionFilterPreview editor={editor} chartId={shape.id} geometry={geometry} />
                )}
              </>
            )}
            {(previewDrawing || focused) && toolbarDrawing && drawingActionsPosition && (
              <div
                role="group"
                aria-label="Drawing actions"
                className="kavla-chart__drawing-actions"
                style={{ left: drawingActionsPosition.x, top: drawingActionsPosition.y, opacity: previewKey ? 0.2 : 1 }}
                data-chart-drawing={toolbarDrawing.drawingId}
                onDoubleClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === "Escape") setFocusedId(null);
                }}
              >
                {focused === toolbarDrawing && (
                  <>
                    <button
                      type="button"
                      className="kavla-scatter__button kavla-scatter__button--icon"
                      aria-label="Delete selected drawing"
                      title="Delete selected drawing"
                      onClick={() => deleteDrawing(focused.drawingId)}
                    >
                      <X size={14} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="kavla-scatter__button kavla-scatter__button--icon"
                      aria-label="Invert selection"
                      aria-pressed={Boolean(focused.inverted)}
                      title="Invert selection"
                      onClick={invertDrawing}
                    >
                      <Contrast size={14} aria-hidden />
                    </button>
                    {visible &&
                      kind === "scatter" &&
                      canQuerySelection &&
                      geometry &&
                      source &&
                      currentPlot &&
                      selectionInputSQL && (
                        <ExplainSelection
                          key={JSON.stringify(focused)}
                          editor={editor}
                          chartId={shape.id}
                          relation={{ name: chartRows.selected.name, kind: "selection", drawingId: focused.drawingId }}
                          plot={plotElement}
                          onApply={(sourceId, text) => {
                            createLinkedQuery(editor, sourceId, {
                              name: getUniqueName(editor, `${toValidSqlName(shape.props.name)}_filter`),
                              text,
                            });
                          }}
                        />
                      )}
                    {groupDrawing && (
                      <DrawingLabel
                        key={groupDrawing.drawingId}
                        drawing={groupDrawing}
                        regions={regions}
                        toolbarX={drawingActionsPosition.x}
                        plotWidth={width}
                        initialValue={
                          labelEditor?.drawingId === groupDrawing.drawingId ? labelEditor.initialValue : null
                        }
                        setEditing={(open) =>
                          setLabelEditor(open ? { drawingId: groupDrawing.drawingId, initialValue: "" } : null)
                        }
                        save={nameDrawing}
                      />
                    )}
                  </>
                )}
                {previewDrawing && drawingAction && (
                  <div className="kavla-chart__adopt-drawing">
                    <button
                      type="button"
                      className="kavla-scatter__button"
                      style={drawingActionsPosition.x > (width - 28) / 2 ? { right: 0 } : { left: 0 }}
                      title="Use as drawing"
                      aria-label="Use as drawing"
                      data-adopt-filter={drawingAction.dialogId}
                      onClick={() => {
                        const next = drawingAction.takeDrawing();
                        if (!next) return;
                        updateDrawing(next);
                        setFocusedId(next.drawingId);
                        plotElement.current
                          ?.querySelector<SVGPathElement>(`path[data-chart-drawing="${CSS.escape(next.drawingId)}"]`)
                          ?.focus({ preventScroll: true });
                      }}
                    >
                      <SquareDashed size={14} aria-hidden />
                      <span className="kavla-control-label">Use as drawing</span>
                    </button>
                  </div>
                )}
              </div>
            )}
            {slicePrompt}
            {sourceError && !currentPlot?.valid ? (
              <BrokenChart editor={editor} sourceId={shape.props.sourceShapeId} reason={sourceError} />
            ) : source && kind === "bar" && error instanceof TooManyBarsError ? (
              <div className="kavla-scatter__message kavla-chart__group-bars" onPointerDown={stopControlPointerDown}>
                <strong>{error.message}</strong>
                {error.canClearColor ? (
                  <>
                    <span>
                      {barAggregation === "none"
                        ? "Clear Color, then group repeated X values in SQL."
                        : "Clear Color to show fewer bars."}
                    </span>
                    <div>
                      <button
                        type="button"
                        className="kavla-scatter__button"
                        disabled={editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shape.id)}
                        onKeyDown={(event) => event.stopPropagation()}
                        onClick={() => updateProps({ color: null })}
                      >
                        Clear color
                      </button>
                    </div>
                  </>
                ) : (
                  <span>Choose another X column or group the data in SQL.</span>
                )}
              </div>
            ) : source &&
              barAggregation === "none" &&
              (error instanceof RepeatedBarKeysError || (shape.props.x && !shape.props.y)) ? (
              <div className="kavla-scatter__message kavla-chart__group-bars" onPointerDown={stopControlPointerDown}>
                <strong>{shape.props.y ? "Multiple rows per bar" : "Choose Y or count rows"}</strong>
                <span>
                  Group by {shape.props.x}
                  {shape.props.color && shape.props.color !== shape.props.x && ` and ${shape.props.color}`} in a new SQL
                  query.
                </span>
                <div>
                  {(["sum", "average", "count"] as const)
                    .filter((mode) => mode === "count" || shape.props.y)
                    .map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className="kavla-scatter__button"
                        disabled={!canGroupBars}
                        onKeyDown={(event) => event.stopPropagation()}
                        onClick={() => void groupBars(mode)}
                      >
                        {barAggregationLabels[mode]}
                      </button>
                    ))}
                </div>
              </div>
            ) : visible && source && !shape.props.x && !shape.props.y ? (
              <AutoChartSuggestion
                key={JSON.stringify([source.id, source.revision])}
                editor={editor}
                source={source}
                limit={shape.props.limit}
                onApply={updateProps}
              />
            ) : (
              plotMessage && (
                <div role="status" className="kavla-scatter__message">
                  {error instanceof ChartConfigurationError && <strong>Check chart settings</strong>}
                  {plotMessage}
                </div>
              )
            )}
          </div>
          {(!compact || ((firstRegion || exploredId) && canSelect)) && (
            <div
              className={`kavla-scatter__footer${compact ? " kavla-chart__compact-footer" : ""}`}
              style={{ height: compact ? undefined : controlsHeight }}
              onPointerDown={stopControlPointerDown}
            >
              <div className="kavla-scatter__status">
                <span className="kavla-scatter__rows" title={rowTooltip ?? undefined}>
                  {currentPlot && (
                    <>
                      <b>{currentPlot.total.toLocaleString()}</b> rows
                      {(firstRegion || exploredId) && canSelect && (
                        <span
                          className="kavla-scatter__selection"
                          role="status"
                          title="Source rows represented by the selection."
                        >
                          {" ("}
                          {drag.draft
                            ? `${drag.action} selection…`
                            : !firstRegion
                              ? "0 selected"
                              : !selectionCurrent
                                ? "Selection out of date"
                                : count === null
                                  ? "Counting…"
                                  : `${count.toLocaleString()} selected`}
                          {")"}
                        </span>
                      )}
                    </>
                  )}
                  {currentPlot && busy && " · Updating…"}
                </span>
                {!compact && currentPlot?.plan.mode === "density" && (
                  <span
                    className="kavla-scatter__legend"
                    title={`Rows per bin, logarithmic ${shape.props.color ? "opacity" : "color"} scale from 1 to ${maximum.toLocaleString()}. ${shape.props.color ? "Colored strips show each group's share of the bin. " : ""}Yellow bins preview the selection; the selected row count is exact.`}
                  >
                    <span className="kavla-scatter__optional">Rows / bin</span>
                    <span>1</span>
                    <span className="kavla-scatter__ramp" style={{ background: legendGradient }} />
                    {maximum > 1 && (
                      <span>
                        {new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(
                          maximum
                        )}
                      </span>
                    )}
                  </span>
                )}
              </div>
              {!compact && shape.props.color && (
                <ChartColorLegend column={shape.props.color} groups={currentPlot?.groups ?? []} />
              )}
            </div>
          )}
        </div>
        <div
          className="kavla-chart__action-bar kavla-shape-actions"
          style={{ width: actionBarWidth }}
          role="group"
          aria-label="Chart actions"
          onPointerDown={stopControlPointerDown}
          onKeyDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
        >
          <div className="kavla-chart__action-types" role="group" aria-label="Chart type">
            {(
              [
                ["scatter", ScatterChart],
                ["line", LineChart],
                ["bar", BarChart3],
              ] as const
            ).map(([type, Icon]) => (
              <button
                key={type}
                type="button"
                className={`${SQL_RESULT_BUTTON_CLASS} bg-white`}
                title={`${type[0].toUpperCase() + type.slice(1)} chart`}
                aria-label={`${type[0].toUpperCase() + type.slice(1)} chart`}
                aria-pressed={kind === type}
                onClick={() =>
                  updateProps({
                    chartType: type,
                    ...(type === "bar" && kind !== "bar" ? { barAggregation: "none" } : {}),
                  })
                }
              >
                <Icon size={16} aria-hidden="true" />
                <span className="kavla-control-label capitalize">{type}</span>
              </button>
            ))}
          </div>
          <div className="kavla-chart__action-tools">
            <button
              ref={settingsButton}
              type="button"
              className={`${SQL_RESULT_BUTTON_CLASS} bg-white`}
              title="Options"
              aria-label="Chart options"
              aria-expanded={settingsOpen}
              aria-controls={settingsId}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <Settings2 size={16} aria-hidden="true" />
              <span className="kavla-control-label">Options</span>
            </button>
            <ActionButtonMenu
              options={queryOptions}
              onPreview={setHoveredQuery}
              className={`${queryActionButtonClass} disabled:pointer-events-none`}
              aria-label="Query"
              title={queryOptions.length > 1 ? "Choose rows to query" : queryHint}
              disabled={!canQuerySelection || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shape.id)}
            >
              <Search size={16} aria-hidden="true" />
              <span className="kavla-control-label">Query</span>
            </ActionButtonMenu>
          </div>
        </div>
      </div>
      <div
        className="kavla-chart__axis-bar"
        style={{ height: axisBarHeight }}
        onPointerDown={stopControlPointerDown}
        onKeyDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {(["x", "y", "color"] as const).map((field) => {
          if (field === "y" && barAggregation === "count") return null;
          const columns = field === "y" ? numericColumns : (source?.schema ?? []);
          const options = columns.map(({ name, type }) => ({
            value: name,
            label: name,
            type,
            menuLabel: columnLabels?.get(name),
          }));
          return (
            <ChartSelect
              key={field}
              title={field === "color" ? "Color" : `${field.toUpperCase()}-Axis`}
              value={shape.props[field]}
              options={field === "color" ? [{ value: null, label: "None" }, ...options] : options}
              onActivate={() => setPickerActivated(true)}
              onSelect={(value) => updateProps({ [field]: value })}
              placeholder={
                source === undefined ? "No source" : field === "color" ? "None" : `Choose ${field.toUpperCase()} column`
              }
              disabled={!source?.schema.length}
            />
          );
        })}
        {barAggregation && barAggregation !== "none" && (
          <button
            type="button"
            className="kavla-scatter__button"
            title={`Create a linked SQL query using ${barAggregationLabels[barAggregation]} and plot its result.`}
            disabled={!canGroupBars || !hasAxes}
            onClick={() => void groupBars(barAggregation)}
          >
            Move {barAggregationLabels[barAggregation].toLowerCase()} to SQL
          </button>
        )}
      </div>
      {settingsOpen &&
        createPortal(
          <div
            ref={settingsRef}
            id={settingsId}
            role="dialog"
            aria-label="Chart options"
            className="kavla-scatter__settings"
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
          >
            <div className="kavla-scatter__settings-heading">
              Options
              <button
                type="button"
                className="kavla-scatter__button kavla-scatter__button--icon"
                aria-label="Close options"
                onClick={() => {
                  setSettingsOpen(false);
                  settingsButton.current?.focus();
                }}
              >
                <X size={14} />
              </button>
            </div>
            {!yLog && (
              <div role="group" aria-label="Y-axis baseline">
                <span className="kavla-control-label">Y-axis baseline</span>
                <div className="kavla-scatter__scales">
                  {(["auto", "zero"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      className="kavla-scatter__button"
                      aria-pressed={baseline === value}
                      disabled={value === "zero" && (!currentPlot || autoIncludesZero)}
                      title={value === "zero" && autoIncludesZero ? "The Y-axis already includes zero!" : undefined}
                      onClick={() => {
                        if (baseline !== value) updateProps({ yAxisScale: value });
                      }}
                    >
                      {value === "auto" ? "Auto" : "Include zero"}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {kind === "bar" && shape.props.color && (
              <div className="kavla-scatter__scales" role="group" aria-label="Series layout">
                {[false, true].map((value) => (
                  <button
                    key={String(value)}
                    className="kavla-scatter__button"
                    aria-pressed={Boolean(shape.props.isStacked) === value}
                    onClick={() => updateProps({ isStacked: value })}
                  >
                    {value ? "Stacked" : "Grouped"}
                  </button>
                ))}
              </div>
            )}
            {!shape.props.x && !shape.props.y && numericColumns.length > 0 && (
              <button
                className="kavla-scatter__button"
                onClick={() => {
                  const x =
                    source?.schema.find((column) => /^(DATE|TIMESTAMP)/i.test(column.type)) ??
                    numericColumns[1] ??
                    source?.schema.find((column) => column.name !== numericColumns[0].name) ??
                    numericColumns[0];
                  updateProps({
                    x: x.name,
                    y: numericColumns[0].name,
                    chartType: "scatter",
                  });
                }}
              >
                Suggest axes
              </button>
            )}
            <div className="kavla-scatter__scales">
              <button
                className="kavla-scatter__button"
                disabled={!currentPlot || exporting}
                onClick={() => void download("png")}
              >
                Export PNG
              </button>
              <button
                className="kavla-scatter__button"
                disabled={!currentPlot || exporting}
                onClick={() => void download("svg")}
              >
                Export SVG
              </button>
            </div>
            {(saved.error || firstRegion) && (
              <button className="kavla-scatter__button" onClick={() => deleteDrawing(null)}>
                {saved.error ? "Clear unsupported selection" : "Clear all drawings"}
              </button>
            )}
          </div>,
          document.body
        )}
    </HTMLContainer>
  );
}

function ChartColorLegend({ column, groups }: { column: string; groups: ChartData["groups"] }) {
  const scrollArea = useTldrawScrollArea({ horizontalWheel: true });
  const scrollbarPointer = useRef<number | null>(null);
  return (
    <div
      className="kavla-chart__legend"
      aria-label={`Color: ${column}`}
      ref={scrollArea.ref}
      onPointerDown={(event) => {
        const element = event.currentTarget;
        if (event.target !== element || element.scrollWidth <= element.clientWidth) return;
        scrollbarPointer.current = event.pointerId;
        scrollArea.onPointerDown(event);
      }}
      onPointerMove={scrollArea.onPointerMove}
      onPointerUp={(event) => {
        if (scrollbarPointer.current !== event.pointerId) return;
        scrollbarPointer.current = null;
        scrollArea.onPointerUp(event);
      }}
      onPointerCancel={(event) => {
        if (scrollbarPointer.current !== event.pointerId) return;
        scrollbarPointer.current = null;
        scrollArea.onPointerCancel(event);
      }}
    >
      <TldrawScrollAreaIndicator indicator={scrollArea.indicator} />
      <div className="kavla-chart__legend-values">
        {groups.map((group) => (
          <span key={JSON.stringify(group) ?? "other"} title={groupLabel(group)}>
            <i style={{ background: groupColor(group) }} />
            {groupLabel(group)}
          </span>
        ))}
      </div>
    </div>
  );
}

function nextDrawingLabel(regions: ChartSelection[]) {
  const taken = new Set(regions.map((region) => region.groupName));
  for (let index = 1; ; index++) {
    let label = "";
    for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) {
      label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
    }
    if (!taken.has(label)) return label;
  }
}

function DrawingLabel({
  drawing,
  regions,
  toolbarX,
  plotWidth,
  initialValue,
  setEditing,
  save,
}: {
  drawing: ChartSelection;
  regions: ChartSelection[];
  toolbarX: number;
  plotWidth: number;
  initialValue: string | null;
  setEditing: (open: boolean) => void;
  save: (name: string) => void;
}) {
  const editing = initialValue !== null;
  const button = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const savedInput = useRef(initialValue);
  useLayoutEffect(() => {
    const field = input.current;
    if (initialValue === null || !field) return;
    finished.current = false;
    savedInput.current = initialValue;
    field.focus({ preventScroll: true });
    field.select();

    // The canvas can deselect the drawing on pointerdown, before the browser blurs the field.
    const blurOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || field.form?.contains(target) || button.current?.contains(target)) return;
      const active = field.ownerDocument.activeElement;
      if (active instanceof HTMLElement && field.form?.contains(active)) active.blur();
    };
    window.addEventListener("pointerdown", blurOutside, true);
    return () => window.removeEventListener("pointerdown", blurOutside, true);
  }, [initialValue]);

  function saveInput(submit: boolean) {
    const value = input.current?.value;
    if (value !== undefined && (submit || value !== savedInput.current)) {
      save(value.trim() || nextDrawingLabel(regions));
      savedInput.current = value;
    }
  }

  function finish(action: "submit" | "blur" | "cancel" | "remove") {
    if (finished.current) return;
    finished.current = true;
    if (action === "remove") save("");
    else if (action !== "cancel") saveInput(action === "submit");
    setEditing(false);
    if (action !== "blur") button.current?.focus({ preventScroll: true });
  }

  const openLeft = toolbarX > (plotWidth - 28) / 2;
  const room = openLeft ? toolbarX : plotWidth - toolbarX - 28;
  return (
    <>
      <button
        ref={button}
        type="button"
        className="kavla-scatter__button kavla-scatter__button--icon"
        title="Label selected area"
        aria-label="Label selected area"
        aria-expanded={editing}
        onPointerDown={(event) => {
          if (editing) event.preventDefault();
        }}
        onClick={() => (editing ? finish("blur") : setEditing(true))}
      >
        <Tag size={14} aria-hidden />
      </button>
      {editing && (
        <form
          className="kavla-chart__label-editor"
          style={{ [openLeft ? "right" : "left"]: "calc(100% + 4px)", width: Math.min(160, room - 8) }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) finish("blur");
            else if (!finished.current) saveInput(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              finish("cancel");
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            finish("submit");
          }}
        >
          <input ref={input} defaultValue={initialValue ?? ""} aria-label="Area label" placeholder="Type a label" />
          {drawing.groupName && (
            <button
              type="button"
              className="kavla-scatter__button kavla-scatter__button--icon"
              title="Remove label"
              aria-label="Remove label"
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => finish("remove")}
            >
              <X size={14} aria-hidden />
            </button>
          )}
        </form>
      )}
    </>
  );
}
