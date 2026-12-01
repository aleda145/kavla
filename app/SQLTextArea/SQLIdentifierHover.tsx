import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useEditor, useValue, type TLShapeId } from "tldraw";
import { useData } from "../client/useLocalServer";
import type { DataSourceShape } from "../DataSource/data-source-types";
import { getRemoteSourceMetadata } from "../DataSource/remote-source-metadata";
import { getColumnTypeMutedColor } from "../util/column-colors";
import { ColumnHoverTooltip } from "./ColumnHoverTooltip";
import type { ColumnStats } from "../src/duckdb/column-stats-types";
import type { RemoteSourceInfo } from "./remote-column-stats";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import type { SQLHighlightTarget } from "./StaticSQLHighlighter";
import { buildRemoteSQLFromDag, walkSQLDag } from "./walkSQLDag";
import { usePopupPlacement } from "./usePopupPlacement";
import { SQLPopupHoverContext, useExclusivePopup } from "./useExclusivePopup";
import { describeKnob, findKnob } from "../Knob/knobReferences";
import { quoteIdentifier } from "../src/duckdb/sql";

export function SQLIdentifierHover({
  target,
  ownerShapeId,
  tableId,
  columns,
  children,
}: {
  target: SQLHighlightTarget;
  ownerShapeId: TLShapeId;
  tableId?: TLShapeId;
  columns?: { name: string; type: string }[];
  children: ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const parentPopup = useContext(SQLPopupHoverContext);
  const popup = useRef<HTMLDivElement>(null);
  const position = usePopupPlacement(anchor, popup, ownerShapeId);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(timer.current);
  const claimPopup = useExclusivePopup(
    Boolean(anchor),
    () => {
      clearTimeout(timer.current);
      setAnchor(null);
    },
    "identifier"
  );
  const open = (element: HTMLElement) => {
    cancelClose();
    if (claimPopup(element)) setAnchor(element);
  };
  const closeSoon = () => {
    cancelClose();
    timer.current = setTimeout(() => setAnchor(null), 600);
  };

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!anchor) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && popup.current?.contains(event.target)) return;
      setAnchor(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAnchor(null);
    };
    window.addEventListener("wheel", dismiss, true);
    window.addEventListener("resize", dismiss);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("wheel", dismiss, true);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", escape);
    };
  }, [anchor]);

  return (
    <span
      data-sql-identifier
      tabIndex={0}
      title=""
      role="button"
      aria-label={
        target.kind === "column"
          ? `${target.column.name}: ${target.column.type}`
          : target.kind === "knob"
            ? `{${target.name}} current value`
            : target.tableName
      }
      aria-haspopup="dialog"
      aria-expanded={Boolean(anchor)}
      style={{ cursor: "help" }}
      onPointerEnter={(event) => {
        open(event.currentTarget);
      }}
      onPointerLeave={closeSoon}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        open(event.currentTarget);
      }}
      onFocus={(event) => {
        open(event.currentTarget);
      }}
      onBlur={(event) => {
        if (!popup.current?.contains(event.relatedTarget)) closeSoon();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") setAnchor(null);
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          open(event.currentTarget);
        }
      }}
    >
      {children}
      {anchor &&
        createPortal(
          <div
            ref={popup}
            data-sql-identifier-tooltip
            data-sql-popup
            role="dialog"
            aria-label={
              target.kind === "column"
                ? `${target.column.name} column details`
                : target.kind === "knob"
                  ? `{${target.name}} current value`
                  : `${target.tableName} schema`
            }
            tabIndex={0}
            onPointerEnter={() => {
              cancelClose();
              parentPopup?.onPointerEnter();
            }}
            onPointerLeave={(event) => {
              closeSoon();
              const panel = anchor.closest("[data-sql-biz-popup]");
              if (event.relatedTarget instanceof Node && panel?.contains(event.relatedTarget)) {
                parentPopup?.onPointerEnter();
              } else {
                parentPopup?.onPointerLeave();
              }
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onFocus={(event) => {
              event.stopPropagation();
              cancelClose();
              parentPopup?.onPointerEnter();
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) closeSoon();
            }}
            onWheel={(event) => event.stopPropagation()}
            style={{
              position: "fixed",
              ...position,
              maxWidth: "calc(100vw - 16px)",
              maxHeight: "min(350px, calc(100vh - 16px))",
              overflow: "auto",
              pointerEvents: "all",
              zIndex: 1000002,
            }}
          >
            {target.kind === "knob" ? (
              <KnobDetails name={target.name} />
            ) : target.kind === "column" ? (
              <ColumnDetails column={target.column} tableId={tableId} />
            ) : (
              <div className="border-2 border-black rounded bg-white text-xs shadow-[4px_4px_0px_0px_#000] p-2">
                <strong>{target.tableName}</strong>
                <table style={{ marginTop: 8 }}>
                  <thead>
                    <tr>
                      <th className="text-left pr-4">Column</th>
                      <th className="text-left">Type</th>
                    </tr>
                  </thead>
                  <tbody>
                    {columns?.map((column) => (
                      <tr key={column.name}>
                        <td className="pr-4 py-1 font-mono">{column.name}</td>
                        <td>
                          <span className={getColumnTypeMutedColor(column.type)}>{column.type}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>,
          document.body
        )}
    </span>
  );
}

function KnobDetails({ name }: { name: string }) {
  const editor = useEditor();
  const description = useValue(
    "Biz knob current value",
    () => {
      const knob = findKnob(editor, name);
      return knob
        ? `{${knob.props.name}}=${describeKnob(knob)}`
        : name
          ? `{${name}} — pending creation`
          : "Type a name inside {} to create a knob.";
    },
    [editor, name]
  );
  return (
    <div
      className="border-2 border-black bg-white text-black p-2 font-mono text-xs font-bold leading-[18px] shadow-[4px_4px_0px_0px_#000]"
      style={{ maxWidth: 320, overflowWrap: "anywhere" }}
    >
      {description}
    </div>
  );
}

export function ColumnDetails({
  column,
  tableId,
  querySql,
  profileName = column.name,
}: {
  column: { name: string; type: string; tableName: string };
  tableId?: TLShapeId;
  querySql?: string;
  profileName?: string;
}) {
  const editor = useEditor();
  const { runRemoteQuery, cancelRemoteQuery } = useData();
  const profile = useValue<{ source?: RemoteSourceInfo; stats?: ColumnStats }>(
    "Column profile source",
    () => {
      const shape = tableId ? editor.getShape<DataSourceShape | SQLTextAreaShape>(tableId) : undefined;
      if (!shape) return {};
      if (shape.type === "data-source" && (shape.props.samplePercent ?? 100) === 100) {
        const stats = shape.props.columnStats?.[column.name];
        if (stats) return { stats };
        const source = getRemoteSourceMetadata(shape);
        if (!source) return {};
        return {
          source: {
            sourceName: source.sourceName,
            sourceType: source.sourceType,
            fullTableRef: source.remoteTableRef,
            runRemoteQuery,
            cancelRemoteQuery,
          },
        };
      }
      const queryId = shape.type === "sql-text-area" ? shape.id : undefined;
      const sql =
        shape.type === "sql-text-area"
          ? (querySql ?? shape.props.text)
          : `SELECT * FROM ${quoteIdentifier(shape.props.name)}`;
      const dag = walkSQLDag(editor, sql, queryId);
      if (!dag.ok) return { stats: { type: "other", error: dag.error.message } };
      const { executionState, orderedDependencies } = dag.plan;
      try {
        const tableSql = buildRemoteSQLFromDag(sql, orderedDependencies, editor, queryId);
        return {
          source: {
            sourceName: executionState.sourceName ?? "uploaded_files",
            sourceType: executionState.sourceNativePreview ? executionState.sourceType : "duckdb",
            fullTableRef: `query:${shape.id}:${tableSql}`,
            tableSql,
            runRemoteQuery,
            cancelRemoteQuery,
          },
        };
      } catch (error) {
        return { stats: { type: "other", error: error instanceof Error ? error.message : String(error) } };
      }
    },
    [editor, tableId, column.name, querySql, runRemoteQuery, cancelRemoteQuery]
  );

  return (
    <ColumnHoverTooltip
      key={profile.source?.fullTableRef}
      columnName={profileName}
      displayName={column.name}
      type={column.type}
      tableName={column.tableName}
      precomputedStats={profile.stats}
      remoteSource={profile.source}
    />
  );
}
