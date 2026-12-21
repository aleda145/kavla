import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { atom, useEditor, useValue, type TLShapeId } from "tldraw";
import { isQueryNode } from "../QueryNode/types";
import { tableDragType } from "../QueryNode/tableDrag";
import { pythonChartInputs } from "../Python/references";
import { pythonReference } from "../Python/types";
import { EditorView } from "@codemirror/view";
import { useSchemaRegistry } from "../hooks/useSchemaRegistry";
import { StaticSQLHighlighter } from "./StaticSQLHighlighter";
import { StaticPythonHighlighter } from "../Python/StaticPythonHighlighter";
import { StaticCodeHighlighter } from "../util/StaticCodeHighlighter";
import { LiveCodeMirror } from "./LiveCodeMirror";
import type { LiveCodeMirrorLanguage } from "./LiveCodeMirror";
import { buildSqlSchemaIndex } from "./schema-index";

interface LazySQLEditorProps {
  shapeId: TLShapeId;
  text: string;
  onChange: (val: string) => void;
  language?: LiveCodeMirrorLanguage;
  onRun?: () => void;
  onFormat?: (val?: string) => void;
  validator?: (sql: string) => Promise<import("./editor-validation").EditorValidationIssue | null>;
  onScrollAreaChange?: (element: HTMLElement | null) => void;
}

const activeCodeEditor = atom<symbol | null>("Active canvas code editor", null);

export const LazySQLEditor = ({
  shapeId,
  text,
  onChange,
  language = "sql",
  onRun,
  onFormat,
  validator,
  onScrollAreaChange,
}: LazySQLEditorProps) => {
  const editor = useEditor();
  const registry = useSchemaRegistry(language === "python");

  const [instance] = useState(() => Symbol());
  const isActive = useValue("Is active canvas code editor", () => activeCodeEditor.get() === instance, [instance]);
  const pointer = useRef<{ x: number; y: number; insert?: string } | null>(null);
  const scrollArea = useRef<HTMLElement | null>(null);
  const scrollPosition = useRef({ top: 0, left: 0 });

  useEffect(() => {
    return () => {
      if (activeCodeEditor.get() === instance) activeCodeEditor.set(null);
    };
  }, [instance]);

  const rememberScrollPosition = () => {
    if (scrollArea.current) {
      scrollPosition.current = { top: scrollArea.current.scrollTop, left: scrollArea.current.scrollLeft };
    }
  };

  const setScrollArea = useCallback(
    (element: HTMLElement | null) => {
      scrollArea.current = element;
      element?.scrollTo(scrollPosition.current);
      onScrollAreaChange?.(element);
    },
    [onScrollAreaChange]
  );

  useLayoutEffect(() => {
    if (isActive && onScrollAreaChange) return () => setScrollArea(null);
  }, [isActive, onScrollAreaChange, setScrollArea]);

  const placeCursor = (view: EditorView) => {
    if (pointer.current) {
      const position = view.posAtCoords(pointer.current, false);
      const { insert } = pointer.current;
      if (position !== null) {
        view.dispatch({
          changes: insert ? { from: position, insert } : undefined,
          selection: { anchor: position + (insert?.length ?? 0) },
          scrollIntoView: !!insert,
        });
      }
      pointer.current = null;
    }
    view.focus();
  };

  const handleCreateEditor = (view: EditorView) => {
    if (activeCodeEditor.get() !== instance) return;
    if (onScrollAreaChange || language === "python") setScrollArea(view.scrollDOM);
    placeCursor(view);
  };

  const { tableNames, sources, queries, columnMapping, tableNameToId } = useMemo(() => {
    const index = buildSqlSchemaIndex(registry);
    if (language === "python") {
      for (const [name, { chartId }] of pythonChartInputs(registry, shapeId)) {
        if (!index.tableNameToId.has(name)) index.tableNameToId.set(name, chartId as TLShapeId);
      }
    }
    return index;
  }, [registry, language, shapeId]);
  const handleNavigateTable = useCallback(
    (tableName: string) => {
      const id = tableNameToId.get(tableName);
      const bounds = id && editor.getShapePageBounds(id);
      if (!id || !bounds) return;
      editor.zoomToBounds(bounds, { targetZoom: editor.getZoomLevel(), animation: { duration: 200 } });
      editor.select(id);
    },
    [editor, tableNameToId]
  );

  // Connected sources rank first in autocomplete.
  const upstreamIds = useValue(
    "Query inputs",
    () => {
      const shape = editor.getShape(shapeId);
      return isQueryNode(shape) ? shape.props.upstreamShapeIds : null;
    },
    [editor, shapeId]
  );
  const upstreamTableNames = useMemo(
    () => (upstreamIds ?? []).flatMap((id) => (registry[id] ? [registry[id].tableName] : [])),
    [registry, upstreamIds]
  );

  return (
    <div
      style={{ width: "100%", height: "100%", borderBottomLeftRadius: "inherit" }}
      tabIndex={isActive ? -1 : 0}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (isActive || e.button !== 0 || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        pointer.current = { x: e.clientX, y: e.clientY };
        e.currentTarget.focus({ preventScroll: true });
      }}
      onDragOverCapture={(event) => {
        if (language !== "python" || !event.dataTransfer.types.includes(tableDragType)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDropCapture={(event) => {
        if (language !== "python" || !event.dataTransfer.types.includes(tableDragType)) return;
        event.preventDefault();
        event.stopPropagation();
        const id = event.dataTransfer.getData(tableDragType);
        if (id === shapeId || !Object.hasOwn(registry, id)) return;
        if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shapeId)) return;
        const source = registry[id];
        const insert = source.pythonWithoutTable
          ? source.pythonExports?.map((value) => value.name).join(", ")
          : pythonReference(source.tableName);
        if (!insert) return;
        pointer.current = { x: event.clientX, y: event.clientY, insert };
        const view = isActive && scrollArea.current && EditorView.findFromDOM(scrollArea.current);
        if (view) placeCursor(view);
        else event.currentTarget.focus({ preventScroll: true });
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onFocus={(e) => {
        if (e.target === e.currentTarget && activeCodeEditor.get() !== instance) {
          rememberScrollPosition();
          activeCodeEditor.set(instance);
        }
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget) || activeCodeEditor.get() !== instance) return;
        rememberScrollPosition();
        pointer.current = null;
        activeCodeEditor.set(null);
        onFormat?.();
      }}
    >
      {isActive ? (
        <LiveCodeMirror
          shapeId={shapeId}
          value={text}
          onChange={onChange}
          language={language}
          onRun={onRun}
          onFormat={onFormat}
          onNavigateTable={handleNavigateTable}
          upstreamTableNames={upstreamTableNames}
          validator={validator}
          onCreateEditor={handleCreateEditor}
        />
      ) : language === "python" ? (
        <StaticPythonHighlighter
          shapeId={shapeId}
          registry={registry}
          code={text}
          onNavigateTable={handleNavigateTable}
          scrollRef={setScrollArea}
        />
      ) : language === "typescript" ? (
        <StaticCodeHighlighter code={text} scrollRef={onScrollAreaChange ? setScrollArea : undefined} />
      ) : (
        <StaticSQLHighlighter
          shapeId={shapeId}
          sql={text}
          validTableNames={tableNames}
          sources={sources}
          queries={queries}
          columnMapping={columnMapping}
          upstreamTableNames={upstreamTableNames}
          scrollRef={onScrollAreaChange ? setScrollArea : undefined}
          onNavigateTable={handleNavigateTable}
        />
      )}
    </div>
  );
};
