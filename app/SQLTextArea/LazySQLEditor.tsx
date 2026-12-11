import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { atom, useEditor, useValue, type TLShapeId } from "tldraw";
import type { EditorView } from "@codemirror/view";
import { useSchemaRegistry } from "../hooks/useSchemaRegistry";
import { StaticSQLHighlighter } from "./StaticSQLHighlighter";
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
  const registry = useSchemaRegistry();
  const isSqlMode = language === "sql";

  const [instance] = useState(() => Symbol());
  const isActive = useValue("Is active canvas code editor", () => activeCodeEditor.get() === instance, [instance]);
  const pointer = useRef<{ x: number; y: number } | null>(null);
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

  const handleCreateEditor = (view: EditorView) => {
    if (activeCodeEditor.get() !== instance) return;
    if (onScrollAreaChange) setScrollArea(view.scrollDOM);
    if (pointer.current) {
      const position = view.posAtCoords(pointer.current, false);
      if (position !== null) view.dispatch({ selection: { anchor: position } });
      pointer.current = null;
    }
    view.focus();
  };

  const { tableNames, sources, queries, columnMapping, tableNameToId } = useMemo(
    () => buildSqlSchemaIndex(registry),
    [registry]
  );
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
  const upstreamTableNames = useMemo(() => {
    const shape = editor.getShape(shapeId);
    if (!shape || "upstreamShapeIds" in shape.props === false) return [];

    const upstreamIds = (shape.props as any).upstreamShapeIds || [];
    const names: string[] = [];

    upstreamIds.forEach((id: string) => {
      const s = editor.getShape(id as TLShapeId);
      if (s && "name" in s.props) {
        names.push(s.props.name);
      }
    });
    return names;
  }, [editor, shapeId]);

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
      onDoubleClick={(e) => e.stopPropagation()}
      onFocus={(e) => {
        if (e.target === e.currentTarget && activeCodeEditor.get() !== instance) {
          rememberScrollPosition();
          activeCodeEditor.set(instance);
        }
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget) || activeCodeEditor.get() !== instance) return;
        // Clicking the picker background or scrollbar can blur its search field.
        if (!e.relatedTarget && e.currentTarget.querySelector("[data-column-picker]")) return;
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
      ) : !isSqlMode ? (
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
