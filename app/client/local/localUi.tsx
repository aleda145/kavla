import { CanvasSettingsMenu } from "../CanvasSettingsMenu";
import { canvasPreferenceActions } from "../canvasPreferences";
import { layoutActions } from "../canvas/layoutActions";
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import "../canvas-menu.css";
import "./local-toolbar.css";
import "./local-style-panel.css";
import "./local-context-menu.css";
import {
  CenteredTopPanelContainer,
  DefaultKeyboardShortcutsDialog,
  DefaultKeyboardShortcutsDialogContent,
  DefaultToolbar,
  DefaultToolbarContent,
  OfflineIndicator,
  TldrawUiMenuItem,
  TldrawUiToolbar,
  type TLComponents,
  type TLUiOverrides,
  useBreakpoint,
  useActions,
  useEditor,
  useIsToolSelected,
  usePassThroughWheelEvents,
  useTldrawUiComponents,
  useTools,
  useTranslation,
  useValue,
} from "tldraw";
import { useCliStatus } from "../localServer/runtimeStore";
import {
  Asterisk,
  Database,
  FilePlus2,
  FileTerminal,
  FolderOpen,
  History,
  Loader2,
  Save,
  Sparkles,
} from "lucide-react";
import { AgentLayer } from "../../AgentBlob/AgentOverlay";
import { useAgentChatLayout } from "../../AgentBlob/AgentChatLayout";
import { createOrFocusAgentChat } from "../../AgentBlob/agent-chat-store";
import { LocalRoomInfoPanel } from "./LocalRoomInfoPanel";
import { LocalNavigationPanel } from "./LocalNavigationPanel";
import { KavlaVersionBadge } from "./KavlaVersion";
import { LineageHighlights } from "../canvas/LineageHighlights";
import { AutoPlacementDebug } from "../canvas/AutoPlacementDebug";
import { LocalAgentDialog } from "./LocalAgentDialog";
import { LocalSaveDialog } from "./LocalSaveDialog";
import { LocalSourcesDialog } from "./LocalSourcesDialog";
import { DbtDialog } from "../../Dbt/DbtDialog";
import { DbtLogo } from "../../Dbt/DbtFileUtil";
import { dbtColors } from "../../Dbt/dbtColors";
import { dbtState } from "../../Dbt/dbtRuntime";
import type { TLShapeId } from "tldraw";
import type { SaveLocalSessionOptions, SaveLocalSessionResult } from "./localSession";

export const localUiOverrides: TLUiOverrides = {
  actions: (editor, actions, helpers) =>
    layoutActions(editor, canvasPreferenceActions(editor, actions, helpers), helpers),
  tools(editor, tools) {
    tools["sql-text-area"] = {
      id: "sql-text-area",
      icon: "sql",
      label: "sql-text-area",
      kbd: "c",
      onSelect: () => editor.setCurrentTool("sql-text-area"),
    };
    tools["data-source"] = {
      id: "data-source",
      icon: "source",
      label: "data-source",
      kbd: "s",
      onSelect: () => editor.setCurrentTool("data-source"),
    };
    return tools;
  },
};

function CanvasHeader({
  documentName,
  documentsAvailable,
  isDocumentDirty,
  isDocumentSaving,
  onRenameDocument,
}: {
  documentName: string;
  documentsAvailable: boolean;
  isDocumentDirty: boolean;
  isDocumentSaving: boolean;
  onRenameDocument: (name: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(documentName);
  const [error, setError] = useState<string | null>(null);
  const cancelEdit = useRef(false);

  const finishEditing = async () => {
    setEditing(false);
    if (cancelEdit.current) {
      cancelEdit.current = false;
      return;
    }
    const nextName = name.trim();
    if (!nextName) {
      setError("Enter a canvas name.");
      return;
    }
    if (nextName === documentName) return;
    try {
      await onRenameDocument(nextName);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <div className="pointer-events-none">
      <div
        className="flex w-fit items-center space-x-2 whitespace-nowrap border-b-2 border-r-2 border-black bg-violet-300 py-2 pl-3 pr-8"
        style={{ borderRadius: "0 0 12px 0" }}
      >
        <img src="/kavla.svg" alt="Kavla Logo" className="h-6 w-6 flex-shrink-0" />
        <span className="font-bold">Kavla</span>
        <span className="font-bold opacity-50">/</span>
        <span className="flex items-center font-bold">
          {editing ? (
            <input
              autoFocus
              aria-label="Canvas name"
              className="pointer-events-auto min-w-20 max-w-60 border-b-2 border-black bg-transparent outline-none"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => void finishEditing()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter") event.currentTarget.blur();
                if (event.key === "Escape") {
                  cancelEdit.current = true;
                  event.currentTarget.blur();
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="pointer-events-auto cursor-text text-left hover:underline disabled:cursor-default"
              disabled={!documentsAvailable || isDocumentSaving}
              title="Rename canvas"
              onClick={() => {
                setName(documentName);
                setError(null);
                setEditing(true);
              }}
            >
              {documentName}
            </button>
          )}
          {isDocumentSaving ? (
            <Loader2 aria-label="Saving document" className="ml-1 animate-spin" size={12} strokeWidth={3} />
          ) : isDocumentDirty ? (
            <Asterisk aria-label="Unsaved changes" className="ml-0.5" size={13} strokeWidth={3} />
          ) : null}
        </span>
      </div>
      {error && (
        <div role="alert" className="pointer-events-auto max-w-80 border-2 border-black bg-red-100 p-2 text-xs">
          {error}
        </div>
      )}
    </div>
  );
}

type LocalDocumentControlsProps = {
  documentName: string;
  documentsAvailable: boolean;
  onLoadDocument: (path: string) => Promise<void>;
  onNewDocument: (options: SaveLocalSessionOptions) => Promise<SaveLocalSessionResult>;
  onSaveDocument: () => Promise<void>;
};

function LocalDocumentControls({
  documentName,
  documentsAvailable,
  onLoadDocument,
  onNewDocument,
  onSaveDocument,
}: LocalDocumentControlsProps) {
  const editor = useEditor();
  const { isMobile, setIsMobileOpen } = useAgentChatLayout();
  const [dialogMode, setDialogMode] = useState<"load" | "new" | null>(null);
  const [showSources, setShowSources] = useState(false);
  const [showAgentStatus, setShowAgentStatus] = useState(false);
  const [dbtDialog, setDbtDialog] = useState<{ shapeId?: TLShapeId } | null>(null);
  const dbtNeedsAttention = useValue(
    "dbt needs attention",
    () => Boolean(dbtState.get().error || Object.keys(dbtState.get().issues).length),
    []
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const openDbt = (event: Event) => {
      if (documentsAvailable) setDbtDialog({ shapeId: (event as CustomEvent<TLShapeId>).detail });
    };
    window.addEventListener("kavla:open-dbt", openDbt);
    return () => window.removeEventListener("kavla:open-dbt", openDbt);
  }, [documentsAvailable]);

  useEffect(() => {
    const openSources = () => {
      if (documentsAvailable) setShowSources(true);
    };
    window.addEventListener("kavla:open-sources", openSources);
    return () => window.removeEventListener("kavla:open-sources", openSources);
  }, [documentsAvailable]);

  const save = async () => {
    setSaving(true);
    try {
      await onSaveDocument();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="kavla-document-controls"
      style={{
        backgroundColor: "#ede9fe",
        borderBottom: "2px solid #000",
        borderRadius: "0 0 10px 0",
        borderRight: "2px solid #000",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        pointerEvents: "all",
        width: "fit-content",
      }}
    >
      <style>
        {`
          .kavla-document-control {
            align-items: center;
            background: transparent;
            border: 0;
            border-bottom: 2px solid #000;
            color: #000;
            cursor: pointer;
            display: flex;
            font-family: Inter, sans-serif;
            font-size: 11px;
            font-weight: 850;
            gap: 5px;
            height: 28px;
            justify-content: flex-start;
            padding: 0 7px;
            transition: background-color 100ms ease, transform 100ms ease;
            width: 86px;
          }
          .kavla-document-control > svg { flex-shrink: 0; }
          .kavla-document-control:last-of-type { border-bottom: 0; }
          .kavla-document-control[data-action="new"] { background: #fef3c7; }
          .kavla-document-control[data-action="save"] { background: #fce7f3; }
          .kavla-document-control[data-action="load"] { background: #dcfce7; }
          .kavla-document-control[data-action="history"] { background: var(--color-orange-100, #ffedd5); }
          .kavla-document-control[data-action="sources"] { background: #dbeafe; }
          .kavla-document-control[data-action="agent"] { background: #ede9fe; }
          .kavla-document-control[data-action="dbt"] { background: ${dbtColors.surface}; }
          .kavla-document-control[data-action="dbt"]:hover { background: ${dbtColors.accent}; }
          .kavla-document-control[data-action="new"]:hover { background: #fde68a; }
          .kavla-document-control[data-action="save"]:hover { background: #fbcfe8; }
          .kavla-document-control[data-action="load"]:hover { background: #bbf7d0; }
          .kavla-document-control[data-action="history"]:hover { background: var(--color-orange-200, #fed7aa); }
          .kavla-document-control[data-action="sources"]:hover { background: #bfdbfe; }
          .kavla-document-control[data-action="agent"]:hover { background: #ddd6fe; }
          .kavla-document-control:active { transform: translateY(1px); }
          .kavla-document-control:disabled { cursor: default; opacity: 0.42; }
        `}
      </style>
      <button
        aria-label="New Canvas"
        className="kavla-document-control"
        data-action="new"
        disabled={!documentsAvailable}
        onClick={() => setDialogMode("new")}
        onPointerDown={(event) => event.stopPropagation()}
        title={documentsAvailable ? "Create a new Canvas" : "Run Kavla through the CLI to create documents"}
        type="button"
      >
        <FilePlus2 size={14} />
        <span className="kavla-control-label">New</span>
      </button>
      <button
        aria-label="Save Canvas"
        className="kavla-document-control"
        data-action="save"
        disabled={!documentsAvailable || saving}
        onClick={() => void save()}
        onPointerDown={(event) => event.stopPropagation()}
        title={documentsAvailable ? "Save this Canvas (Ctrl/⌘+S)" : "Run Kavla through the CLI to save"}
        type="button"
      >
        {saving ? <Loader2 className="animate-spin" size={14} /> : <Save size={14} />}
        <span className="kavla-control-label">Save</span>
      </button>
      <button
        aria-label="Load Canvas"
        className="kavla-document-control"
        data-action="load"
        disabled={!documentsAvailable}
        onClick={() => setDialogMode("load")}
        onPointerDown={(event) => event.stopPropagation()}
        title={documentsAvailable ? "Load a Canvas" : "Run Kavla through the CLI to load"}
        type="button"
      >
        <FolderOpen size={14} />
        <span className="kavla-control-label">Load</span>
      </button>
      <button
        aria-label="Canvas history"
        className="kavla-document-control"
        data-action="history"
        disabled={!documentsAvailable}
        onClick={() => window.dispatchEvent(new Event("kavla:open-history"))}
        onPointerDown={(event) => event.stopPropagation()}
        title="Browse and restore canvas snapshots"
        type="button"
      >
        <History size={14} />
        <span className="kavla-control-label">History</span>
      </button>
      <button
        aria-label="Configure Kavla sources"
        className="kavla-document-control"
        data-action="sources"
        disabled={!documentsAvailable}
        onClick={() => setShowSources(true)}
        onPointerDown={(event) => event.stopPropagation()}
        title={documentsAvailable ? "Configure data sources" : "Run Kavla through the CLI to configure sources"}
        type="button"
      >
        <Database size={14} />
        <span className="kavla-control-label">Sources</span>
      </button>
      <button
        aria-label="Agent connection settings"
        className="kavla-document-control"
        data-action="agent"
        disabled={!documentsAvailable}
        onClick={() => setShowAgentStatus(true)}
        onPointerDown={(event) => event.stopPropagation()}
        title={documentsAvailable ? "Agent connection settings" : "Run Kavla through the CLI to use the Agent"}
        type="button"
      >
        <Sparkles color="#6d28d9" size={14} />
        <span className="kavla-control-label">Agent</span>
      </button>
      <button
        aria-label={dbtNeedsAttention ? "dbt project — sync needs attention" : "dbt project"}
        className="kavla-document-control"
        data-action="dbt"
        disabled={!documentsAvailable}
        onClick={() => setDbtDialog({})}
        onPointerDown={(event) => event.stopPropagation()}
        title="Connect a dbt project to this canvas"
        type="button"
      >
        <DbtLogo size={14} />
        <span className="kavla-control-label">dbt</span>
        {dbtNeedsAttention ? " !" : ""}
      </button>
      {dbtDialog ? <DbtDialog initialShapeId={dbtDialog.shapeId} onClose={() => setDbtDialog(null)} /> : null}
      {dialogMode ? (
        <LocalSaveDialog
          documentName={documentName}
          mode={dialogMode}
          onClose={() => setDialogMode(null)}
          onLoad={onLoadDocument}
          onSave={dialogMode === "new" ? onNewDocument : undefined}
        />
      ) : null}
      {showSources ? <LocalSourcesDialog onClose={() => setShowSources(false)} /> : null}
      {showAgentStatus ? (
        <LocalAgentDialog
          onClose={() => setShowAgentStatus(false)}
          onOpenChat={() => {
            createOrFocusAgentChat(editor);
            if (isMobile) setIsMobileOpen(true);
            setShowAgentStatus(false);
          }}
        />
      ) : null}
    </div>
  );
}

const LocalMenuPanel = memo(function LocalMenuPanel({
  documentName,
  documentsAvailable,
  isDocumentDirty,
  isDocumentSaving,
  onLoadDocument,
  onNewDocument,
  onRenameDocument,
  onSaveDocument,
}: {
  documentName: string;
  isDocumentDirty: boolean;
  isDocumentSaving: boolean;
  onRenameDocument: (name: string) => Promise<void>;
} & LocalDocumentControlsProps) {
  const breakpoint = useBreakpoint();
  const msg = useTranslation();
  const editor = useEditor();
  const ref = useRef<any>(null);
  usePassThroughWheelEvents(ref);

  const { MainMenu, QuickActions, ActionsMenu, PageMenu } = useTldrawUiComponents();
  const isSinglePageMode = useValue("isSinglePageMode", () => editor.options.maxPages <= 1, [editor]);
  const showQuickActions =
    editor.options.actionShortcutsLocation === "menu"
      ? true
      : editor.options.actionShortcutsLocation === "toolbar"
        ? false
        : breakpoint >= 768;

  return (
    <div>
      <CanvasHeader
        documentName={documentName}
        documentsAvailable={documentsAvailable}
        isDocumentDirty={isDocumentDirty}
        isDocumentSaving={isDocumentSaving}
        onRenameDocument={onRenameDocument}
      />
      <LocalDocumentControls
        documentName={documentName}
        documentsAvailable={documentsAvailable}
        onLoadDocument={onLoadDocument}
        onNewDocument={onNewDocument}
        onSaveDocument={onSaveDocument}
      />
      {(MainMenu || PageMenu || showQuickActions) && (
        <nav ref={ref} className="tlui-menu-zone kavla-canvas-menu">
          <div className="tlui-row">
            {MainMenu && <MainMenu />}
            {PageMenu && !isSinglePageMode && <PageMenu />}
            {showQuickActions && (
              <TldrawUiToolbar label={msg("actions-menu.title")}>
                {QuickActions && <QuickActions />}
                {ActionsMenu && <ActionsMenu />}
              </TldrawUiToolbar>
            )}
          </div>
        </nav>
      )}
    </div>
  );
});

function LocalToolbar(props: ComponentProps<typeof DefaultToolbar>) {
  const tools = useTools();
  const sourceSelected = useIsToolSelected(tools["data-source"]);
  const sqlSelected = useIsToolSelected(tools["sql-text-area"]);

  return (
    <DefaultToolbar {...props}>
      <div className="custom-data-tools">
        <DataToolButton tool={tools["data-source"]} selected={sourceSelected} label="Source">
          <Database size={20} strokeWidth={2} />
        </DataToolButton>
        <DataToolButton tool={tools["sql-text-area"]} selected={sqlSelected} label="Query">
          <FileTerminal size={20} strokeWidth={2} />
        </DataToolButton>
        <div className="kavla-toolbar-divider" aria-hidden="true" />
      </div>
      <DefaultToolbarContent />
    </DefaultToolbar>
  );
}

function DataToolButton({
  tool,
  selected,
  label,
  children,
}: {
  tool: ComponentProps<typeof TldrawUiMenuItem>;
  selected: boolean;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className={`data-tool-wrapper ${selected ? "data-tool-selected" : ""}`} style={{ position: "relative" }}>
      <TldrawUiMenuItem {...tool} isSelected={selected} />
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          pointerEvents: "none",
          gap: 2,
          color: selected ? "#fff" : "#000",
          zIndex: 10,
        }}
      >
        {children}
        <span className="kavla-control-label" style={{ fontSize: 10, fontWeight: 800, lineHeight: 1 }}>
          {label}
        </span>
      </div>
    </div>
  );
}

function LocalConnectionStatus() {
  const cliConnected = useCliStatus();

  return <CenteredTopPanelContainer>{!cliConnected && <OfflineIndicator />}</CenteredTopPanelContainer>;
}

export function useLocalComponents({
  documentName,
  documentsAvailable,
  fileSize,
  isDocumentDirty,
  isDocumentSaving,
  onLoadDocument,
  onNewDocument,
  onRenameDocument,
  onSaveDocument,
}: {
  documentName: string;
  isDocumentDirty: boolean;
  isDocumentSaving: boolean;
  fileSize: number | null;
  onRenameDocument: (name: string) => Promise<void>;
} & LocalDocumentControlsProps): TLComponents {
  return useMemo(
    () => ({
      Toolbar: LocalToolbar,
      KeyboardShortcutsDialog: (props) => {
        const tools = useTools();
        const actions = useActions();
        return (
          <DefaultKeyboardShortcutsDialog {...props}>
            <TldrawUiMenuItem {...tools["data-source"]} />
            <TldrawUiMenuItem {...tools["sql-text-area"]} />
            <TldrawUiMenuItem {...actions["toggle-biz-mode"]} icon="sql" />
            <TldrawUiMenuItem {...actions["toggle-just-icons"]} icon={undefined} />
            <TldrawUiMenuItem {...actions["layout-kavla-nodes"]} icon={undefined} />
            <TldrawUiMenuItem {...actions["fit-query-nodes"]} icon={undefined} />
            <DefaultKeyboardShortcutsDialogContent />
          </DefaultKeyboardShortcutsDialog>
        );
      },
      MenuPanel: () => (
        <LocalMenuPanel
          documentName={documentName}
          documentsAvailable={documentsAvailable}
          isDocumentDirty={isDocumentDirty}
          isDocumentSaving={isDocumentSaving}
          onLoadDocument={onLoadDocument}
          onNewDocument={onNewDocument}
          onRenameDocument={onRenameDocument}
          onSaveDocument={onSaveDocument}
        />
      ),
      SharePanel: LocalRoomInfoPanel,
      NavigationPanel: () => <LocalNavigationPanel fileSize={fileSize} />,
      MainMenu: CanvasSettingsMenu,
      PageMenu: null,
      TopPanel: LocalConnectionStatus,
      OnTheCanvas: () => (
        <>
          <AutoPlacementDebug />
          <LineageHighlights />
        </>
      ),
      InFrontOfTheCanvas: () => (
        <>
          <AgentLayer />
          <KavlaVersionBadge />
        </>
      ),
    }),
    [
      documentName,
      documentsAvailable,
      fileSize,
      isDocumentDirty,
      isDocumentSaving,
      onLoadDocument,
      onNewDocument,
      onRenameDocument,
      onSaveDocument,
    ]
  );
}
