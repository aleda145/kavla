import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  HTMLContainer,
  createShapeId,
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
  ArrowLeftRight,
  ArrowUpLeft,
  ArrowDownRight,
  ArrowDownLeft,
  CircleAlert,
  Contrast,
  Spline,
  MoveHorizontal,
  Tag,
  Lasso,
  Play,
  ZoomIn,
  ScatterChart,
  Settings2,
  Search,
  Square,
  X,
  LineChart,
  BarChart3,
  Earth,
} from "lucide-react";
import {
  createGroupColors,
  densityScale,
  densityOpacity,
  hexColors,
  groupColorKey,
  groupLabel,
  readGroupColorOverrides,
  type GroupColors,
  type LegendHighlight,
} from "./appearance";
import "../../Knob/knob.css";
import "./native-scatter.css";
import { barAggregationLabels, type ChartShape } from "../chart-shape-types";
import { ChartSelect } from "../ChartSelect";
import { LegendColorPicker } from "./LegendColorPicker";
import { ActionButtonMenu, type ActionButtonOption } from "../../src/components/ActionButtonMenu";
import { useTldrawScrollArea } from "../../DataSource/useTldrawScrollArea";
import { TldrawScrollAreaIndicator } from "../../DataSource/TldrawScrollAreaIndicator";
import { createBarQuery } from "./create-bar-query";
import type { GroupBarsBy } from "./bar-query";
import { chartFailure, type ChartFailure, UpstreamChartError } from "./chart-error";
import { BrokenChart } from "./BrokenChart";
import { AutoChartSuggestion } from "./AutoChartSuggestion";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { useData } from "../../client/useLocalServer";
import { useJustIcons } from "../../client/justIcons";
import { queryActionButtonClass } from "../../SQLTextArea/SQLTextAreaActionBar";
import { SQL_RESULT_BUTTON_CLASS } from "../../SQLResultArea/sql-result-area-styles";
import { setSQLResultSort } from "../../SQLResultArea/sql-result-sorting";
import { executeSQLShape } from "../../SQLTextArea/executeSQLShape";
import { ElapsedTime, useDelayedRunning } from "../../util/ElapsedTime";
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
  geographicGeometry,
  type MapSurface,
  chartHighlights,
  drawingToPlotPoints,
  firstPlotEntry,
  selectionBounds,
  selectionRegion,
} from "./geometry";
import { useSelectionDrag, type DrawingDragProfile } from "./useSelectionDrag";
import {
  RepeatedBarKeysError,
  TooManyBarsError,
  chartYLabel,
  isNumericColumn,
  isCoordinateColumn,
  mapCoordinates,
  xKindFor,
  yBaseline,
  type ChartKind,
  type ColorGroup,
} from "./chart-data";
import { LazyChartPlot } from "./LazyChartPlot";
import {
  commitDrawing,
  fullView,
  projectDrawing,
  zoomAxes,
  zoomedPlot,
  zoomToDrawing,
  type ChartZoom,
} from "./chart-zoom";
import { useChartZoom } from "./useChartZoom";
import { restoreRemoteQueryView } from "../../SQLTextArea/restoreRemoteQueryView";
import { exportNativeChart } from "./export-chart";
import {
  identifier,
  selectsPoint,
  hasSelectableArea,
  serializeSelections,
  selectionCountSQL,
  validatePolygon,
  type ChartSelection,
  type Point,
} from "./selection";
import {
  chartRowsRelations,
  drawingQueryId,
  queriesForSelectedArea,
  type ChartRowsRelation,
} from "../../SQLTextArea/selected-area";
import {
  chartSelectionInput,
  hasChartQueryDrafts,
  linkedPlotSource,
  savedPlotSource,
  scatterSource,
  type LinkedPlot,
} from "./source";
import { areaOnPlot, chartAreaValue, readChartSelections, setChartArea, setChartPreview } from "./chart-selection";
import { useChartReference } from "../../SQLTextArea/selected-area-navigation";
import { ChartReferencePreview } from "./ChartReferencePreview";
import { ScatterAxes } from "./ScatterAxes";
import { matchesScatterBins, rememberScatterMembership, scatterCountPlan, scatterEnclosure } from "./scatter-enclosure";
import type { DragCommit, DragFrame } from "./viz-drag";
import type { VizPlot, VizSession } from "./viz-session";
import { useVisualizationSession } from "./VisualizationProvider";

import { readMapCamera, zoomedHexRadius, type MapCamera } from "./map-camera";
import { hexCellBudget, hexDimensions, maxHexRadiusMeters, needsHexWindow, type HexWindow } from "./hex-grid";
import { HexControls } from "./HexControls";

const GeographicMap = lazy(() => import("./GeographicMap"));
const headerHeight = 42;
const axisBarHeight = 64;
const iconBarWidth = 56;
const liveSelectionThreshold = 100_000;
const rowPercent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
function selectionPercent(count: number, total: number) {
  const share = count / total;
  if (count > 0 && share < 0.001) return `<${rowPercent.format(0.001)}`;
  if (count < total && share > 0.999) return `>${rowPercent.format(0.999)}`;
  return rowPercent.format(share);
}

const liveSelectionHint =
  "Update linked queries as you drag a selection. Turn off to update only on release. On by default below 100,000 rows.";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
type Loaded = {
  data: VizPlot;
  mapKey?: string;
  mapOverview?: { revision: string; data: VizPlot };
  revision: string;
  settings: string;
  viz: VizSession;
  queryWidth: number;
  queryHeight: number;
};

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
    if (!sourceShape) throw new Error("The source query no longer exists.");
    try {
      await restoreRemoteQueryView(editor, sourceShape, runRemoteQuery);
    } catch (restoreError) {
      throw new UpstreamChartError(message(restoreError));
    }
    if (!isCurrent()) throw error;
    return await load();
  }
}

// Visibility gates dispatch. Keep in-flight requests alive when panning away.
function useChartRequest(visible: boolean, start: (signal: AbortSignal) => Promise<void> | undefined) {
  const pending = useRef<{ controller: AbortController; done: Promise<void> } | null>(null);
  useEffect(() => {
    return () => {
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [start]);

  useEffect(() => {
    if (!visible || pending.current) return;
    const controller = new AbortController();
    const done = start(controller.signal);
    if (!done) return;
    pending.current = { controller, done };
    void done.finally(() => {
      if (!controller.signal.aborted) pending.current = null;
    });
  }, [visible, start]);
  return pending;
}

// Keep memoization on the marks. In React DOM 19.2, wrapping this component
// in memo can leave useEffectEvent callbacks bound to the initial empty plot.
export function NativeChart({ editor, shape, resizing }: { editor: Editor; shape: ChartShape; resizing: boolean }) {
  const actionBarWidth = useJustIcons() ? iconBarWidth : 128;
  const viz = useVisualizationSession();
  useEffect(() => () => viz.release(shape.id), [viz, shape.id]);
  const data = useData();
  const { addToast } = useToasts();
  const visible = useValue("native scatter visible", () => !editor.getCulledShapes().has(shape.id), [editor, shape.id]);
  const chartReference = useChartReference(editor, shape.id);
  const plotVisible = visible || Boolean(chartReference);
  // Follow the query even while it is running or has failed. The chart's own name identifies its SQL relations.
  const chartTitle = useValue(
    "chart title",
    () => {
      const { sourceShapeId, name } = shape.props;
      const query = sourceShapeId ? editor.getShape<SQLTextAreaShape>(sourceShapeId as TLShapeId) : undefined;
      return query?.type === "sql-text-area" && query.props.name ? query.props.name : name;
    },
    [editor, shape.props.sourceShapeId, shape.props.name]
  );
  const sourceState = useValue(
    "native scatter source",
    () => {
      try {
        return JSON.stringify({ source: scatterSource(editor, shape) });
      } catch (error) {
        return JSON.stringify({ error: chartFailure(error) });
      }
    },
    [editor, shape.props.sourceShapeId, shape.props.limit]
  );
  const sourceInfo = useMemo(
    () => JSON.parse(sourceState) as { source?: ReturnType<typeof scatterSource>; error?: ChartFailure },
    [sourceState]
  );
  const source = sourceInfo.source;
  const compact = shape.props.w < 280 || shape.props.h < 260;
  const kind = (shape.props.chartType ?? "scatter") as ChartKind;
  const hexagons = kind === "map" && shape.props.mapLayer === "hexagons";
  const mapKey = JSON.stringify([shape.props.sourceShapeId, shape.props.x, shape.props.y]);
  const canEditChart = useValue(
    "chart editable",
    () => !editor.getIsReadonly() && !editor.isShapeOrAncestorLocked(shape.id),
    [editor, shape.id]
  );
  const [localView, setLocalView] = useState<string | null>(null);
  const mapView = canEditChart ? shape.meta.nativeMapView : (localView ?? shape.meta.nativeMapView);
  const savedCamera = useMemo(() => readMapCamera(mapView, mapKey), [mapView, mapKey]);
  const [surface, setSurface] = useState<MapSurface | "fallback" | null>(null);
  const liveMap = kind === "map" && surface && surface !== "fallback" ? surface : null;
  const [mapWindow, setMapWindow] = useState<HexWindow | null>(null);
  const savedSize = shape.meta.hexSize;
  const legacyBins = savedSize === "fine" ? 48 : savedSize === "coarse" ? 12 : 24;
  const numberSetting = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  const legacyColumns =
    typeof shape.meta.hexColumns === "number" || typeof savedSize === "string"
      ? Math.round(numberSetting(shape.meta.hexColumns, legacyBins, 4, 192))
      : undefined;
  const radius = shape.meta.hexRadiusMeters;
  const baseRadius =
    typeof radius === "number" && Number.isFinite(radius) && radius >= 1 && radius <= maxHexRadiusMeters
      ? radius
      : undefined;
  const autoRadius = shape.meta.hexAutoRadius !== false;
  const radiusMeters =
    hexagons && autoRadius && surface !== "fallback" ? zoomedHexRadius(savedCamera, baseRadius) : baseRadius;
  const mapOpacity = numberSetting(shape.meta.mapOpacity, 1, 0, 1);
  const coverage = numberSetting(shape.meta.hexCoverage, 0.88, 0.25, 1);
  const heightScale = numberSetting(shape.meta.hexHeight, 1, 0, 3);
  const hexPitch = hexagons ? numberSetting(shape.meta.hexPitch, 45, 0, 65) : undefined;
  const mapInteractive = useValue("map gestures", () => kind === "map" && editor.getCurrentToolId() === "select", [
    editor,
    kind,
  ]);
  const barAggregation = kind === "bar" ? (shape.props.barAggregation ?? "sum") : undefined;
  const hasAxes = Boolean(shape.props.x && (shape.props.y || barAggregation === "count"));
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // Keep the map mounted while the worker replaces bins or refreshes the source.
  const mapData =
    kind === "map" && loaded?.viz === viz && loaded.mapKey === mapKey && loaded.data.kind === "map"
      ? loaded.data
      : null;
  const mapRevision = JSON.stringify([mapKey, source?.revision, shape.props.limit]);
  const mapOverview =
    hexagons && mapData && loaded?.mapOverview?.revision === mapRevision ? loaded.mapOverview : undefined;
  // For large sources start with the whole map, including when reopening a deeply zoomed chart.
  const largeGrid =
    hexagons &&
    radiusMeters !== undefined &&
    (mapOverview
      ? needsHexWindow(mapOverview.data, radiusMeters)
      : Math.min(source?.rowCount ?? Infinity, shape.props.limit ?? Infinity) > hexCellBudget);
  const queryWindow = largeGrid && mapOverview && liveMap && mapWindow ? mapWindow : undefined;
  const queryRadius = largeGrid && !queryWindow && surface !== "fallback" ? undefined : radiusMeters;
  // Keep the compact footer and grid the same size while the schema is pending.
  const xKind =
    source === null && loaded && loaded.data.kind === kind && loaded.data.x.field === shape.props.x
      ? loaded.data.xKind
      : xKindFor(shape.props.x ?? "", source?.schema.find((column) => column.name === shape.props.x)?.type ?? "", kind);
  const stacked = Boolean(shape.props.color && shape.props.isStacked && kind === "bar");
  const selectionSource = useMemo(
    () => source && chartSelectionInput(editor, source, shape.props.limit),
    [editor, source, shape.props.limit]
  );
  const selectionInputSQL = selectionSource?.sql;
  const canSelect =
    Boolean(selectionInputSQL) && (kind === "line" || kind === "bar" || kind === "scatter" || kind === "map");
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
  // An offscreen intermediate chart still needs to rebind its drawings before linked SQL can run.
  const needsLinkedPlot = useValue(
    "chart selection awaiting plot",
    () =>
      !visible &&
      canSelect &&
      regions.some((area) => area.sourceRevision !== source?.revision) &&
      !editor.getIsReadonly() &&
      !editor.isShapeOrAncestorLocked(shape.id) &&
      queriesForSelectedArea(editor, shape.id).length > 0,
    [visible, canSelect, regions, source, editor, shape.id]
  );
  const chartRows = useMemo(() => chartRowsRelations(shape.props.name, regions), [shape.props.name, regions]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [labelEditor, setLabelEditor] = useState<{ drawingId: string; initialValue: string } | null>(null);
  // The footer only needs a query lookup when its last drawing has been removed.
  const checkExplored = visible && canSelect && !firstRegion;
  const exploredId = useValue(
    "chart drawing query",
    () => (checkExplored ? drawingQueryId(editor, shape.id, "selection") : undefined),
    [editor, shape.id, checkExplored]
  );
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
  const capturing = useValue(
    "chart outline tool",
    () => {
      if (!firstRegion || !canSelect || !visible) return false;
      const tool = editor.getCurrentToolId();
      return tool === "draw" || tool === "geo" || tool === "line";
    },
    [editor, firstRegion, canSelect, visible]
  );
  const colorColumn = hexagons ? null : shape.props.color;
  const controlsHeight = compact && (!hasAxes || xKind === "category") ? 0 : 28 + (!compact && colorColumn ? 24 : 0);
  const [exporting, setExporting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [errorFooter, setErrorFooter] = useState<HTMLDivElement | null>(null);
  const settingsId = useId();
  const settingsRef = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const debugMode = useValue("chart debug mode", () => editor.getInstanceState().isDebugMode, [editor]);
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
      const maxLeft = window.innerWidth - panel.offsetWidth - gap;
      panel.style.left = `${Math.max(gap, right <= maxLeft ? right : left >= gap ? left : maxLeft)}px`;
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
      const active = document.activeElement;
      if (active instanceof HTMLInputElement && settingsRef.current?.contains(active)) active.blur();
      setSettingsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.target instanceof HTMLInputElement && event.target.dataset.editingRadius) return;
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
  const xLog = kind !== "map" && shape.meta.nativeXLog === true && xKind === "number",
    yLog = kind !== "map" && shape.meta.nativeYLog === true && kind !== "bar";
  // Plan for the widest plot so toggling toolbar labels only reprojects the existing marks.
  const queryWidth = Math.max(1, innerWidth - iconBarWidth - 90);
  const queryHeight = Math.max(1, height - 64);
  const pickerId = useId();
  const pickerOpen = useValue(
    "chart column picker open",
    () => editor.menus.getOpenMenus().some((menu) => menu.startsWith(pickerId + "-")),
    [editor, pickerId]
  );
  const [error, setError] = useState<Error | null>(null);
  const [plotStatus, setPlotStatus] = useState<{ startTime: number } | "cancelled" | null>(null);
  const plotCancelled = plotStatus === "cancelled";
  const busy = source === null || (plotStatus !== null && !plotCancelled);
  const [queriedCount, setQueriedCount] = useState<{
    viz: VizSession;
    source: NonNullable<typeof source>;
    regions: ChartSelection[];
    rows: number;
  } | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const setMeta = useCallback(
    (patch: Record<string, string | number | boolean | null>) => {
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
  const settingsKey = JSON.stringify([
    shape.props.sourceShapeId,
    shape.props.x,
    shape.props.y,
    colorColumn,
    kind,
    hexagons ? [queryRadius, queryRadius === undefined ? legacyColumns : null, queryWindow] : null,
    barAggregation,
    shape.props.isStacked,
    baseline,
    shape.props.limit,
    shape.meta.nativeXLog,
    yLog,
  ]);
  const requestKey = JSON.stringify([source === null, source?.revision, settingsKey]);
  const [linkedPreview, setLinkedPreview] = useState<{
    result: LinkedPlot;
    settings: string;
    viz: VizSession;
  } | null>(null);
  const settings = JSON.stringify([settingsKey, queryWidth, queryHeight]);
  const candidate =
    linkedPreview?.settings === settings && linkedPreview.viz === viz ? linkedPreview.result : undefined;

  // Keep the last plot during resize. Returning to the viewport can also reuse
  // it after Mosaic has evicted its Arrow table, within the same session.
  const fullPlot = loaded?.viz === viz && loaded.revision === requestKey ? loaded.data : null;
  const plotReady = Boolean(fullPlot && loaded?.queryWidth === queryWidth && loaded.queryHeight === queryHeight);

  // Linked queries always use the confirmed overview, even during a drag.
  useLayoutEffect(() => {
    if (
      !source ||
      !plotReady ||
      !fullPlot ||
      fullPlot.kind === "bar" ||
      fullPlot.kind === "map" ||
      fullPlot.approximate
    )
      return;
    const snapshot = {
      data: fullPlot,
      revision: source.revision,
      color: shape.props.color,
    };
    viz.snapshots.set(shape.id, snapshot);
    return () => {
      if (viz.snapshots.get(shape.id) === snapshot) viz.snapshots.delete(shape.id);
    };
  }, [viz, shape.id, shape.props.color, source, fullPlot, plotReady]);

  const loadPlot = useCallback(
    (signal: AbortSignal) => {
      setError(null);
      if (resizing || plotReady) return;
      if (!source || !hasAxes) {
        setLinkedPreview(null);
        if (source !== null || !hasAxes || kind === "bar") {
          setLoaded(null);
          return;
        }
        // While SQL is running a candidate is visual only. The next request
        // validates it against the executed SQL before publishing it.
        return linkedPlotSource(editor, viz, shape, queryWidth, queryHeight, signal).then(
          (result) => {
            if (result && !signal.aborted) setLinkedPreview({ result, settings, viz });
          },
          (error) => {
            if (!signal.aborted) setError(new Error(message(error)));
          }
        );
      }
      return (async () => {
        if (kind !== "bar" && kind !== "map" && xKind !== "category") {
          const result = await linkedPlotSource(
            editor,
            viz,
            shape,
            queryWidth,
            queryHeight,
            signal,
            candidate,
            fullPlot?.plotId
          );
          if (signal.aborted) return;
          if (result && result.plot.total === source.rowCount) {
            if (!result.plot.approximate) {
              setLinkedPreview(null);
              setLoaded({ data: result.plot, revision: requestKey, settings, viz, queryWidth, queryHeight });
              return;
            }
            // Keep the preview visible until the exact bins can rebind the drawings.
            setLinkedPreview({ result, settings, viz });
          } else {
            setLinkedPreview(null);
          }
        }
        setPlotStatus({ startTime: Date.now() });
        const reuse =
          kind !== "bar" && kind !== "map" && shape.props.limit === null
            ? savedPlotSource(editor, source.id)
            : undefined;
        const load = () =>
          viz.load(
            {
              kind: "plot",
              chartId: shape.id,
              source: { ...source, ...reuse },
              props: shape.props,
              options: {
                xLog,
                yLog,
                width: queryWidth,
                height: queryHeight,
                ...(hexagons && { hexColumns: legacyColumns, hexRadiusMeters: queryRadius, hexWindow: queryWindow }),
              },
              resize: fullPlot?.plotId,
            },
            signal
          );
        const result = await withResultView(load, source.id, editor, data.runRemoteQuery, () => !signal.aborted);
        if (!signal.aborted) {
          setLoaded({
            data: result,
            mapKey,
            mapOverview: hexagons && !queryWindow ? { revision: mapRevision, data: result } : mapOverview,
            revision: requestKey,
            settings,
            viz,
            queryWidth,
            queryHeight,
          });
        }
      })()
        .catch((error) => {
          if (!signal.aborted) {
            setError(error instanceof Error ? error : new Error(message(error)));
            // A failed zoom must leave the camera usable. Dropping its overview
            // would also remount the map and immediately retry the same window.
            if (!mapOverview) setLoaded(null);
          }
        })
        .finally(() => {
          if (!signal.aborted) {
            setLinkedPreview(null);
            setPlotStatus(null);
          }
        });
    },
    [viz, requestKey, resizing, queryWidth, queryHeight, plotReady, fullPlot]
  );
  // A stopped plot stays stopped across viewport changes until its inputs change or the user retries.
  useEffect(() => setPlotStatus(null), [loadPlot]);
  const pendingPlot = useChartRequest((plotVisible || needsLinkedPlot) && !plotCancelled, loadPlot);
  function cancelPlot() {
    if (!pendingPlot.current) return;
    pendingPlot.current.controller.abort();
    pendingPlot.current = null;
    setLinkedPreview(null);
    setPlotStatus("cancelled");
  }

  // Keep the viewport on the old plot and the linked preview while SQL runs.
  // Only fullPlot can publish a snapshot, rebind a drawing or enable interaction.
  const previous =
    kind !== "bar" && loaded?.viz === viz && loaded.settings === settings
      ? loaded.data
      : mapOverview
        ? mapData
        : undefined;
  const provisional =
    !fullPlot && source !== undefined && !plotCancelled && (!error || mapOverview)
      ? (candidate?.plot ?? previous)
      : undefined;
  const overview = fullPlot ?? provisional ?? null;
  const { runRemoteQuery } = data;
  const { view, changeView, gesture, enabled } = useChartZoom(editor, shape, kind === "map" ? null : overview);
  const zoomEnabled = enabled && !!fullPlot;
  const zoomed = view.k > 1;
  const zoomLabel = `${Math.round(view.k * 100)}%`;
  const [detail, setDetail] = useState<{ full: VizPlot; view: ChartZoom; data: VizPlot } | null>(null);
  const [refiningSince, setRefiningSince] = useState<number | null>(null);
  const refined = detail && detail.full === overview ? detail : null;
  const needsDetail = Boolean(zoomed && fullPlot?.reduced && refined?.view !== view);
  // Reproject on every move, but let each pan query finish before sampling
  // the latest position. Release goes straight to the final viewport.
  const [panTarget, setPanTarget] = useState<ChartZoom | null>(null);
  const samplePan = useEffectEvent(() => setPanTarget(view));
  useEffect(() => {
    if (gesture !== "pan") {
      if (panTarget) setPanTarget(null);
      return;
    }
    if (!needsDetail || (panTarget && panTarget !== refined?.view)) return;
    const timer = setTimeout(samplePan, 80);
    return () => clearTimeout(timer);
  }, [gesture, needsDetail, panTarget, refined]);
  const target = gesture === "wheel" ? null : gesture === "pan" ? panTarget : view;
  const refinementFailed = useEffectEvent((error: unknown) => {
    addToast({ title: "Could not refine chart", description: message(error), severity: "error" });
    changeView(fullView, "error");
  });
  const refinePlot = useCallback(
    (signal: AbortSignal) => {
      if (!source || !fullPlot || !needsDetail || !target || target === refined?.view || resizing || !plotReady) return;
      setRefiningSince(Date.now());
      const load = () =>
        viz.load(
          {
            kind: "plot",
            chartId: shape.id,
            source,
            props: shape.props,
            options: {
              xLog,
              yLog,
              width: queryWidth,
              height: queryHeight,
              viewport: { ...zoomAxes(fullPlot, target), groups: fullPlot.groups },
            },
            zoom:
              fullPlot.kind !== "bar"
                ? { full: fullPlot.plotId, view: target, previous: refined?.data.plotId }
                : undefined,
          },
          signal
        );
      return withResultView(load, source.id, editor, runRemoteQuery, () => !signal.aborted)
        .then((data) => {
          if (!signal.aborted) setDetail({ full: fullPlot, view: target, data });
        })
        .catch((error) => {
          if (!signal.aborted) refinementFailed(error);
        })
        .finally(() => {
          if (!signal.aborted) setRefiningSince(null);
        });
    },
    [fullPlot, target, needsDetail, refined, resizing, plotReady, viz, queryWidth, queryHeight]
  );
  useEffect(() => setRefiningSince(null), [refinePlot]);
  const pendingRefinement = useChartRequest(plotVisible, refinePlot);
  useEffect(() => {
    if (!zoomed || !refined) setDetail(null);
  }, [zoomed, refined]);
  const currentPlot = useMemo(() => overview && zoomedPlot(overview, view, refined), [overview, view, refined]);
  const [columnStats, setColumnStats] = useState<{
    source: NonNullable<typeof source>;
    viz: VizSession;
    labels: Map<string, string>;
  } | null>(null);
  const columnLabels =
    columnStats && columnStats.source === source && columnStats.viz === viz ? columnStats.labels : null;
  const [columnStatsError, setColumnStatsError] = useState<string | null>(null);
  const loadColumnStats = useCallback(
    (signal: AbortSignal) => {
      setColumnStatsError(null);
      if (!pickerOpen || resizing || !source?.schema.length || columnLabels) return;
      // The plot effect above installs its promise before this effect runs. Wait for
      // all stages, including marks, before using the same worker for menu labels.
      const loadLabels = async () => {
        await pendingPlot.current?.done;
        await pendingRefinement.current?.done;
        if (signal.aborted) return;
        const counts = source.schema.map(({ name }, i) => `count(*) - count(s.${identifier(name)}) AS n${i}`);
        const sql = `/* kavla-null-counts ${encodeURIComponent(source.revision)} */
      SELECT count(*) AS total, ${counts.join(", ")} FROM (${source.sql}) s`;
        const row = await withResultView(
          () => viz.row(sql, signal),
          source.id,
          editor,
          runRemoteQuery,
          () => !signal.aborted
        );
        if (signal.aborted) return;
        const labels = new Map<string, string>();
        source.schema.forEach(({ name }, i) => {
          const count = Number(row[`n${i}`]);
          if (count === 0) return;
          const total = Number(row.total);
          const rounded = Math.round((100 * count) / total);
          const percent = rounded === 0 ? "<1" : rounded === 100 && count < total ? ">99" : String(rounded);
          labels.set(name, `${name} (${percent}% NULL)`);
        });
        setColumnStats({ source, viz, labels });
      };
      return loadLabels().catch((error) => {
        if (!signal.aborted) setColumnStatsError(message(error));
      });
    },
    [
      viz,
      requestKey,
      resizing,
      queryWidth,
      queryHeight,
      source,
      pendingPlot,
      pendingRefinement,
      editor,
      runRemoteQuery,
      pickerOpen,
      columnLabels,
    ]
  );
  useChartRequest(visible, loadColumnStats);

  const savedGroupColors = shape.meta.nativeGroupColors;
  const groups = (fullPlot ?? provisional)?.groups;
  const colors = useMemo(
    () => createGroupColors(groups ?? [], colorColumn, savedGroupColors),
    [groups, colorColumn, savedGroupColors]
  );
  const [legendHighlight, setLegendHighlight] = useState<LegendHighlight>();
  useLayoutEffect(() => {
    setLegendHighlight(undefined);
  }, [colorColumn, compact, visible, groups]);
  function changeGroupColor(group: ColorGroup, color: string | null) {
    const current = editor.getShape<ChartShape>(shape.id);
    if (
      !current ||
      colorColumn === null ||
      current.props.color !== colorColumn ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id)
    )
      return;
    const overrides = { ...readGroupColorOverrides(current.meta.nativeGroupColors) };
    const key = groupColorKey(colorColumn, group);
    if (color === null) {
      if (!(key in overrides)) return;
      delete overrides[key];
    } else {
      if (overrides[key] === color) return;
      overrides[key] = color;
    }
    editor.updateShape<ChartShape>({
      id: current.id,
      type: current.type,
      meta: { nativeGroupColors: overrides },
    });
  }
  const autoIncludesZero =
    baseline === "auto" && fullPlot !== null && fullPlot.y.domain[0] <= 0 && fullPlot.y.domain[1] >= 0;
  const canEditSource = useValue(
    "chart source editable",
    () => Boolean(source && !editor.getIsReadonly() && !editor.isShapeOrAncestorLocked(source.id)),
    [editor, source]
  );
  const canGroupBars = canEditSource && canEditChart;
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
  const displayedRadius =
    radiusMeters ??
    (mapData?.plan.mode === "hexagons" && mapData.valid
      ? Math.max(1, Math.round(hexDimensions(mapData).meters))
      : undefined);
  const fallbackGeometry = useMemo(
    () => mapData && chartGeometry(width, height, mapData.x, mapData.y, false, true, hexPitch),
    [width, height, mapData, hexPitch]
  );
  const geometry = useMemo(() => {
    if (!currentPlot) return null;
    if (kind === "map")
      return liveMap ? geographicGeometry(width, height, currentPlot.x, currentPlot.y, liveMap) : fallbackGeometry;
    const padMarks =
      currentPlot.kind === "line" || (currentPlot.kind === "scatter" && currentPlot.plan.mode === "points");
    return chartGeometry(width, height, currentPlot.x, currentPlot.y, padMarks);
  }, [width, height, currentPlot, kind, liveMap, fallbackGeometry]);
  function saveMapCamera(camera: MapCamera, initialZoom: number) {
    const zoom = savedCamera?.zoom ?? initialZoom;
    let hexAnchor = savedCamera?.hexAnchor;
    if (hexagons && autoRadius && !hexAnchor && displayedRadius !== undefined && Math.abs(camera.zoom - zoom) > 1e-6) {
      hexAnchor = { zoom, meters: displayedRadius };
    }
    const value = JSON.stringify({ key: mapKey, ...camera, hexAnchor });
    if (value === mapView) return;
    if (!canEditChart) {
      setLocalView(value);
      return;
    }
    editor.run(() => setMeta({ nativeMapView: value, ...(hexagons && { hexPitch: camera.pitch }) }), {
      history: "ignore",
    });
  }
  function changeHexRadius(meters: number | undefined, automatic: boolean) {
    editor.markHistoryStoppingPoint("change hexagon radius");
    // A manual edit or a toggle starts a fresh reference at the current zoom.
    setMeta({
      hexAutoRadius: automatic,
      hexRadiusMeters: meters ?? null,
      ...(savedCamera?.hexAnchor && {
        nativeMapView: JSON.stringify({ key: mapKey, ...savedCamera, hexAnchor: undefined }),
      }),
    });
  }
  function startMapSliderEdit(event: React.SyntheticEvent<HTMLFieldSetElement>) {
    if (event.target instanceof HTMLInputElement && event.target.type === "range")
      editor.markHistoryStoppingPoint("change map setting");
  }
  // Rebind on a data or axis change. Zooming and rebinning must never rewrite
  // an existing scatter drawing's source bounds or rerun its linked SQL.
  const refreshArea = useEffectEvent(() => {
    if (
      !canSelect ||
      !regions.length ||
      !fullPlot ||
      !geometry ||
      !source ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    const next = regions.map((area) => {
      if (
        fullPlot.xKind !== "category" &&
        matchesPlot(area) &&
        area.sourceRevision === source.revision &&
        area.x.type === fullPlot.x.type &&
        area.y.type === fullPlot.y.type &&
        area.x.domain.every((value, i) => value === fullPlot.x.domain[i]) &&
        area.y.domain.every((value, i) => value === fullPlot.y.domain[i])
      )
        return area;
      return areaOnPlot(area, shape, fullPlot, geometry, source);
    });
    if (serializeSelections(next) !== areaValue) {
      editor.run(() => setChartArea(editor, shape.id, next), { history: "ignore" });
    }
  });
  useEffect(() => {
    refreshArea();
  }, [fullPlot, width, height, canSelect, areaValue]);
  function matchesPlot(area: ChartSelection) {
    if (
      !currentPlot ||
      area.sourceId !== shape.props.sourceShapeId ||
      area.x.field !== currentPlot.x.field ||
      area.y.field !== currentPlot.y.field
    )
      return false;
    const series = area.series;
    if (!series) return kind === "map" || (kind === "scatter" && currentPlot.xKind === "number");
    if (series.kind === "bar")
      return (
        kind === "bar" &&
        series.color === shape.props.color &&
        series.stacked === stacked &&
        (series.aggregation ?? "first") === barAggregation
      );
    return kind === series.kind && series.xKind === currentPlot.xKind;
  }
  const drawingsMatch = Boolean(
    currentPlot &&
    regions.length &&
    regions.every(
      (area) => matchesPlot(area) && area.x.type === currentPlot.x.type && area.y.type === currentPlot.y.type
    )
  );
  const selectionCurrent = Boolean(
    fullPlot &&
    canSelect &&
    drawingsMatch &&
    regions.every(
      (area) => area.sourceRevision === source?.revision || area.sourceRevision === selectionSource?.revision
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
  // The outline lives in plot coordinates even while its source rows change.
  // Only confirmed selections are available for editing and counting.
  const pendingDrawings = !selectionCurrent && drawingsMatch && kind !== "bar" && Boolean(provisional || canSelect);
  const projected = useMemo(() => {
    if ((!selectionCurrent && !pendingDrawings) || !currentPlot) return [];
    return zoomed ? regions.map((r) => projectDrawing(r, view, currentPlot)) : regions;
  }, [selectionCurrent, pendingDrawings, regions, zoomed, view, currentPlot]);
  const placed = pendingDrawings ? [] : projected;
  const canDraw = useValue("edit chart selection", () => canEditChart && editor.isIn("select.idle"), [
    editor,
    canEditChart,
  ]);
  const editable = canDraw && canSelect && !slice && !settingsOpen && !resizing && !pendingDrawings;
  const canMove = editable && placed.length > 0;
  // The drawing toolbar also stays available immediately after choosing Along stroke.
  const canEditDrawing = canMove || (capturing && canEditChart && selectionCurrent && !resizing);
  const chartRotation = useValue(
    "chart drawing cursor angle",
    () => (canEditDrawing && focusedId ? editor.getShapePageTransform(shape.id).rotation() : 0),
    [editor, shape.id, canEditDrawing, focusedId]
  );
  function bindDrawing(next: ChartSelection, useVisualMarks = true) {
    if (!source || !currentPlot || !fullPlot || !geometry) throw new Error("No plot for drawing.");
    // A stroke can extend beyond the axes. Bind the bins we actually
    // highlighted before projecting the outline back to the full chart.
    const bound = areaOnPlot(next, shape, currentPlot, geometry, source, useVisualMarks, zoomed);
    const committed = commitDrawing(bound, view, fullPlot, currentPlot, refined, needsDetail);
    const series = committed.series;
    if (series?.kind === "scatter" && series.boxes && series.boxes.length > 4 && !series.mask) {
      console.debug("[Kavla] Scatter selection using ranges", {
        chart: shape.props.name,
        boxes: series.boxes.length,
        mode: currentPlot.plan.mode,
        xKind: currentPlot.xKind,
        zoom: view.k,
        approximate: Boolean(currentPlot.approximate),
        pending: needsDetail,
      });
    }
    return committed;
  }
  // The worker has already classified the release position. Reuse its
  // union only for that exact saved edit and overview, including after undo.
  const [lastEdit, setLastEdit] = useState<{ plot: VizPlot; value: string; frame: DragFrame } | null>(null);
  const savedFrame = lastEdit?.plot === fullPlot && lastEdit.value === areaValue ? lastEdit.frame : null;
  useEffect(() => {
    if (lastEdit && lastEdit.plot !== fullPlot) setLastEdit(null);
  }, [lastEdit, fullPlot]);

  function withDrawing(drawing: ChartSelection) {
    const updated = regions.slice();
    const index = updated.findIndex((r) => r.drawingId === drawing.drawingId);
    if (index < 0) updated.push(drawing);
    else updated[index] = drawing;
    return updated;
  }
  // Use the full input count before aggregation or binning, even when zoomed in.
  const liveSelection =
    typeof shape.meta.nativeLiveSelection === "boolean"
      ? shape.meta.nativeLiveSelection
      : (overview?.total ?? source?.rowCount ?? Infinity) < liveSelectionThreshold;
  function startPreview() {
    if (!liveSelection || !source || !fullPlot) return;
    if (!queriesForSelectedArea(editor, shape.id).length) return;
    return (next: ChartSelection | null) => {
      const updated =
        next &&
        withDrawing({
          ...next,
          sourceId: source.id,
          sourceRevision: source.revision,
          sourceSQL: source.sql,
        });
      setChartPreview(editor, shape, areaValue, updated);
    };
  }
  function updateDrawing(next: ChartSelection | DragCommit, profile?: DrawingDragProfile) {
    if (
      !fullPlot ||
      !editor.getShape(shape.id) ||
      !currentPlot ||
      !geometry ||
      !source ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      chartAreaValue(editor, shape) !== areaValue
    )
      return;
    editor.markHistoryStoppingPoint("edit chart drawing");
    setQueriedCount(null);
    setSelectionError(null);
    const committed =
      "committed" in next
        ? { ...next.committed, sourceId: source.id, sourceRevision: source.revision, sourceSQL: source.sql }
        : bindDrawing(next);
    const result = "committed" in next ? next : undefined;
    const series = committed.series;
    if (result?.selected && series?.kind === "scatter" && series.boxes) {
      rememberScatterMembership(fullPlot.marks, series.excludeBoxes ? { ...committed, inverted: false } : committed, {
        boxes: series.boxes,
        selected: result.selected,
      });
    }
    const updated = withDrawing(committed);
    if (updated.length > regions.length) setFocusedId(committed.drawingId);
    setChartArea(editor, shape.id, updated);
    const value = chartAreaValue(editor, shape);
    if (result?.frame && typeof value === "string") setLastEdit({ plot: fullPlot, value, frame: result.frame });
    setMeta({ nativeLassoError: null, nativeLassoDrawing: null });
    editor.markHistoryStoppingPoint("chart drawing edited");
    if (profile) {
      const { samples } = profile;
      const p95 = (values: number[]) => {
        if (!values.length) return null;
        values.sort((a, b) => a - b);
        return Number(values[Math.ceil(values.length * 0.95) - 1].toFixed(2));
      };
      console.info("[Kavla] Drawing drag", {
        action: profile.action,
        chart: currentPlot.kind,
        plottedMarks: currentPlot.marks.length,
        pointerUpdates: profile.pointerUpdates,
        completedPreviews: samples.length,
        previewRoundTripP95Ms: p95(samples),
        releaseToCommitMs:
          profile.releasedAt === undefined ? null : Number((performance.now() - profile.releasedAt).toFixed(2)),
        queryBoxes: committed.series?.kind === "scatter" ? committed.series.boxes?.length : undefined,
        usesSelectionMask: committed.series?.kind === "scatter" && Boolean(committed.series.mask),
      });
    }
  }
  function newSelection(
    drawingId: string,
    polygon: Point[],
    outline: ChartSelection["outline"],
    holes?: Point[][]
  ): ChartSelection {
    if (!currentPlot || !geometry || !source) throw new Error("No plot for drawing.");
    return {
      ...selectionRegion(currentPlot, geometry, polygon, shape.props.color, false, holes),
      semantics: "observations",
      policy: "live",
      sourceId: source.id,
      sourceRevision: source.revision,
      sourceSQL: source.sql,
      chartId: shape.id,
      drawingId,
      outline,
    };
  }
  const drag = useSelectionDrag(
    editor,
    editable || canEditDrawing ? placed : [],
    geometry,
    fullPlot ? { viz, full: fullPlot, view, detail: refined, width, height, color: shape.props.color } : null,
    chartRotation,
    focusedId,
    setFocusedId,
    updateDrawing,
    (error) => setSelectionError(message(error)),
    startPreview,
    kind !== "map" && editable && visible && fullPlot && !saved.error && (!firstRegion || selectionCurrent)
      ? () => newSelection(createShapeId(), [], { color: "#000", width: 2, opacity: 1, dash: "solid" })
      : undefined
  );
  const displayed = useMemo(() => {
    if (hoveredSelection) return [...placed, hoveredSelection];
    const draft = drag.draft;
    if (draft && drag.creating) return [...placed, draft];
    if (draft) return placed.map((r) => (r.drawingId === draft.drawingId ? draft : r));
    return placed;
  }, [placed, hoveredSelection, drag.draft, drag.creating]);
  const outlines = pendingDrawings ? projected : displayed;
  // Count each highlighted mark once, including all contributors to a bar or density cell.
  // A reduced line can still retain every observation when its runs are short.
  const canCountMarks = useMemo(() => {
    if (!fullPlot || (!selectionCurrent && firstRegion)) return false;
    if (!fullPlot.reduced) return true;
    if (fullPlot.kind === "line") return fullPlot.marks.length === fullPlot.valid;
    return regions.every((region) => matchesScatterBins(fullPlot, region));
  }, [fullPlot, selectionCurrent, firstRegion, regions]);
  // Keep the last confirmed paint while the first drag frame is in flight.
  const counted = useMemo(() => {
    if (!fullPlot || !selectionCurrent || !canCountMarks) return null;
    if (savedFrame) return { highlights: null, rows: savedFrame.rows };
    const highlights = chartHighlights(fullPlot, regions);
    let rows = 0;
    if (highlights.marks) for (const mark of highlights.marks) rows += mark.count;
    return { highlights, rows };
  }, [fullPlot, selectionCurrent, canCountMarks, regions, savedFrame]);
  const cellCount = useMemo(
    () => (fullPlot && selectionCurrent && !canCountMarks ? scatterCountPlan(fullPlot, regions) : null),
    [fullPlot, selectionCurrent, canCountMarks, regions]
  );
  const dragCount = canCountMarks && !zoomed ? (drag.frame?.rows ?? null) : null;
  const localCount = drag.draft
    ? dragCount
    : (counted?.rows ?? (cellCount?.boundary.length === 0 ? cellCount.rows : null));
  const exactCount =
    queriedCount?.viz === viz && queriedCount.source === source && queriedCount.regions === regions
      ? queriedCount.rows
      : null;
  const count = localCount ?? exactCount;
  const debugBounds = useMemo(() => {
    if (!visible || !debugMode || currentPlot?.kind !== "scatter") return;
    return displayed.flatMap((area) => {
      const boxes =
        area === drag.draft
          ? drag.frame?.boxes
          : area === hoveredSelection
            ? scatterEnclosure(currentPlot.marks, area)
            : area.series?.kind === "scatter" && area.series.boxes;
      return boxes && boxes.length ? [{ drawingId: area.drawingId, boxes }] : [];
    });
  }, [visible, debugMode, currentPlot, displayed, drag.draft, drag.frame, hoveredSelection]);
  const focused =
    (canMove || capturing) && !slice && !settingsOpen ? displayed.find((r) => r.drawingId === focusedId) : undefined;
  const canRename = selectionCurrent && !slice && !settingsOpen && (canMove || (capturing && canEditChart));

  useEffect(() => {
    if (!focusedId) return;
    const dismiss = (event: globalThis.PointerEvent) => {
      const target = event.target;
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

  function commitSelection(
    next: ChartSelection,
    drawings: ChartDrawing[],
    separateHistory: boolean,
    useVisualMarks = true
  ) {
    if (
      !currentPlot ||
      !geometry ||
      !source ||
      editor.getIsReadonly() ||
      editor.isShapeOrAncestorLocked(shape.id) ||
      drawings.some((d) => editor.getShape(d.id) !== d || editor.isShapeOrAncestorLocked(d.id))
    )
      return;
    setQueriedCount(null);
    setSelectionError(null);
    setPendingSlice(null);
    setFocusedId(next.drawingId);
    setHoveredSide(null);
    const previous = readChartSelections(chartAreaValue(editor, shape), shape.id).filter(
      (r) => r.drawingId !== next.drawingId
    );
    const areas = [...previous, bindDrawing(next, useVisualMarks)];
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
    if (!canSelect || !geometry || !source || !currentPlot || !fullPlot) return null;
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
    const viewportPoint = (p: Point) => ({ x: p.x / width, y: 1 - p.y / height });
    const inFrame = liveMap ? points.map(viewportPoint) : polygon;
    const frameLoop = (ring: Point[]) => (liveMap ? ring.map((p) => viewportPoint(geometry.fromAnalytical(p))) : ring);
    // A tap can pick an outline while the pen is active. Longer strokes can start inside any outline.
    const first = polygon[0];
    if (
      drawing.type === "draw" &&
      mode === "gesture" &&
      inFrame[0].x >= 0 &&
      inFrame[0].x <= 1 &&
      inFrame[0].y >= 0 &&
      inFrame[0].y <= 1 &&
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
    let loop = solo && hasSelectableArea(solo) && enclosesArea(frameLoop(solo)) ? solo : null;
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
        if (firstPlotEntry(frameLoop(joinedLoop), true) !== null) {
          loop = joinedLoop;
          drawings = joined.drawings;
        }
      }
    }
    // A loose tail alone must not give its chart ownership of a loop drawn on another chart.
    if (
      mode === "existing" &&
      (loop ? !enclosesArea(frameLoop(loop), true) : !editor.getSelectedShapeIds().includes(drawing.id))
    )
      return null;
    if (!loop && points.every((p) => Math.hypot(p.x - start.x, p.y - start.y) * editor.getZoomLevel() < 3)) return null;
    const loopEntry = loop ? firstPlotEntry(frameLoop(loop), true) : null;
    const entry = loop && loopEntry === null ? null : (firstPlotEntry(inFrame, false) ?? loopEntry);
    const legacy = placed.find((r) => r.drawingId === drawing.id && !r.outline && matchesPlot(r));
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
          return legacy ? { ...legacy, outline } : newSelection(drawing.id, validatePolygon(region), outline, holes);
        };
        if (drawing.type !== "geo" && !loop && !legacy) {
          const stroke = limitLassoVertices(inFrame, 508);
          const sides = chartSlice(stroke, geometry.plot.width, geometry.plot.height);
          const band = strokeBandRegion(createStrokeBand(points, geometry.toAnalytical));
          const choices: PendingSlice["choices"] = [
            {
              label: "Along stroke",
              selection: { ...makeSelection(band.polygon, band.holes), strokeBand: band.strokeBand },
            },
            ...(sides ?? []).map(({ label, polygon }) => ({
              label,
              selection: makeSelection(
                liveMap ? polygon.map((p) => geometry.toAnalytical({ x: p.x * width, y: (1 - p.y) * height })) : polygon
              ),
            })),
          ];
          if (!sides && inFrame.some(({ x, y }) => x <= 0 || x >= 1 || y <= 0 || y >= 1)) {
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
          commitSelection(
            makeSelection(loop ?? polygon),
            drawings,
            mode === "existing",
            !legacy || (legacy.series?.kind === "scatter" && legacy.series.boxes !== undefined)
          );
        }
      } catch (error) {
        if (mode === "gesture") markDrawingError(drawing, message(error));
        else setSelectionError(message(error));
      }
    };
    return { entry, attach };
  }

  const targetDrawing = useEffectEvent(getLassoTarget);
  const readyForDrawings = Boolean(visible && canSelect && fullPlot && geometry && (kind !== "map" || surface));
  useEffect(() => {
    if (readyForDrawings) return registerChartLasso(editor, shape.id, (drawing, mode) => targetDrawing(drawing, mode));
  }, [editor, shape.id, readyForDrawings, width, height]);

  // A new drawing can split overview bins but still match the displayed
  // bins exactly. Keep that count when the user zooms away.
  const countZoomedBins = useEffectEvent(() => {
    if (!zoomed || needsDetail || currentPlot?.kind !== "scatter" || !placed.length) return null;
    if (!placed.every((area) => matchesScatterBins(currentPlot, area))) return null;
    const inverted = placed.some((area) => area.series?.kind === "scatter" && area.series.excludeBoxes);
    if (inverted && currentPlot.inView === null) return null;
    let rows = inverted ? currentPlot.valid - currentPlot.inView! : 0;
    const { marks } = chartHighlights(currentPlot, placed);
    if (marks) for (const mark of marks) rows += mark.count;
    return rows;
  });
  const loadSelectionCount = useCallback(
    (signal: AbortSignal) => {
      if (!source || !selectionCurrent || !selectionInputSQL) return;
      if (canCountMarks || cellCount?.boundary.length === 0 || exactCount !== null) {
        setSelectionError(null);
        return;
      }
      const local = countZoomedBins();
      if (local !== null) {
        setQueriedCount({ viz, source, regions, rows: local });
        setSelectionError(null);
        return;
      }
      const load = async () => {
        if (fullPlot?.kind === "line") {
          const count = await viz.linkCount(
            { parent: shape.id, plotId: fullPlot.plotId, relation: chartRows.selected, regions },
            signal
          );
          if (count !== undefined) return { count };
        }
        return viz.row(selectionCountSQL(selectionInputSQL, regions, cellCount?.boundary), signal, true);
      };
      return withResultView(load, source.id, editor, runRemoteQuery, () => !signal.aborted).then(
        (row) => {
          if (!signal.aborted) {
            const rows = (cellCount?.rows ?? 0) + row.count;
            setQueriedCount({ viz, source, regions, rows });
            setSelectionError(null);
          }
        },
        (error) => {
          if (!signal.aborted) setSelectionError(message(error));
        }
      );
    },
    [
      editor,
      runRemoteQuery,
      source,
      regions,
      selectionInputSQL,
      selectionCurrent,
      canCountMarks,
      cellCount,
      fullPlot,
      shape.id,
      chartRows.selected,
      viz,
      exactCount,
    ]
  );
  useChartRequest(visible, loadSelectionCount);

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
    const groupedId = drawingQueryId(editor, shape.id, "clustered");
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
      const result = await executeSQLShape(editor, data, id, text, controller.signal, {
        createMissingKnobs: false,
        chartSession: viz,
      });
      if (!result.success) throw new Error(result.error ?? "The grouped query failed.");
    } catch (error) {
      setSelectionError(message(error));
    }
  }

  const failure = sourceInfo.error ?? (source && error ? chartFailure(error) : null);
  const hasQueryDrafts = useValue(
    "chart source drafts",
    () => Boolean(visible && selectionCurrent && source?.id && hasChartQueryDrafts(editor, source.id)),
    [editor, visible, selectionCurrent, source?.id]
  );
  const canQuerySelection = visible && selectionCurrent && !drag.draft && !hasQueryDrafts;
  const queryHint = canQuerySelection
    ? "Create a query from selected rows"
    : hasQueryDrafts && selectionCurrent
      ? "Run the upstream query edits before querying the selection"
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
  const highlightRegions = previewKey || drag.draft ? placed : outlines;
  const highlightByOutline = pendingDrawings && (!provisional || provisional !== previous);
  const frame = previewKey ? null : (drag.frame ?? (highlightRegions === regions ? savedFrame : null));
  const highlights = useMemo(() => {
    if (!currentPlot) return;
    if (frame) {
      // Scatter painters consume plot-order membership directly.
      const { mask } = frame;
      if (currentPlot.kind === "scatter") return { marks: null, mask, outlines: undefined };
      const marks = new Set<(typeof currentPlot.marks)[number]>();
      for (let i = 0; i < mask.length; i++) if (mask[i]) marks.add(currentPlot.marks[i]);
      return { marks, outlines: undefined };
    }
    if (counted && !previewKey && highlightRegions === regions) return counted.highlights;
    return chartHighlights(currentPlot, highlightRegions, previewKey, highlightByOutline);
  }, [currentPlot, frame, highlightRegions, previewKey, highlightByOutline, counted, regions]);
  let plotMessage: string | null = null;
  if (currentPlot?.total === 0) plotMessage = "No rows returned.";
  else if (currentPlot && !currentPlot.valid) plotMessage = "No rows can be plotted with these axes and scales.";
  else if (zoomed && !needsDetail && currentPlot?.marks.length === 0) plotMessage = "No points in view.";
  function handlePlotAction() {
    if (plotCancelled) setPlotStatus(null);
    else if (refiningSince !== null) changeView(fullView);
    else cancelPlot();
  }
  const startTime = plotStatus && !plotCancelled ? plotStatus.startTime : refiningSince;
  const showProgress = useDelayedRunning(startTime);
  const plotControls = visible && (plotCancelled || showProgress) && (
    <div
      className="kavla-chart__plot-controls"
      onPointerDown={stopControlPointerDown}
      onKeyDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <span>
        <span role="status">
          {plotCancelled
            ? "Plot cancelled"
            : refiningSince !== null
              ? "Refining"
              : currentPlot
                ? "Updating"
                : "Plotting"}
        </span>
        {startTime !== null && (
          <>
            {" · "}
            <ElapsedTime key={startTime} startTime={startTime} />
          </>
        )}
      </span>
      <button
        type="button"
        className="kavla-scatter__button"
        title={plotCancelled ? "Plot again" : "Cancel plot"}
        aria-label={plotCancelled ? "Plot again" : "Cancel plot"}
        onClick={handlePlotAction}
      >
        {plotCancelled ? <Play size={16} aria-hidden /> : <Square size={16} aria-hidden />}
        <span className="kavla-control-label">{plotCancelled ? "Plot again" : "Stop"}</span>
      </button>
    </div>
  );
  const chartNotice =
    selectionError || saved.error || columnStatsError || (currentPlot?.valid ? failure?.message : null);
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
  // Only selection handles and debug marks need live, screen-sized dimensions.
  const liveZoom = visible && Boolean((focused && canMove) || debugBounds?.length);
  const zoomLevel = useValue("drawing zoom", () => (liveZoom ? editor.getZoomLevel() : 1), [editor, liveZoom]);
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
  const coordinateColumns = source?.schema.filter((column) => isCoordinateColumn(column.type)) ?? [];
  const canSwapAxes =
    canEditChart &&
    shape.props.x !== shape.props.y &&
    numericColumns.some((column) => column.name === shape.props.x) &&
    numericColumns.some((column) => column.name === shape.props.y);
  const rowDetails: string[] = [];
  if (currentPlot && zoomed) {
    rowDetails.push(`${currentPlot.approximate ? "≈" : ""}${currentPlot.inView?.toLocaleString() ?? "…"} in view`);
  }
  if (canSelect && (firstRegion || drag.draft)) {
    if (drag.draft && localCount === null) rowDetails.push(`${drag.action} selection…`);
    else if (!selectionCurrent && firstRegion) rowDetails.push("Selection out of date");
    else if (count === null) rowDetails.push("Counting…");
    else if (fullPlot && fullPlot.total > 0) {
      rowDetails.push(`${count.toLocaleString()} selected · ${selectionPercent(count, fullPlot.total)}`);
    }
  }
  const details = rowDetails.length ? ` (${rowDetails.join(", ")})` : "";
  const excluded = fullPlot?.excluded ?? 0;
  let rowTooltip = fullPlot && `${fullPlot.total.toLocaleString()} rows${details}`;
  if (fullPlot && excluded > 0) {
    const percent = rowPercent.format(excluded / fullPlot.total);
    rowTooltip += `, ${excluded.toLocaleString()} missing due to NULL or invalid coordinates (${percent})`;
  }
  const download = async (format: "svg" | "png") => {
    if (!currentPlot || provisional) return;
    setExporting(true);
    try {
      await exportNativeChart(
        currentPlot,
        width,
        height,
        displayed,
        source?.name ?? "chart",
        format,
        colors,
        hexPitch,
        liveMap && geometry ? () => ({ ...liveMap.capture(), geometry }) : undefined,
        { coverage, heightScale, opacity: mapOpacity }
      );
    } catch (error) {
      setSelectionError(message(error));
    } finally {
      setExporting(false);
    }
  };
  const updateProps = (props: Partial<ChartShape["props"]>) =>
    editor.updateShape<ChartShape>({ id: shape.id, type: "chart-shape", props });
  function chooseChartType(chartType: ChartKind) {
    if (chartType !== "map" || kind === "map") {
      return updateProps({
        chartType,
        ...(chartType === "bar" && kind !== "bar" ? { barAggregation: "none" } : {}),
      });
    }
    const suggested = mapCoordinates(coordinateColumns);
    updateProps({
      chartType,
      x: suggested.x ?? coordinateColumns.find((column) => column.name === shape.props.x)?.name ?? null,
      y: suggested.y ?? coordinateColumns.find((column) => column.name === shape.props.y)?.name ?? null,
    });
  }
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
      if (groupName && !drawingQueryId(editor, shape.id, "clustered")) createDrawingQuery(chartRows.clustered, false);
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
    const original = regions.find((r) => r.drawingId === focused.drawingId);
    const inverted =
      original?.version === 2 &&
      original.series.kind === "scatter" &&
      original.series.boxes &&
      original.series.xKind !== "category"
        ? {
            ...original,
            inverted: !original.inverted,
            series: { ...original.series, excludeBoxes: !original.series.excludeBoxes },
          }
        : bindDrawing({ ...focused, inverted: !focused.inverted });
    editor.markHistoryStoppingPoint("invert chart drawing");
    setChartArea(
      editor,
      shape.id,
      regions.map((r) => (r.drawingId === focused.drawingId ? inverted : r))
    );
    setQueriedCount(null);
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
    setQueriedCount(null);
    setFocusedId(null);
    setSelectionError(null);
    setMeta({ nativeLassoError: null, nativeLassoDrawing: null });
    editor.markHistoryStoppingPoint("chart drawing deleted");
  }
  // Anchor the choices to the same band that becomes the selected drawing on commit.
  const strokeWidth = canEditDrawing && focused?.strokeBand?.width;
  const toolbarDrawing = drag.adjustingWidth
    ? placed.find((area) => area.drawingId === focusedId)
    : (focused ?? slice?.choices[0].selection);
  const zoomDisabled = Boolean(slice || resizing || drag.draft);
  const bounds = toolbarDrawing && selectionBounds(toolbarDrawing.polygon);
  let drawingActionsPosition;
  if (bounds && geometry && bounds.right >= 0 && bounds.left <= 1 && bounds.bottom <= 1 && bounds.top >= 0) {
    const corner = geometry.fromAnalytical({ x: bounds.right, y: bounds.top });
    const left = geometry.fromAnalytical({ x: bounds.left, y: bounds.top }).x;
    const actionsHeight = (slice || groupDrawing ? (zoomEnabled ? 112 : 80) : 48) + (strokeWidth ? 31 : 0);
    drawingActionsPosition = {
      x: corner.x + 44 <= width ? corner.x + 12 : Math.max(2, left - 40),
      y: Math.max(14, Math.min(corner.y, height - actionsHeight)),
    };
  }
  const axes = geometry && currentPlot && (
    <ScatterAxes
      showAxes={!hexagons && !liveMap}
      geographic={Boolean(liveMap)}
      geometry={geometry}
      width={width}
      height={height}
      xLabel={currentPlot.x.field + (xLog ? " · log" : "")}
      yLabel={chartYLabel(currentPlot) + (yLog ? " · log" : "")}
      selections={outlines}
      debugBounds={debugBounds}
      previewId={hoveredSelection?.drawingId ?? (drag.creating ? drag.draft?.drawingId : undefined)}
      previewOutlines={highlights?.outlines}
      focusedId={focused?.drawingId}
      zoom={zoomLevel}
      xKind={currentPlot.xKind}
      categories={currentPlot.categories}
      handlersFor={canMove ? drag.handlersFor : undefined}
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
          !target.closest("[data-chart-drawing]") ||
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
        background: "white",
        boxSizing: "border-box",
        pointerEvents: "all",
      }}
    >
      {chartReference &&
        createPortal(
          <ChartReferencePreview
            name={chartTitle}
            relation={chartReference.relation}
            onGoTo={chartReference.onGoTo}
            data={queryWindow && mapOverview ? mapOverview.data : currentPlot}
            selections={projected}
            colors={colors}
            mapOpacity={mapOpacity}
            coverage={coverage}
            message={
              failure?.message ??
              saved.error ??
              plotMessage ??
              (plotCancelled ? "Plot cancelled" : !hasAxes ? "Choose axes on the source chart." : null)
            }
          />,
          chartReference.container
        )}
      <div className="kavla-scatter__header" style={{ height: headerHeight }}>
        <strong className="kavla-scatter__title" title={chartTitle}>
          {chartTitle}
        </strong>
        {currentPlot && plotControls}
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
          <div style={{ position: "relative", width, height, overflow: "hidden" }} aria-busy={busy || needsDetail}>
            {visible && mapData && mapData.valid > 0 && fallbackGeometry && (!failure || mapOverview) && (
              <Suspense fallback={null}>
                <GeographicMap
                  key={mapKey}
                  data={mapData}
                  fallbackGeometry={fallbackGeometry}
                  highlighted={highlights?.marks ?? null}
                  colors={colors}
                  legendHighlight={legendHighlight}
                  width={width}
                  height={height}
                  pixelRatio={zoomLevel}
                  pitch={hexPitch ?? savedCamera?.pitch ?? 0}
                  coverage={coverage}
                  heightScale={heightScale}
                  opacity={mapOpacity}
                  initialCamera={savedCamera}
                  interactive={mapInteractive && !settingsOpen && !slice && !resizing && !drag.draft}
                  onSurface={setSurface}
                  onWindow={setMapWindow}
                  onCamera={saveMapCamera}
                  onSelect={() => {
                    if (!editor.getSelectedShapeIds().includes(shape.id)) editor.select(shape.id);
                  }}
                />
              </Suspense>
            )}
            {kind === "map" && surface && currentPlot?.valid ? axes : null}
            {kind !== "map" && geometry && currentPlot && currentPlot.valid > 0 && (
              <LazyChartPlot
                editor={editor}
                shapeId={shape.id}
                data={currentPlot}
                geometry={geometry}
                width={width}
                height={height}
                renderer={renderer}
                colors={colors}
                legendHighlight={legendHighlight}
                highlighted={highlights?.marks ?? null}
                mask={highlights?.mask}
                previewing={previewKey !== null}
                visible={visible}
                editing={resizing || settingsOpen || pickerOpen || Boolean(slice || focused || drag.draft)}
                enableHover={!provisional && !settingsOpen && !slice && !resizing && !needsDetail && !drag.creating}
                rectangle={drag.rectangle}
                view={view}
                onZoom={zoomEnabled && !settingsOpen && !slice && !resizing ? changeView : undefined}
                draggingDrawing={Boolean(drag.draft)}
                avoid={focused?.inverted ? { left: 0, right: 1, bottom: 0, top: 1 } : bounds}
                plotOffset={{ x: 4, y: 4 + headerHeight }}
              >
                {axes}
              </LazyChartPlot>
            )}
            {focused && drawingActionsPosition && (
              <div
                role="group"
                aria-label="Drawing actions"
                className="kavla-chart__drawing-actions"
                style={{ left: drawingActionsPosition.x, top: drawingActionsPosition.y, opacity: previewKey ? 0.2 : 1 }}
                data-chart-drawing={focused.drawingId}
                onDoubleClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === "Escape") setFocusedId(null);
                }}
              >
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
                {strokeWidth && (
                  <svg
                    {...drag.widthHandlers(focused)}
                    className="kavla-scatter__button kavla-scatter__button--icon"
                    viewBox="0 0 24 24"
                  >
                    <title>
                      Stroke width · Drag right to widen, left to narrow. Click to widen or Shift-click to narrow.
                    </title>
                    {drag.adjustingWidth ? (
                      <text x={12} y={16} textAnchor="middle" fontSize={strokeWidth >= 100 ? 9 : 11}>
                        {strokeWidth}
                      </text>
                    ) : (
                      <MoveHorizontal x={4} y={4} size={16} aria-hidden />
                    )}
                  </svg>
                )}
                {groupDrawing && (
                  <DrawingLabel
                    key={groupDrawing.drawingId}
                    drawing={groupDrawing}
                    regions={regions}
                    toolbarX={drawingActionsPosition.x}
                    plotWidth={width}
                    initialValue={labelEditor?.drawingId === groupDrawing.drawingId ? labelEditor.initialValue : null}
                    setEditing={(open) =>
                      setLabelEditor(open ? { drawingId: groupDrawing.drawingId, initialValue: "" } : null)
                    }
                    save={nameDrawing}
                  />
                )}
                {zoomEnabled && fullPlot && (
                  <button
                    type="button"
                    className="kavla-scatter__button kavla-scatter__button--icon"
                    aria-label="Zoom to drawing"
                    title="Zoom to drawing"
                    onClick={() => {
                      const area = regions.find((r) => r.drawingId === focused.drawingId);
                      if (area) changeView(zoomToDrawing(area, fullPlot.kind === "line"));
                    }}
                  >
                    <ZoomIn size={14} aria-hidden />
                  </button>
                )}
              </div>
            )}
            {slicePrompt}
            {source && kind === "bar" && error instanceof TooManyBarsError ? (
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
                        disabled={!canEditChart}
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
              (error instanceof RepeatedBarKeysError || (!error && shape.props.x && !shape.props.y)) ? (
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
            ) : failure && !currentPlot?.valid ? (
              <BrokenChart editor={editor} failure={failure} footer={errorFooter} />
            ) : kind === "map" && !hasAxes ? (
              <div role="status" className="kavla-scatter__message">
                Choose numeric longitude and latitude columns in degrees.
              </div>
            ) : visible && source && !shape.props.x && !shape.props.y ? (
              <AutoChartSuggestion
                errorFooter={errorFooter}
                key={JSON.stringify([source.id, source.revision])}
                editor={editor}
                source={source}
                limit={shape.props.limit}
                onApply={updateProps}
              />
            ) : !currentPlot && plotControls ? (
              <div className="kavla-scatter__message">{plotControls}</div>
            ) : (
              plotMessage && (
                <div role="status" className="kavla-scatter__message">
                  {plotMessage}
                </div>
              )
            )}
          </div>
          {(controlsHeight > 0 || ((firstRegion || exploredId) && canSelect)) && (
            <div
              className={`kavla-scatter__footer${controlsHeight ? "" : " kavla-chart__compact-footer"}`}
              style={{ height: controlsHeight || undefined }}
              onPointerDown={stopControlPointerDown}
            >
              <div className="kavla-scatter__status">
                <span className="kavla-scatter__rows" title={rowTooltip ?? undefined}>
                  {currentPlot && (
                    <>
                      {provisional
                        ? failure
                          ? "Previous grid · "
                          : candidate
                            ? "Preview · "
                            : "Updating · "
                        : compact && currentPlot.approximate
                          ? "≈ "
                          : ""}
                      <b>{currentPlot.total.toLocaleString()}</b> rows
                      {details && (
                        <span className="kavla-scatter__selection" role="status">
                          {details}
                        </span>
                      )}
                    </>
                  )}
                </span>
                {!compact && currentPlot?.plan.mode === "hexagons" && currentPlot.valid > 0 && (
                  <span className="kavla-scatter__legend" title="Height and color show rows per hexagon">
                    <span>Rows / hex</span>
                    <span>1</span>
                    {maximum > 1 && (
                      <>
                        <span
                          className="kavla-scatter__ramp"
                          style={{ background: `linear-gradient(to right, ${hexColors.join(", ")})` }}
                        />
                        <span>{maximum.toLocaleString()}</span>
                      </>
                    )}
                  </span>
                )}
                {!compact && currentPlot?.plan.mode === "density" && (
                  <span
                    className="kavla-scatter__legend"
                    title={`Rows per bin, logarithmic ${shape.props.color ? "opacity" : "color"} scale from 1 to ${maximum.toLocaleString()}. ${shape.props.color ? "Colored strips show each group's share of the bin. A yellow tint previews the selection." : "Yellow bins preview the selection."} The selected row count is exact.`}
                  >
                    <span className="kavla-scatter__optional">
                      {currentPlot.approximate ? "≈ Rows / bin" : "Rows / bin"}
                    </span>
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
              {!compact && colorColumn && (
                <ChartColorLegend
                  key={colorColumn}
                  column={colorColumn}
                  colors={colors}
                  onHighlight={setLegendHighlight}
                  onColorChange={canEditChart ? changeGroupColor : undefined}
                />
              )}
              {zoomEnabled && (
                <button
                  type="button"
                  className="kavla-scatter__button kavla-chart__zoom-level"
                  title={
                    drag.rectangle
                      ? "Reset zoom to 100% · Drag to select · Right-drag to pan"
                      : "Reset zoom to 100% · Right-drag to pan"
                  }
                  aria-label={`Chart zoom ${zoomLabel}, reset to 100%`}
                  disabled={zoomDisabled}
                  onKeyDown={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onClick={() => zoomed && changeView(fullView)}
                >
                  {zoomLabel}
                </button>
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
                ["map", Earth],
              ] as const
            ).map(([type, Icon]) => (
              <button
                key={type}
                type="button"
                className={`${SQL_RESULT_BUTTON_CLASS} bg-white`}
                title={`${type[0].toUpperCase() + type.slice(1)} chart`}
                aria-label={`${type[0].toUpperCase() + type.slice(1)} chart`}
                aria-pressed={kind === type}
                onClick={() => chooseChartType(type)}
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
              disabled={!canQuerySelection}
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
        onKeyDownCapture={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (event.key === "Escape" && !pickerOpen) {
            event.preventDefault();
            event.stopPropagation();
            editor.getContainer().focus({ preventScroll: true });
            return;
          }
          if (event.key !== "Tab") return;
          event.preventDefault();
          event.stopPropagation();
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
          if (!buttons.length) return;
          // A portaled dropdown holds focus on a row, so navigate from its trigger.
          const current = buttons.findIndex(
            (button) => button === event.target || button.getAttribute("aria-expanded") === "true"
          );
          const next = event.shiftKey ? (buttons[current - 1] ?? buttons.at(-1)) : (buttons[current + 1] ?? buttons[0]);
          next?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => event.stopPropagation()}
        onKeyUp={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {(["x", "y", "color", "swap"] as const).map((field) => {
          if (barAggregation === "count" && (field === "y" || field === "swap")) return null;
          if (field === "swap") {
            return (
              <button
                key={field}
                type="button"
                className="kavla-scatter__button kavla-scatter__button--icon kavla-chart__swap mt-4"
                aria-label="Swap X and Y axes"
                title="Swap X and Y axes"
                disabled={!canSwapAxes}
                onClick={() => {
                  editor.markHistoryStoppingPoint("swap chart axes");
                  updateProps({ x: shape.props.y, y: shape.props.x });
                }}
              >
                <ArrowLeftRight size={16} aria-hidden />
              </button>
            );
          }
          if (hexagons && field === "color") return null;
          const coordinate = kind === "map" && field !== "color";
          const columns = coordinate ? coordinateColumns : field === "y" ? numericColumns : (source?.schema ?? []);
          const options = columns.map(({ name, type }) => ({
            value: name,
            label: name,
            type,
            menuLabel: columnLabels?.get(name),
          }));
          return (
            <ChartSelect
              key={field}
              id={`${pickerId}-${field}`}
              chart={shape}
              source={source}
              pickerOpen={pickerOpen}
              title={
                coordinate
                  ? field === "x"
                    ? "Longitude"
                    : "Latitude"
                  : field === "color"
                    ? "Color"
                    : `${field.toUpperCase()}-Axis`
              }
              value={shape.props[field]}
              options={field === "color" ? [{ value: null, label: "None" }, ...options] : options}
              onSelect={(value) => updateProps({ [field]: value })}
              placeholder={
                source === undefined ? "No source" : field === "color" ? "None" : `Choose ${field.toUpperCase()} column`
              }
              disabled={!source?.schema.length}
            />
          );
        })}
        {kind === "map" && (
          <ChartSelect<ChartShape["props"]["mapLayer"]>
            id={`${pickerId}-layer`}
            chart={shape}
            source={source}
            pickerOpen={pickerOpen}
            title="Layer"
            value={shape.props.mapLayer}
            options={[
              { value: "hexagons", label: "3D hexagons" },
              { value: "points", label: "Points" },
            ]}
            onSelect={(mapLayer) => updateProps({ mapLayer })}
          />
        )}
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
      <div ref={setErrorFooter} />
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
            {kind === "map" && (
              <fieldset
                className="kavla-map__settings"
                disabled={!canEditChart}
                aria-label="Map settings"
                onPointerDown={startMapSliderEdit}
                onKeyDown={(event) => {
                  if (!event.repeat && event.key !== "Tab") startMapSliderEdit(event);
                }}
              >
                {hexPitch !== undefined && (
                  <HexControls
                    radiusMeters={displayedRadius}
                    autoRadius={autoRadius}
                    coverage={coverage}
                    heightScale={heightScale}
                    pitch={hexPitch}
                    onRadiusChange={(meters) => changeHexRadius(meters, autoRadius)}
                    onAutoRadiusChange={(enabled) => changeHexRadius(radiusMeters, enabled)}
                    onChange={setMeta}
                  />
                )}
                <label title="Change the opacity of the data layer, leaving the basemap visible.">
                  <span>
                    Opacity <b>{Math.round(mapOpacity * 100)}%</b>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={Math.round(mapOpacity * 100)}
                    aria-label="Layer opacity"
                    aria-valuetext={`${Math.round(mapOpacity * 100)}%`}
                    onChange={(event) => setMeta({ mapOpacity: event.currentTarget.valueAsNumber / 100 })}
                  />
                </label>
              </fieldset>
            )}
            {kind !== "map" && !yLog && (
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
            <label className="flex items-center gap-2 font-bold cursor-pointer select-none" title={liveSelectionHint}>
              <input
                type="checkbox"
                className="h-4 w-4 cursor-pointer accent-black"
                aria-description={liveSelectionHint}
                checked={liveSelection}
                disabled={!canEditChart}
                onChange={(event) => {
                  editor.markHistoryStoppingPoint("toggle live chart selection");
                  setMeta({ nativeLiveSelection: event.currentTarget.checked });
                }}
              />
              Live
            </label>
            {kind !== "map" && !shape.props.x && !shape.props.y && numericColumns.length > 0 && (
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
                disabled={
                  !currentPlot || (kind === "map" && !surface) || provisional !== undefined || needsDetail || exporting
                }
                onClick={() => void download("png")}
              >
                Export PNG
              </button>
              <button
                className="kavla-scatter__button"
                disabled={
                  !currentPlot || (kind === "map" && !surface) || provisional !== undefined || needsDetail || exporting
                }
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

function ChartColorLegend({
  column,
  colors,
  onHighlight,
  onColorChange,
}: {
  column: string;
  colors: GroupColors;
  onHighlight: (highlight?: LegendHighlight) => void;
  onColorChange?: (group: ColorGroup, color: string | null) => void;
}) {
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
        {[...colors].map(([group, color]) => (
          <LegendColorPicker
            key={JSON.stringify(group) ?? "other"}
            label={groupLabel(group)}
            color={color}
            onHighlight={(active) => onHighlight(active ? { group } : undefined)}
            onChange={onColorChange && ((next) => onColorChange(group, next))}
          />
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
