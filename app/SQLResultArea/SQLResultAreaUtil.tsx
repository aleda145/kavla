import { pythonWithoutTable } from "../Python/types";
import { queryFirstPages } from "../client/localServer/queryFirstPage";
import { backendRevision, backendRequest } from "../client/backendCompute";
import {
  HTMLContainer,
  Rectangle2d,
  ShapeUtil,
  TLResizeInfo,
  getDefaultColorTheme,
  resizeBox,
  TLShapeId,
  TldrawUiDialogBody,
  TldrawUiDialogCloseButton,
  TldrawUiDialogHeader,
  TldrawUiDialogTitle,
  useDialogs,
  useToasts,
  useValue,
} from "tldraw";
import { SQLResultTableProps } from "./sql-result-table-props";
import { SQLResultTableMigrations } from "./sql-result-table-migrations";
import { SQLResultTableShape } from "./sql-result-table-types";
import { useMemo, useRef, useEffect, useState, useCallback } from "react";
import { isSQLShape, isPythonShape, isQueryNode, resultLanguage, type QueryNodeShape } from "../QueryNode/types";
import { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import { useTable } from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import throttle from "lodash.throttle";
import { useTldrawScrollArea } from "../DataSource/useTldrawScrollArea";
import { type TableDownloadFormat } from "../util/downloadTable";
import { formatSQLResultCellValue, SQLResultAreaBody, type SQLResultFocusedCell } from "./SQLResultAreaBody";
import { SQLResultAreaActionBar } from "./SQLResultAreaActionBar";
import { SQLResultAreaFooter } from "./SQLResultAreaFooter";
import { SQLResultAreaHeader } from "./SQLResultAreaHeader";
import { useData } from "../client/useLocalServer";
import { MissingQueryResultError } from "../client/localServer/types";
import { SQL_RESULT_TABLE_FEATURES, type SQLResultRow } from "./sql-result-table-features";
import { getRestoredRemoteQueryMetadata, restoreRemoteQueryView } from "../SQLTextArea/restoreRemoteQueryView";
import { getBriefErrorMessage } from "../util/error-message";
import { confirmLargeTableDownload, estimateTableDownloadBytesFromRows } from "../util/largeTableDownload";
import { requestSQLShapeRun } from "../SQLTextArea/sqlShapeRun";
import { getSQLResultSort, toggleSQLResultSort, type SQLResultSort } from "./sql-result-sorting";
import { SQL_RESULT_BUTTON_CLASS } from "./sql-result-area-styles";
import "./CopyResultDialog.css";

const TABLE_ROW_HEIGHT = 35;
const TABLE_PAGE_SIZE = 1000;
const CLIPBOARD_ROW_LIMIT = 1000;
const LARGE_CLIPBOARD_ROW_LIMIT = 100_000;

function CopyResultDialog({
  rowCount,
  onCopy,
  onDownload,
  onClose,
}: {
  rowCount: number;
  onCopy: (limit?: number) => Promise<void>;
  onDownload: () => Promise<void>;
  onClose: () => void;
}) {
  const [confirmLargeCopy, setConfirmLargeCopy] = useState(false);

  const copy = (limit?: number) => {
    onClose();
    void onCopy(limit);
  };

  return (
    <div className="kavla-copy-result-dialog">
      <TldrawUiDialogHeader>
        <TldrawUiDialogTitle>{confirmLargeCopy ? "Copy this many rows?" : "Copy to clipboard"}</TldrawUiDialogTitle>
        <TldrawUiDialogCloseButton />
      </TldrawUiDialogHeader>
      <TldrawUiDialogBody>
        <p style={{ margin: "0 0 16px" }}>
          {confirmLargeCopy
            ? `Copying ${rowCount.toLocaleString()} rows to your clipboard could crash your computer. Are you sure? Download the result as a file instead!`
            : "This is a lot of rows. How many do you want to load in your clipboard?"}
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
          {confirmLargeCopy ? (
            <>
              <button className={SQL_RESULT_BUTTON_CLASS} onClick={() => copy()}>
                Copy all {rowCount.toLocaleString()} rows anyway
              </button>
              <button
                autoFocus
                className={SQL_RESULT_BUTTON_CLASS}
                style={{ backgroundColor: "#dcfce7" }}
                onClick={() => {
                  onClose();
                  void onDownload();
                }}
              >
                Download CSV instead
              </button>
            </>
          ) : (
            <>
              <button autoFocus className={SQL_RESULT_BUTTON_CLASS} onClick={() => copy(CLIPBOARD_ROW_LIMIT)}>
                Just 1000 rows
              </button>
              <button
                className={SQL_RESULT_BUTTON_CLASS}
                style={{ backgroundColor: "#dcfce7" }}
                onClick={() => {
                  if (rowCount > LARGE_CLIPBOARD_ROW_LIMIT) {
                    setConfirmLargeCopy(true);
                  } else {
                    copy();
                  }
                }}
              >
                Load all {rowCount.toLocaleString()} rows
              </button>
            </>
          )}
        </div>
      </TldrawUiDialogBody>
    </div>
  );
}

function escapeClipboardCell(value: unknown): string {
  const text =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value, (_key, nested) => (typeof nested === "bigint" ? nested.toString() : nested))
        : String(value);
  return /[\t\r\n"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function startPreparedDownload(download: { downloadUrl: string; fileName: string }): void {
  const anchor = document.createElement("a");
  anchor.href = download.downloadUrl;
  anchor.download = download.fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export class SQLResultTableUtil extends ShapeUtil<SQLResultTableShape> {
  static override type = "sql-result-table" as const;
  static override props = SQLResultTableProps;
  static override migrations = SQLResultTableMigrations;

  getDefaultProps(): SQLResultTableShape["props"] {
    return {
      sourceShapeId: null,
      w: 400,
      h: 300,
      isManuallyResized: false,
      columnSizing: {},
    };
  }

  getGeometry(shape: SQLResultTableShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  component(shape: SQLResultTableShape) {
    const theme = getDefaultColorTheme({
      isDarkMode: this.editor.user.getIsDarkMode(),
    });
    const { sourceShapeId, scrollTop, scrollLeft, columnSizing } = shape.props;
    const { addToast } = useToasts();
    const { addDialog } = useDialogs();
    const { getQueryResultPage, prepareQueryResultDownload, runRemoteQuery } = useData();
    const [isCopied, setIsCopied] = useState(false);
    const [isSorting, setIsSorting] = useState(false);
    const sortInFlight = useRef(false);

    const sourceShape = useValue(
      "source shape",
      () => {
        const source = sourceShapeId ? this.editor.getShape(sourceShapeId as TLShapeId) : undefined;
        return isQueryNode(source) ? source : undefined;
      },
      [sourceShapeId]
    );

    // Sort only this table's view. The published DataFrame remains unchanged.
    const pythonSort = useMemo<SQLResultSort | null>(() => {
      const sort = shape.meta.pythonSort;
      if (!sourceShape || resultLanguage(sourceShape) !== "python" || !sort || typeof sort !== "object") return null;
      if (
        !("columnName" in sort) ||
        typeof sort.columnName !== "string" ||
        !("direction" in sort) ||
        (sort.direction !== "desc" && sort.direction !== "asc")
      )
        return null;
      if (!sourceShape.props.outputSchema?.some((col) => col.name === sort.columnName)) return null;
      return { columnName: sort.columnName, direction: sort.direction };
    }, [shape.meta.pythonSort, sourceShape?.props.outputSchema, sourceShape?.props.lastRunStats]);
    const orderBy =
      pythonSort && sourceShape?.props.outputSchema
        ? (sourceShape.props.outputSchema.findIndex((col) => col.name === pythonSort.columnName) + 1) *
          (pythonSort.direction === "desc" ? -1 : 1)
        : undefined;

    const firstPage = useValue(
      "query first page",
      () => (sourceShapeId ? queryFirstPages.get().get(sourceShapeId) : undefined),
      [sourceShapeId]
    );
    const serverRevision = useValue("backend revision", () => backendRevision.get(), []);
    const scrollArea = useTldrawScrollArea();
    const parentRef = useRef<HTMLDivElement>(null);

    const [pageData, setPageData] = useState<any[]>([]);
    const [columns, setColumns] = useState<any[]>([]);
    const [totalRows, setTotalRows] = useState<number>(0);
    const [pageIndex, setPageIndex] = useState(0);
    const [isLoadingData, setIsLoadingData] = useState(false);
    const [dataError, setDataError] = useState<string | null>(null);

    useEffect(() => {
      setPageIndex(0);
      if (parentRef.current) {
        parentRef.current.scrollTop = 0;
      }
    }, [
      sourceShape?.id,
      firstPage?.rows,
      sourceShape?.props.lastRunStats?.executionTime,
      sourceShape?.meta.nativeQueryRevision,
    ]);

    const fetchDataPage = useCallback(
      async (signal: AbortSignal) => {
        setDataError(null);
        setIsLoadingData(true);

        if (!sourceShape || pythonWithoutTable(sourceShape)) {
          if (sourceShape) setDataError("This Python node did not return a DataFrame.");
          setPageData([]);
          setColumns([]);
          setTotalRows(0);
          setIsLoadingData(false);
          return;
        }

        try {
          {
            const pageRequest = {
              shapeId: sourceShape.id,
              orderBy,
              offset: pageIndex * TABLE_PAGE_SIZE,
              limit: TABLE_PAGE_SIZE,
              signal,
            };
            let cached = firstPage;
            let page;
            if (cached && pageIndex === 0) {
              page = cached;
            } else {
              if (sourceShape.props.isRunning) return;
              try {
                page = await getQueryResultPage(pageRequest);
              } catch (error) {
                if (!(error instanceof MissingQueryResultError)) throw error;
                await restoreRemoteQueryView(this.editor, sourceShape, runRemoteQuery);
                if (signal.aborted) return;
                cached = queryFirstPages.get().get(sourceShape.id);
                page = cached && pageIndex === 0 ? cached : await getQueryResultPage(pageRequest);
              }
            }
            if (signal.aborted) return;
            const restoredMetadata = getRestoredRemoteQueryMetadata(sourceShape.id);
            const outputSchema = cached?.schema ?? restoredMetadata?.schema ?? sourceShape.props.outputSchema ?? [];
            setColumns(
              outputSchema.map((column) => ({
                id: column.name,
                accessorKey: column.name,
                accessorFn: (row: SQLResultRow) => row[column.name],
                header: column.name,
                meta: { type: column.type },
                cell: (info: any) => String(formatSQLResultCellValue(info.getValue(), column.type) ?? ""),
              }))
            );
            setPageData(page.rows);
            setTotalRows(
              cached
                ? (cached.total ?? cached.rows.length)
                : (restoredMetadata?.rowCount ?? sourceShape.props.lastRunStats?.rowCount ?? 0)
            );
            return;
          }
        } catch (e: any) {
          if (signal.aborted) return;
          if (e instanceof MissingQueryResultError) {
            setPageData([]);
          } else {
            console.error("Failed to fetch result data", e);
          }
          const errorMessage = getBriefErrorMessage(e, "Could not load this result.");
          setDataError(errorMessage);
        } finally {
          if (!signal.aborted) setIsLoadingData(false);
        }
      },
      [
        firstPage,
        sourceShape?.props.isRunning,
        sourceShape?.props.name,
        sourceShape?.props.outputSchema,
        sourceShape?.props.lastRunStats?.rowCount,
        sourceShape?.props.lastRunStats?.runnerName,
        sourceShape?.id,
        pageIndex,
        orderBy,
        serverRevision,
        getQueryResultPage,
        runRemoteQuery,
      ]
    );

    useEffect(() => {
      const controller = new AbortController();
      void fetchDataPage(controller.signal);
      return () => controller.abort();
    }, [fetchDataPage, sourceShape?.props.lastRunStats]);

    const data = pageData;
    const pageCount = Math.max(1, Math.ceil(totalRows / TABLE_PAGE_SIZE));
    const pageStartRow = totalRows === 0 ? 0 : pageIndex * TABLE_PAGE_SIZE + 1;
    const pageEndRow = Math.min(totalRows, (pageIndex + 1) * TABLE_PAGE_SIZE);

    useEffect(() => {
      if (parentRef.current) {
        parentRef.current.scrollTop = 0;
      }
    }, [pageIndex]);

    const [focusedCell, setFocusedCell] = useState<SQLResultFocusedCell | null>(null);

    const columnNames = useMemo(() => columns.map((column) => String(column.accessorKey)), [columns]);
    const sorting = useMemo(
      () => (isSQLShape(sourceShape) ? getSQLResultSort(sourceShape.props.text, columnNames) : pythonSort),
      [sourceShape?.props.language, sourceShape?.props.text, columnNames, pythonSort]
    );

    const handleSortColumn = async (columnName: string) => {
      if (!sourceShapeId || sortInFlight.current) return;
      const upstream = this.editor.getShape<QueryNodeShape>(sourceShapeId as TLShapeId);
      if (
        !upstream ||
        upstream.props.isRunning ||
        upstream.props.isDirty ||
        upstream.props.stale ||
        upstream.props.error
      )
        return;
      if (isPythonShape(upstream)) {
        const direction =
          pythonSort?.columnName !== columnName ? "desc" : pythonSort.direction === "desc" ? "asc" : null;
        this.editor.updateShape({
          id: shape.id,
          type: shape.type,
          meta: { pythonSort: direction ? { columnName, direction } : null },
        });
        setFocusedCell(null);
        setPageIndex(0);
        if (parentRef.current) parentRef.current.scrollTop = 0;
        return;
      }

      sortInFlight.current = true;
      setIsSorting(true);
      setFocusedCell(null);
      try {
        const sqlText = toggleSQLResultSort(upstream.props.text, columnName, columnNames);
        this.editor.updateShape<SQLTextAreaShape>({
          id: upstream.id,
          type: "query-node",
          props: { text: sqlText, isDirty: true },
        });
        const result = await requestSQLShapeRun(upstream.id, sqlText);
        if (!result.success) throw new Error(result.error || "Could not sort this result.");
        setPageIndex(0);
        if (parentRef.current) parentRef.current.scrollTop = 0;
      } catch (error) {
        addToast({
          title: "Sorting failed",
          description: getBriefErrorMessage(error, "Could not sort this result."),
          severity: "error",
        });
      } finally {
        sortInFlight.current = false;
        setIsSorting(false);
      }
    };

    const SIDEBAR_WIDTH = 90;
    const SCROLLBAR_WIDTH = 16;
    const BORDER_WIDTHS = 8;
    const availableTableWidth = Math.max(0, shape.props.w - SIDEBAR_WIDTH - BORDER_WIDTHS - SCROLLBAR_WIDTH);

    const explicitlySizedWidth = useMemo(
      () =>
        columns.reduce((acc, col) => {
          const colId = (col as any).accessorKey || (col as any).header;
          return acc + (columnSizing?.[colId] || 0);
        }, 0),
      [columns, columnSizing]
    );

    const unresizedColumns = useMemo(
      () =>
        columns.filter((col) => {
          const colId = (col as any).accessorKey || (col as any).header;
          return !columnSizing?.[colId];
        }),
      [columns, columnSizing]
    );

    const tableColumns = useMemo(() => {
      if (unresizedColumns.length === 0) {
        return columns;
      }

      const CHAR_WIDTH_ESTIMATE = 8;
      const PADDING_AND_ICON_WIDTH = 42;
      const MAX_BASE_WIDTH = 150;
      const MAX_AUTO_WIDTH = 400;
      const ABSOLUTE_MIN_WIDTH = 50;

      const idealBaseWidths: Record<string, number> = {};
      const trueMaxContentWidths: Record<string, number> = {};
      let sumBaseWidths = 0;

      unresizedColumns.forEach((col) => {
        const colId = (col as any).accessorKey || (col as any).header;
        let maxLen = String(colId).length;

        const rowsToScan = Math.min(data.length, 500);
        for (let i = 0; i < rowsToScan; i++) {
          const val = data[i][colId];
          const len = val === null || val === undefined ? 4 /* "null" */ : String(val).length;
          if (len > maxLen) {
            maxLen = len;
          }
        }

        const calculatedWidth = maxLen * CHAR_WIDTH_ESTIMATE + PADDING_AND_ICON_WIDTH;

        // Keep the initial table compact, but remember enough width to fit the
        // sampled content if the shape has room.
        idealBaseWidths[colId] = Math.max(ABSOLUTE_MIN_WIDTH, Math.min(MAX_BASE_WIDTH, calculatedWidth));
        trueMaxContentWidths[colId] = Math.max(idealBaseWidths[colId], Math.min(MAX_AUTO_WIDTH, calculatedWidth));

        sumBaseWidths += idealBaseWidths[colId];
      });

      const finalWidths: Record<string, number> = { ...idealBaseWidths };
      const totalRequiredBaseWidth = sumBaseWidths + explicitlySizedWidth;

      let remainingToAllocate = Math.max(0, availableTableWidth - totalRequiredBaseWidth);

      // Fill sampled content widths before distributing any remaining space.
      let columnsNeedingWidth = unresizedColumns.filter((col) => {
        const colId = (col as any).accessorKey || (col as any).header;
        return finalWidths[colId] < trueMaxContentWidths[colId];
      });

      while (remainingToAllocate > 0 && columnsNeedingWidth.length > 0) {
        const share = remainingToAllocate / columnsNeedingWidth.length;
        let widthAddedThisRound = false;

        for (const col of columnsNeedingWidth) {
          if (remainingToAllocate <= 0) break;

          const colId = (col as any).accessorKey || (col as any).header;
          const current = finalWidths[colId];
          const max = trueMaxContentWidths[colId];
          const deficit = max - current;

          const amountToAdd = Math.min(share, deficit, remainingToAllocate);
          if (amountToAdd > 0) {
            finalWidths[colId] += amountToAdd;
            remainingToAllocate -= amountToAdd;
            widthAddedThisRound = true;
          }
        }

        if (!widthAddedThisRound) break;

        columnsNeedingWidth = columnsNeedingWidth.filter((col) => {
          const colId = (col as any).accessorKey || (col as any).header;
          return finalWidths[colId] < trueMaxContentWidths[colId];
        });
      }

      if (remainingToAllocate > 1) {
        const extraShare = remainingToAllocate / unresizedColumns.length;
        unresizedColumns.forEach((col) => {
          const colId = (col as any).accessorKey || (col as any).header;
          finalWidths[colId] += extraShare;
        });
      }

      return columns.map((col) => {
        const colId = (col as any).accessorKey || (col as any).header;
        if (columnSizing?.[colId]) {
          return col;
        }

        const finalSize = finalWidths[colId];

        return {
          ...(col as any),
          size: finalSize,
          minSize: ABSOLUTE_MIN_WIDTH,
          maxSize: Math.max(800, finalSize),
        };
      });
    }, [columns, data, availableTableWidth, explicitlySizedWidth, columnSizing, unresizedColumns, shape.props.w]);

    const table = useTable<typeof SQL_RESULT_TABLE_FEATURES, SQLResultRow>({
      features: SQL_RESULT_TABLE_FEATURES,
      data,
      columns: tableColumns,
      enableColumnResizing: true,
      columnResizeMode: "onChange",
      defaultColumn: {
        size: 150,
        minSize: 50,
        maxSize: 800,
      },
      onColumnSizingChange: (updater) => {
        const next = typeof updater === "function" ? updater(shape.props.columnSizing ?? {}) : updater;
        this.editor.updateShape({
          id: shape.id,
          type: "sql-result-table",
          props: { columnSizing: next },
        });
      },
      state: {
        columnSizing: columnSizing ?? {},
      },
    });

    const setParentRef = useCallback(
      (node: HTMLDivElement | null) => {
        parentRef.current = node;
        scrollArea.ref(node);
      },
      [scrollArea.ref]
    );

    const rowVirtualizer = useVirtualizer({
      count: table.getRowModel().rows.length,
      getScrollElement: () => parentRef.current,
      estimateSize: () => TABLE_ROW_HEIGHT,
      overscan: 5,
    });

    const columnVirtualizer = useVirtualizer({
      count: table.getVisibleLeafColumns().length,
      getScrollElement: () => parentRef.current,
      estimateSize: (index) => table.getVisibleLeafColumns()[index].getSize(),
      horizontal: true,
      overscan: 3,
    });

    const isScrolling = useRef(false);
    const isRemoteUpdate = useRef(false);
    const scrollTimeout = useRef<any>(null);

    const onScroll = useMemo(
      () =>
        throttle((scroll: { scrollTop: number; scrollLeft: number }) => {
          if (isRemoteUpdate.current) {
            isRemoteUpdate.current = false;
            return;
          }

          if (isScrolling.current === false) {
            setFocusedCell(null);
          }

          setFocusedCell(null);

          isScrolling.current = true;
          if (scrollTimeout.current) clearTimeout(scrollTimeout.current);
          scrollTimeout.current = setTimeout(() => {
            isScrolling.current = false;
          }, 150);

          this.editor.updateShape({
            id: shape.id,
            type: "sql-result-table",
            props: { scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft },
          });
        }, 30),
      [shape.id]
    );

    useEffect(() => {
      if (parentRef.current && !isScrolling.current) {
        // Ignore the scroll event caused by applying another client's position.
        isRemoteUpdate.current = true;

        if (typeof scrollTop === "number" && Math.abs(parentRef.current.scrollTop - scrollTop) > 5) {
          parentRef.current.scrollTop = scrollTop;
        }
        if (typeof scrollLeft === "number" && Math.abs(parentRef.current.scrollLeft - scrollLeft) > 5) {
          parentRef.current.scrollLeft = scrollLeft;
        }

        // Reset even when assigning the same value produces no scroll event.
        setTimeout(() => {
          isRemoteUpdate.current = false;
        }, 50);
      }
    }, [scrollTop, scrollLeft, rowVirtualizer.getTotalSize(), columnVirtualizer.getTotalSize()]);

    const copyTSV = async (limit?: number) => {
      if (!sourceShape) return;
      try {
        const loadText = async () => {
          if (limit !== undefined) {
            const page = await getQueryResultPage({ shapeId: sourceShape.id, offset: 0, limit, orderBy });
            const schema =
              getRestoredRemoteQueryMetadata(sourceShape.id)?.schema ?? sourceShape.props.outputSchema ?? [];
            const header = schema.map((column) => escapeClipboardCell(column.name)).join("\t");
            const rows = page.rows.map((row) =>
              schema
                .map((column) => escapeClipboardCell(formatSQLResultCellValue(row[column.name], column.type)))
                .join("\t")
            );
            return [header, ...rows].join("\n") + "\n";
          }

          const download = await prepareQueryResultDownload({
            orderBy,
            shapeId: sourceShape.id,
            format: "tsv",
            fileName: sourceShape.props.name,
          });
          const response = await backendRequest(download.downloadUrl);
          return response.text();
        };
        let text;
        try {
          text = await loadText();
        } catch (error) {
          if (!(error instanceof MissingQueryResultError)) throw error;
          await restoreRemoteQueryView(this.editor, sourceShape, runRemoteQuery);
          text = await loadText();
        }
        await navigator.clipboard.writeText(text);
        setIsCopied(true);
        setTimeout(() => setIsCopied(false), 2000);
      } catch (error) {
        addToast({
          title: "Copy failed",
          description: error instanceof Error ? error.message : String(error),
          severity: "error",
        });
      }
    };

    const handleCopyTSV = () => {
      if (!sourceShape) return;
      const rowCount =
        getRestoredRemoteQueryMetadata(sourceShape.id)?.rowCount ??
        sourceShape.props.lastRunStats?.rowCount ??
        totalRows;
      if (rowCount > CLIPBOARD_ROW_LIMIT) {
        addDialog({
          id: `copy-result-${shape.id}`,
          component: ({ onClose }) => (
            <CopyResultDialog
              rowCount={rowCount}
              onCopy={copyTSV}
              onDownload={() => handleDownload("csv")}
              onClose={onClose}
            />
          ),
        });
        return;
      }
      void copyTSV();
    };

    const handleDownload = async (format: TableDownloadFormat) => {
      const outputBaseName = sourceShape?.props.name || "result";

      if (!sourceShape) return;

      const columnNames = columns.map((column: any) => column.accessorKey || column.header).filter(Boolean);
      const estimatedBytes = estimateTableDownloadBytesFromRows(pageData, columnNames, totalRows);
      if (!confirmLargeTableDownload({ bytes: estimatedBytes, format, subject: "This result" })) {
        return;
      }

      {
        const prepareDownload = () =>
          prepareQueryResultDownload({
            orderBy,
            shapeId: sourceShape.id,
            format,
            fileName: outputBaseName,
          });

        try {
          let download;
          try {
            download = await prepareDownload();
          } catch (error) {
            if (!(error instanceof MissingQueryResultError)) throw error;
            await restoreRemoteQueryView(this.editor, sourceShape, runRemoteQuery);
            download = await prepareDownload();
          }
          startPreparedDownload(download);
        } catch (error) {
          console.error(`${format === "parquet" ? "Parquet" : format.toUpperCase()} download failed`, error);
          addToast({
            title: "Download failed",
            description: error instanceof Error ? error.message : String(error),
            severity: "error",
          });
        }
        return;
      }
    };

    const virtualRows = rowVirtualizer.getVirtualItems();
    const virtualColumns = columnVirtualizer.getVirtualItems();

    let virtualPaddingLeft: number | undefined;
    let virtualPaddingRight: number | undefined;

    if (columnVirtualizer && virtualColumns.length) {
      virtualPaddingLeft = virtualColumns[0]?.start ?? 0;
      virtualPaddingRight = columnVirtualizer.getTotalSize() - (virtualColumns[virtualColumns.length - 1]?.end ?? 0);
    }

    const dataErrorMessage = dataError;

    return (
      <HTMLContainer
        id={shape.id}
        onWheel={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
        style={{
          border: "4px solid #000",
          borderRadius: 12,
          display: "flex",
          flexDirection: "column", // Column layout mostly
          pointerEvents: "all",
          padding: 0,
          backgroundColor: "#fff",
          color: theme.black.solid,
          height: "100%",
          boxSizing: "border-box",
          overflow: "hidden",
          fontFamily: "Inter, sans-serif",
        }}
      >
        <SQLResultAreaHeader sourceId={sourceShape?.id} resultName={sourceShape?.props.name || "Result"}>
          {sourceShape?.props.lastRunStats && (sourceShape.props.stale || sourceShape.props.isDirty) && (
            <span
              className="shrink-0 text-xs font-bold text-amber-800"
              title="Rerun the source node to refresh this table"
            >
              Previous result
            </span>
          )}
        </SQLResultAreaHeader>

        <div style={{ display: "flex", flex: 1, flexDirection: "row", minHeight: 0 }}>
          <SQLResultAreaBody
            boundaryKey={`${shape.id}:${sourceShape?.props.lastRunStats?.rowCount ?? "no-run"}:${sourceShape?.props.lastRunStats?.executionTime ?? "no-time"}:local`}
            columnTotalSize={columnVirtualizer.getTotalSize()}
            data={data}
            dataErrorMessage={dataErrorMessage}
            focusedCell={focusedCell}
            isLoadingData={isLoadingData}
            isQueryDirty={Boolean(sourceShape?.props.isDirty || sourceShape?.props.stale)}
            isSortingDisabled={
              !sourceShape ||
              sourceShape.props.stale ||
              isSorting ||
              sourceShape.props.isRunning ||
              sourceShape.props.isDirty ||
              !!sourceShape.props.error
            }
            sorting={sorting}
            onSortColumn={handleSortColumn}
            rowTotalSize={rowVirtualizer.getTotalSize()}
            scrollArea={scrollArea}
            table={table}
            virtualColumns={virtualColumns}
            virtualPaddingLeft={virtualPaddingLeft}
            virtualPaddingRight={virtualPaddingRight}
            virtualRows={virtualRows}
            onFocusedCellChange={setFocusedCell}
            onScroll={onScroll}
            setScrollContainerRef={setParentRef}
          />

          <SQLResultAreaActionBar
            isCopied={isCopied}
            isDisabled={firstPage?.total === null}
            onCopy={handleCopyTSV}
            onDownload={handleDownload}
          />
        </div>
        <SQLResultAreaFooter
          isLoading={isLoadingData}
          pageCount={pageCount}
          pageEndRow={pageEndRow}
          pageIndex={pageIndex}
          pageSize={TABLE_PAGE_SIZE}
          pageStartRow={pageStartRow}
          totalRows={totalRows}
          counting={firstPage?.total === null}
          onNextPage={() => setPageIndex((page) => Math.min(pageCount - 1, page + 1))}
          onPreviousPage={() => setPageIndex((page) => Math.max(0, page - 1))}
        />
      </HTMLContainer>
    );
  }

  indicator(shape: SQLResultTableShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={12} ry={12} />;
  }

  override onResize(shape: SQLResultTableShape, info: TLResizeInfo<SQLResultTableShape>) {
    const resized = resizeBox(shape, info);
    return {
      ...resized,
      props: {
        ...resized.props,
        isManuallyResized: true,
      },
    };
  }
}
