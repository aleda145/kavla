import { applyCanvasPreferences } from "../canvasPreferences";
import { registerAutoPlacement } from "../canvas/autoPlacement";
import { parseRecoverableCanvas } from "./parseRecoverableCanvas";
import { getAgentRuns, isAgentRunActive, cancelAgentRun } from "../localServer/agentRuns";
import {
  connectCanvas,
  disconnectCanvas,
  editorToken,
  saveAndOpenCanvas,
  getCanvasConnection,
  subscribeRuntimeEvents,
  useCanvasConnection,
} from "../canvasConnection";
import { waitForBackendOperations, hasPendingBackendOperations } from "../backendCompute";
import { LocalSaveDialog } from "./LocalSaveDialog";
import { LocalHistoryDialog } from "./LocalHistoryDialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { getAssetUrlsByImport } from "@tldraw/assets/imports.vite";
import {
  defaultShapeUtils,
  createTLStore,
  DocumentRecordType,
  PageRecordType,
  TLDOCUMENT_ID,
  getIndexAbove,
  Editor,
  getUserPreferences,
  setUserPreferences,
  Tldraw,
  TLUiAssetUrlOverrides,
  useToasts,
} from "tldraw";
import { LensUtil } from "../../Lens/LensUtil";
import { SummaryShapeUtil } from "../../Summary/SummaryShapeUtil";
import { ChartUtil } from "../../Chart/ChartUtil";
import { AgentBlobUtil } from "../../AgentBlob/AgentBlobUtil";
import { AgentChatUtil } from "../../AgentBlob/AgentChatUtil";
import { AgentChatLayout } from "../../AgentBlob/AgentChatLayout";
import { CLITerminalUtil } from "../../CLITerminal/CLITerminalUtil";
import { DataSourceUtil } from "../../DataSource/DataSourceUtil";
import { SQLResultTableUtil } from "../../SQLResultArea/SQLResultAreaUtil";
import { QueryNodeTool } from "../../QueryNode/tools";
import { QueryNodeUtil } from "../../QueryNode/QueryNodeUtil";
import { KnobUtil } from "../../Knob/KnobUtil";
import { getUniqueKnobName } from "../../Knob/createKnobs";
import { CanvasFrameStats } from "../../DuckDBStats/CanvasFrameStats";
import { QueryScheduler } from "../../SQLTextArea/QueryScheduler";
import source from "../../util/source.svg";
import sql from "../../util/sql.svg";
import { SourceTextAreaTool } from "../../DataSource/DataSourceTool";
import { excludeConnectorsFromSelection, KavlaArrowBindingUtil, KavlaArrowShapeUtil } from "../KavlaArrowShapeUtil";
import { getBookmarkAsset } from "../getBookmarkAsset";
import { enableRightClickDragPan } from "../canvas/enableRightClickDragPan";
import { useCanvasFileDrop } from "../canvas/useCanvasFileDrop";
import { LocalServerProvider, useData } from "../useLocalServer";
import { localUiOverrides, useLocalComponents } from "./localUi";
import {
  closeLocalSession,
  createCanvasSnapshot,
  readCanvasSnapshot,
  restoreLocalSnapshot,
  clearLocalSession,
  finishEditorTransfer,
  discoverLocalSession,
  loadCanvasJson,
  loadLocalSessionPath,
  newLocalSession,
  renameLocalSession,
  saveLocalSession,
  type SaveLocalSessionOptions,
  type SaveLocalSessionResult,
  stageCanvas,
  type KavlaLocalSession,
} from "./localSession";
import { localAssetStore } from "./localAssetStore";
import { handleLocalShapeDeleted } from "./handleLocalShapeDeleted";
import { getUniqueName } from "../../util/getUniqueName";
import { registerPythonLifecycle } from "../../Python/execution";
import { isPythonShape, isQueryNode } from "../../QueryNode/types";
import { VisualizationProvider } from "../../Chart/native/VisualizationProvider";
import { ChartDrawingUtil } from "../../Chart/native/ChartDrawingUtil";

const customShapeUtils = [
  KnobUtil,
  QueryNodeUtil,
  SQLResultTableUtil,
  DataSourceUtil,
  ChartUtil,
  LensUtil,
  SummaryShapeUtil,
  CLITerminalUtil,
  AgentChatUtil,
  AgentBlobUtil,
  KavlaArrowShapeUtil,
  ChartDrawingUtil,
];

const localShapeUtils = [
  ...customShapeUtils,
  ...defaultShapeUtils.filter((util) => util.type !== "arrow" && util.type !== "draw"),
];
const customTools = [QueryNodeTool, SourceTextAreaTool];
const bundledTldrawAssetUrls = getAssetUrlsByImport();
const customAssetUrls: TLUiAssetUrlOverrides = {
  ...bundledTldrawAssetUrls,
  icons: {
    ...bundledTldrawAssetUrls.icons,
    sql,
    source,
  },
};

export function createEmptyCanvasJson(): string {
  const store = createTLStore({ shapeUtils: localShapeUtils, bindingUtils: [KavlaArrowBindingUtil] });
  store.put([
    DocumentRecordType.create({ id: TLDOCUMENT_ID }),
    PageRecordType.create({ id: PageRecordType.createId(), name: "Page 1", index: getIndexAbove(null) }),
  ]);
  return JSON.stringify({
    tldrawFileFormatVersion: 1,
    schema: store.schema.serialize(),
    records: Object.values(store.serialize("document")),
  });
}

const CANVAS_STAGE_IDLE_MS = 2_000;
const CANVAS_SNAPSHOT_INTERVAL_MS = 300_000;
type PendingEditorTransfer = { id: string; cancelled: boolean };

function SessionLifecycle({ session }: { session: KavlaLocalSession | null }) {
  const connection = useCanvasConnection();
  const [isNavigating, setIsNavigating] = useState(false);
  const [isLoadingCanvas, setIsLoadingCanvas] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [isCanvasReady, setIsCanvasReady] = useState(false);
  const restoringRef = useRef(false);
  const loadingOverlayRef = useRef<HTMLDivElement>(null);
  const [isTransferring, setIsTransferring] = useState(false);
  const transferRef = useRef<PendingEditorTransfer | null>(null);
  const [isDocumentDirty, setIsDocumentDirty] = useState(false);
  const documentDirtyRef = useRef(false);
  const [showHistory, setShowHistory] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    const markUploadsDirty = () => {
      documentRevisionRef.current += 1;
      documentDirtyRef.current = true;
      setIsDocumentDirty(true);
    };
    window.addEventListener("kavla:uploads-changed", markUploadsDirty);
    return () => window.removeEventListener("kavla:uploads-changed", markUploadsDirty);
  }, []);

  const [isDocumentSaving, setIsDocumentSaving] = useState(false);
  const [documentFileSize, setDocumentFileSize] = useState<number | null>(session?.fileSize ?? null);
  const editorRef = useRef<Editor | null>(null);
  const rightDragCleanupRef = useRef<(() => void) | null>(null);
  const storeCleanupRef = useRef<(() => void) | null>(null);
  const shapeSideEffectCleanupRef = useRef<(() => void)[]>([]);
  const saveTimerRef = useRef<number | null>(null);
  const loadedRef = useRef(false);
  const loadedStoreRef = useRef<Editor["store"] | null>(null);
  const snapshotPendingRef = useRef(false);
  const loadingDocumentRef = useRef(false);
  const navigationCommittedRef = useRef(false);
  const documentRevisionRef = useRef(0);
  const { addToast } = useToasts();
  const { deleteShapes } = useData();
  const showLoadingOverlay = !loadError && (isRestoring || isLoadingCanvas || !isCanvasReady);

  useCanvasFileDrop(editorRef, addToast);

  const stageCurrentCanvas = useCallback(
    async (includeCurrentCamera = false) => {
      const editor = editorRef.current;
      if (!editor || !session) return;
      if (!loadedRef.current || loadedStoreRef.current !== editor.store) {
        throw new Error("The canvas did not finish loading. Open History to recover an earlier snapshot.");
      }
      await stageCanvas(editor, includeCurrentCamera);
    },
    [session]
  );

  const saveCurrentSession = useCallback(async () => {
    if (loadingDocumentRef.current) return;
    if (!session) {
      addToast({
        title: "CLI required",
        description: "Run Kavla through the CLI to save .kavla documents.",
        severity: "warning",
      });
      return;
    }
    const revisionBeingSaved = documentRevisionRef.current;
    setIsDocumentSaving(true);
    try {
      await waitForBackendOperations();
      await stageCurrentCanvas(true);
      const savedDocument = await saveLocalSession();
      setDocumentFileSize(savedDocument?.fileSize ?? null);
      if (documentRevisionRef.current === revisionBeingSaved) {
        documentDirtyRef.current = false;
        setIsDocumentDirty(false);
      }
      addToast({ title: "Saved", description: session.documentName, severity: "success" });
    } catch (error) {
      addToast({
        title: "Save failed",
        description: error instanceof Error ? error.message : String(error),
        severity: "error",
      });
    } finally {
      setIsDocumentSaving(false);
    }
  }, [addToast, session, stageCurrentCanvas]);

  const renameCurrentSession = useCallback(
    async (name: string) => {
      if (!session || loadingDocumentRef.current) return;
      const revisionBeingSaved = documentRevisionRef.current;
      setIsDocumentSaving(true);
      try {
        await waitForBackendOperations();
        await stageCurrentCanvas(true);
        await saveLocalSession();
        const renamed = await renameLocalSession(name);
        setDocumentFileSize(renamed.fileSize);
        if (documentRevisionRef.current === revisionBeingSaved) {
          documentDirtyRef.current = false;
          setIsDocumentDirty(false);
        }
      } catch (error) {
        addToast({
          title: "Could not rename canvas",
          description: error instanceof Error ? error.message : String(error),
          severity: "error",
        });
        throw error;
      } finally {
        setIsDocumentSaving(false);
      }
    },
    [addToast, session, stageCurrentCanvas]
  );

  const prepareCanvasForSave = useCallback(
    async (freezeEditor = true) => {
      if (loadingDocumentRef.current) throw new Error("A canvas is already being opened.");
      loadingDocumentRef.current = true;
      setIsNavigating(true);
      if (freezeEditor) editorRef.current?.updateInstanceState({ isReadonly: true });
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      await Promise.all(
        getAgentRuns()
          .filter(isAgentRunActive)
          .map((run) => cancelAgentRun(run.id))
      );
      await waitForBackendOperations();
      await stageCurrentCanvas(true);
    },
    [stageCurrentCanvas]
  );

  const prepareNavigation = useCallback(async () => {
    await prepareCanvasForSave(false);
    await saveLocalSession();
    documentDirtyRef.current = false;
    setIsDocumentDirty(false);
  }, [prepareCanvasForSave]);

  const restoreSnapshot = useCallback(
    async (snapshotId: string) => {
      const editor = editorRef.current;
      if (!editor || loadingDocumentRef.current || restoringRef.current || getCanvasConnection().status !== "ready") {
        throw new Error("Wait for the canvas to reconnect or finish saving before restoring.");
      }
      restoringRef.current = true;
      setIsRestoring(true);
      try {
        const canvasJson = await readCanvasSnapshot(snapshotId);
        parseRecoverableCanvas(editor, canvasJson);
      } catch (error) {
        restoringRef.current = false;
        setIsRestoring(false);
        throw error;
      }
      setShowHistory(false);
      let restoreRequested = false;
      setIsDocumentSaving(true);
      const loadRestoredSession = (restored: KavlaLocalSession) => {
        if (!restored.canvasJson) throw new Error("The saved document has no canvas state.");
        loadedRef.current = false;
        loadCanvasJson(editor, restored.canvasJson, (description) =>
          addToast({ title: "Document opened with recovery", description, severity: "warning", keepOpen: true })
        );
        loadedStoreRef.current = editor.store;
        loadedRef.current = true;
        setLoadError(null);
        setDocumentFileSize(restored.fileSize);
        documentDirtyRef.current = false;
        setIsDocumentDirty(false);
        documentRevisionRef.current += 1;
      };
      try {
        if (loadedRef.current) {
          await prepareCanvasForSave(false);
        } else {
          // A failed initial load must never replace the backend's original
          // canvas with the empty editor while trying to recover it.
          loadingDocumentRef.current = true;
          setIsNavigating(true);
          await Promise.all(
            getAgentRuns()
              .filter(isAgentRunActive)
              .map((run) => cancelAgentRun(run.id))
          );
          await waitForBackendOperations();
        }
        // The backend preserves the current archive, restores uploads into a
        // fresh query session, and saves before publishing the restored state.
        loadedRef.current = false;
        restoreRequested = true;
        const restored = await restoreLocalSnapshot(snapshotId);
        loadRestoredSession(restored);
        const beforeRestoreSnapshotId = restored.beforeRestoreSnapshotId;
        addToast({
          id: "kavla-restore",
          title: "Save restored",
          severity: "success",
          keepOpen: Boolean(beforeRestoreSnapshotId),
          actions: beforeRestoreSnapshotId
            ? [
                {
                  label: "Go back",
                  type: "primary",
                  onClick: () => {
                    void restoreSnapshot(beforeRestoreSnapshotId).catch(() => undefined);
                  },
                },
              ]
            : undefined,
        });
      } catch (error) {
        if (restoreRequested) {
          // A lost response may follow a committed restore. Always reload the
          // backend state before allowing this editor to write again.
          try {
            const restored = await discoverLocalSession();
            if (!restored) throw new Error("The document is unavailable.");
            loadRestoredSession(restored);
          } catch (reloadError) {
            loadedRef.current = false;
            setLoadError(reloadError instanceof Error ? reloadError.message : String(reloadError));
          }
        }
        addToast({
          title: "Restore failed",
          description: error instanceof Error ? error.message : String(error),
          severity: "error",
        });
        throw error;
      } finally {
        if (restoreRequested && loadedRef.current) {
          // Let shapes finish their initial render while the overlay blocks input.
          await new Promise<void>((resolve) => {
            const timeout = window.setTimeout(resolve, 100);
            window.requestAnimationFrame(() =>
              window.requestAnimationFrame(() => {
                window.clearTimeout(timeout);
                resolve();
              })
            );
          });
          documentDirtyRef.current = false;
          setIsDocumentDirty(false);
        }
        loadingDocumentRef.current = false;
        setIsNavigating(false);
        setIsDocumentSaving(false);
        restoringRef.current = false;
        setIsRestoring(false);
        editor.updateInstanceState({ isReadonly: !loadedRef.current || getCanvasConnection().status !== "ready" });
      }
    },
    [addToast, prepareCanvasForSave]
  );

  useEffect(() => {
    const openHistory = () => setShowHistory(true);
    window.addEventListener("kavla:open-history", openHistory);
    return () => window.removeEventListener("kavla:open-history", openHistory);
  }, []);

  useEffect(() => {
    if (!showLoadingOverlay) return;
    const previouslyFocused = document.activeElement;
    const canvasContainer = editorRef.current?.getContainer();
    const wasInert = canvasContainer?.inert ?? false;
    if (canvasContainer) canvasContainer.inert = true;
    loadingOverlayRef.current?.focus();
    const blockKeyboard = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", blockKeyboard, true);
    return () => {
      window.removeEventListener("keydown", blockKeyboard, true);
      if (canvasContainer) canvasContainer.inert = wasInert;
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus();
    };
  }, [showLoadingOverlay]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (
        !documentDirtyRef.current ||
        !loadedRef.current ||
        loadingDocumentRef.current ||
        snapshotPendingRef.current ||
        getCanvasConnection().status !== "ready"
      )
        return;
      snapshotPendingRef.current = true;
      const revisionBeingSaved = documentRevisionRef.current;
      setIsDocumentSaving(true);
      void (async () => {
        try {
          // A fixed interval also captures continuous editing, which can keep
          // postponing the ordinary idle staging timer.
          await waitForBackendOperations();
          if (loadingDocumentRef.current || !loadedRef.current || !documentDirtyRef.current) return;
          await stageCurrentCanvas(true);
          const saved = await createCanvasSnapshot("automatic");
          setDocumentFileSize(saved.fileSize);
          if (documentRevisionRef.current === revisionBeingSaved) {
            documentDirtyRef.current = false;
            setIsDocumentDirty(false);
          }
        } catch (error) {
          addToast({
            title: "History snapshot failed",
            description: error instanceof Error ? error.message : String(error),
            severity: "error",
          });
        } finally {
          snapshotPendingRef.current = false;
          setIsDocumentSaving(false);
        }
      })();
    }, CANVAS_SNAPSHOT_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [addToast, stageCurrentCanvas]);

  useEffect(() => {
    const resume = (request: PendingEditorTransfer) => {
      request.cancelled = true;
      if (transferRef.current !== request) return;
      transferRef.current = null;
      loadingDocumentRef.current = false;
      setIsNavigating(false);
      setIsTransferring(false);
      setIsDocumentSaving(false);
    };
    const unsubscribe = subscribeRuntimeEvents((event) => {
      if (event.stream !== "editor") return;
      const { requestId } = event.data as { requestId: string };
      if (event.name === "transfer-cancelled") {
        const request = transferRef.current;
        if (request?.id === requestId) resume(request);
        return;
      }
      if (event.name !== "save-request" || transferRef.current) return;
      if (loadingDocumentRef.current) {
        void finishEditorTransfer(requestId, "The other session is opening a canvas. Try again in a moment.").catch(
          (error: unknown) => {
            console.error("Could not decline the canvas transfer", error);
          }
        );
        return;
      }
      const request: PendingEditorTransfer = { id: requestId, cancelled: false };
      transferRef.current = request;
      setIsTransferring(true);
      setIsDocumentSaving(true);
      void (async () => {
        try {
          if (!editorRef.current || !loadedRef.current)
            throw new Error("The canvas is still opening. Try again in a moment.");
          await prepareCanvasForSave();
          if (request.cancelled) return;
          await finishEditorTransfer(request.id);
          if (!request.cancelled) {
            documentDirtyRef.current = false;
            setIsDocumentDirty(false);
          }
          // Stay frozen until the server confirms transfer or cancellation.
        } catch (error) {
          if (request.cancelled) return;
          const message = error instanceof Error ? error.message : String(error);
          addToast({ title: "Could not transfer canvas", description: message, severity: "error" });
          // A lost HTTP response can follow a successful save. Keep editing
          // paused until the server confirms cancellation or ownership changes.
          void finishEditorTransfer(request.id, message).catch((reportError: unknown) => {
            console.error("Could not report the failed canvas transfer", reportError);
          });
        }
      })();
    });
    return () => {
      unsubscribe();
      const request = transferRef.current;
      if (request) request.cancelled = true;
      transferRef.current = null;
    };
  }, [addToast, prepareCanvasForSave]);

  const loadDocument = useCallback(
    async (path: string) => {
      setIsLoadingCanvas(true);
      try {
        await prepareNavigation();
        const result = await loadLocalSessionPath(path);
        navigationCommittedRef.current = true;
        disconnectCanvas();
        window.location.assign(result.canvasUrl);
      } catch (error) {
        loadingDocumentRef.current = false;
        setIsNavigating(false);
        setIsLoadingCanvas(false);
        throw error;
      }
    },
    [prepareNavigation]
  );

  const newDocument = useCallback(
    async (options: SaveLocalSessionOptions) => {
      setIsLoadingCanvas(true);
      try {
        await prepareNavigation();
        const result = await newLocalSession(options, createEmptyCanvasJson());
        navigationCommittedRef.current = true;
        disconnectCanvas();
        window.location.assign(result.canvasUrl);
        return result;
      } catch (error) {
        loadingDocumentRef.current = false;
        setIsNavigating(false);
        setIsLoadingCanvas(false);
        throw error;
      }
    },
    [prepareNavigation]
  );

  useEffect(() => {
    if (connection.status === "ready" || !transferRef.current) return;
    transferRef.current.cancelled = true;
    transferRef.current = null;
    loadingDocumentRef.current = false;
    setIsNavigating(false);
    setIsTransferring(false);
    setIsDocumentSaving(false);
  }, [connection.status]);

  useEffect(() => {
    editorRef.current?.updateInstanceState({
      isReadonly:
        (!loadedRef.current && !showLoadingOverlay) ||
        (isNavigating && !isRestoring && !isLoadingCanvas) ||
        (connection.status !== "ready" && !isLoadingCanvas && !isRestoring),
    });
    if (connection.status === "ready" && loadedRef.current && !isNavigating) {
      void stageCurrentCanvas().catch((error: unknown) => {
        addToast({
          title: "Could not stage changes",
          description: error instanceof Error ? error.message : String(error),
          severity: "error",
        });
      });
    }
  }, [isNavigating, isRestoring, isLoadingCanvas, showLoadingOverlay, connection.status, stageCurrentCanvas, addToast]);

  useEffect(() => {
    if (connection.status === "restarted" && !documentDirtyRef.current && !hasPendingBackendOperations()) {
      window.location.reload();
    }
  }, [connection.status]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!editorToken() || navigationCommittedRef.current) return;
      if (!documentDirtyRef.current && !hasPendingBackendOperations()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, []);

  useEffect(() => {
    const handleSave = async (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      await saveCurrentSession();
    };
    window.addEventListener("keydown", handleSave);
    return () => window.removeEventListener("keydown", handleSave);
  }, [saveCurrentSession]);

  useEffect(() => {
    const handlePageHide = () => {
      if (loadingDocumentRef.current || !loadedRef.current) return;
      if (!editorToken()) {
        disconnectCanvas();
        return;
      }
      void stageCurrentCanvas()
        .catch((error) => console.error("Could not stage Kavla canvas before closing", error))
        .then(() => closeLocalSession())
        .catch((error) => console.error("Could not save canvas before closing", error))
        .finally(disconnectCanvas);
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, [stageCurrentCanvas]);

  const onMount = useCallback(
    async (editor: Editor) => {
      editorRef.current = editor;
      for (const cleanup of shapeSideEffectCleanupRef.current) cleanup();
      shapeSideEffectCleanupRef.current = [excludeConnectorsFromSelection(editor)];
      applyCanvasPreferences(editor);
      rightDragCleanupRef.current?.();
      rightDragCleanupRef.current = enableRightClickDragPan(editor);
      editor.registerExternalAssetHandler("url", getBookmarkAsset);

      if (session && loadedStoreRef.current !== editor.store) {
        loadedRef.current = false;
        const isNewDocument = !session.canvasJson;
        try {
          if (session.canvasJson)
            loadCanvasJson(editor, session.canvasJson, (description) =>
              addToast({ title: "Document opened with recovery", description, severity: "warning", keepOpen: true })
            );
          loadedStoreRef.current = editor.store;
          loadedRef.current = true;
          setLoadError(null);
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
        try {
          if (!loadedRef.current) throw new Error("Canvas loading failed. Use History to recover a snapshot.");
          await stageCurrentCanvas();
          if (isNewDocument) {
            const savedDocument = await saveLocalSession();
            setDocumentFileSize(savedDocument?.fileSize ?? null);
          }
        } catch (error) {
          addToast({
            title: "Could not stage changes",
            description: error instanceof Error ? error.message : String(error),
            severity: "error",
          });
        }
      }
      if (editor.isDisposed || editorRef.current !== editor) return;
      editor.updateInstanceState({
        isReadonly: !loadedRef.current || getCanvasConnection().status !== "ready" || loadingDocumentRef.current,
      });

      shapeSideEffectCleanupRef.current.push(
        registerPythonLifecycle(editor),
        registerAutoPlacement(editor, () => loadedRef.current && !loadingDocumentRef.current),
        editor.sideEffects.registerAfterDeleteHandler("shape", (shape) => {
          if (loadingDocumentRef.current || !loadedRef.current) return;
          handleLocalShapeDeleted(editor, shape, deleteShapes);
        }),
        editor.sideEffects.registerBeforeCreateHandler("shape", (shape) => {
          if (loadingDocumentRef.current || !loadedRef.current) return shape;
          let nextShape = shape;
          if ("name" in nextShape.props && typeof nextShape.props.name === "string") {
            nextShape = {
              ...nextShape,
              props: {
                ...nextShape.props,
                name:
                  nextShape.type === "knob"
                    ? getUniqueKnobName(editor, nextShape.props.name)
                    : getUniqueName(editor, nextShape.props.name),
              },
            };
          }

          if (!isQueryNode(nextShape)) return nextShape;
          const python = isPythonShape(nextShape);
          return {
            ...nextShape,
            ...(python
              ? {
                  meta: {
                    ...nextShape.meta,
                    nativeQueryRevision: null,
                    pythonInputIds: [],
                    pythonExports: [],
                    pythonExportVersion: null,
                  },
                }
              : {}),
            props: {
              ...nextShape.props,
              inactiveUpstreamShapeIds: [],
              ...(python
                ? {
                    isDirty: true,
                    query: null,
                    queryStartTime: null,
                    runnerName: null,
                    lastRunStats: null,
                    outputSchema: null,
                    columnStats: null,
                    output: "",
                    errorLine: null,
                  }
                : {}),
              linkedTableId: null,
              error: null,
              isRunning: false,
              downstreamShapeIds: null,
              upstreamShapeIds: null,
              stale: false,
            },
          };
        })
      );

      storeCleanupRef.current?.();
      const queueCanvasStage = () => {
        if (!session || !loadedRef.current || loadingDocumentRef.current) return;
        documentRevisionRef.current += 1;
        documentDirtyRef.current = true;
        setIsDocumentDirty(true);
        if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
          saveTimerRef.current = null;
          void stageCurrentCanvas().catch((error) => {
            addToast({
              title: "Could not stage changes",
              description: error instanceof Error ? error.message : String(error),
              severity: "error",
            });
          });
        }, CANVAS_STAGE_IDLE_MS);
      };
      const cleanupDocumentListener = editor.store.listen(queueCanvasStage, {
        source: "user",
        scope: "document",
      });
      window.addEventListener("kavla:python-environment-changed", queueCanvasStage);
      storeCleanupRef.current = () => {
        window.removeEventListener("kavla:python-environment-changed", queueCanvasStage);
        cleanupDocumentListener();
      };
      setIsCanvasReady(true);
    },
    [addToast, deleteShapes, session, stageCurrentCanvas]
  );

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      storeCleanupRef.current?.();
      rightDragCleanupRef.current?.();
      for (const cleanup of shapeSideEffectCleanupRef.current) cleanup();
      shapeSideEffectCleanupRef.current = [];
    };
  }, []);

  return (
    <>
      <LocalCanvasMount
        documentFileSize={documentFileSize}
        isDocumentDirty={isDocumentDirty}
        isDocumentSaving={isDocumentSaving}
        onLoadDocument={loadDocument}
        onMount={onMount}
        onNewDocument={newDocument}
        onRenameDocument={renameCurrentSession}
        onSaveDocument={saveCurrentSession}
        session={session}
      />
      {showLoadingOverlay && (
        <div
          ref={loadingOverlayRef}
          tabIndex={-1}
          className="fixed inset-0 z-[900000] flex items-center justify-center bg-[#f8f7f4]/10 outline-none"
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onWheel={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg border-2 border-black bg-violet-300 px-4 py-3 text-sm font-bold text-black shadow-[4px_4px_0_0_#000]"
          >
            <Loader2 size={18} className="animate-spin" aria-hidden="true" />
            {isRestoring ? "Restoring canvas…" : "Loading canvas…"}
          </div>
        </div>
      )}
      {loadError && !showHistory && (
        <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-[#f8f7f4]/95 p-8">
          <div className="max-w-xl rounded-xl border-4 border-black bg-yellow-100 p-6">
            <h1 className="font-black">Could not load canvas</h1>
            <p className="my-3 text-sm">{loadError}</p>
            <button
              className="rounded border-2 border-black bg-white px-3 py-2 font-bold"
              onClick={() => setShowHistory(true)}
            >
              Open History
            </button>
          </div>
        </div>
      )}
      {showHistory && editorRef.current && (
        <LocalHistoryDialog
          documentName={session?.documentName ?? "Canvas"}
          onClose={() => setShowHistory(false)}
          onRestore={restoreSnapshot}
        />
      )}
      {isTransferring && (
        <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-[#f8f7f4]/95 p-8">
          <div className="rounded-xl border-4 border-black bg-blue-100 p-6 font-bold">
            Saving your changes before opening this canvas in another session…
          </div>
        </div>
      )}
    </>
  );
}

function LocalCanvasMount({
  documentFileSize,
  isDocumentDirty,
  isDocumentSaving,
  onLoadDocument,
  onMount,
  onNewDocument,
  onRenameDocument,
  onSaveDocument,
  session,
}: {
  documentFileSize: number | null;
  isDocumentDirty: boolean;
  isDocumentSaving: boolean;
  onLoadDocument: (path: string) => Promise<void>;
  onMount: (editor: Editor) => void | Promise<void>;
  onNewDocument: (options: SaveLocalSessionOptions) => Promise<SaveLocalSessionResult>;
  onRenameDocument: (name: string) => Promise<void>;
  onSaveDocument: () => Promise<void>;
  session: KavlaLocalSession | null;
}) {
  const components = useLocalComponents({
    fileSize: documentFileSize,
    documentName: session?.documentName ?? "Local canvas",
    documentsAvailable: session !== null,
    isDocumentDirty,
    isDocumentSaving,
    onLoadDocument,
    onNewDocument,
    onRenameDocument,
    onSaveDocument,
  });
  const bindingUtils = useMemo(() => [KavlaArrowBindingUtil], []);

  return (
    <AgentChatLayout>
      <VisualizationProvider documentId={session?.documentId ?? null}>
        <Tldraw
          onMount={(editor) => void onMount(editor)}
          shapeUtils={localShapeUtils}
          bindingUtils={bindingUtils}
          tools={customTools}
          overrides={localUiOverrides}
          components={components}
          assetUrls={customAssetUrls}
          assets={localAssetStore}
          options={{ actionShortcutsLocation: "menu", maxPages: 1 }}
        >
          <CanvasFrameStats documentId={session?.documentId} />
          <QueryScheduler />
        </Tldraw>
      </VisualizationProvider>
    </AgentChatLayout>
  );
}

function CanvasUnavailable({
  message,
  canChoose,
  canTransfer = false,
}: {
  message: string;
  canChoose: boolean;
  canTransfer?: boolean;
}) {
  const [mode, setMode] = useState<"load" | "new" | null>(null);
  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-[#f8f7f4]/95 p-8">
      <div className="max-h-full max-w-xl overflow-y-auto rounded-xl border-4 border-black bg-yellow-100 p-6 shadow-[6px_6px_0_0_#000]">
        <h1 className="mb-2 text-xl font-black">Canvas unavailable</h1>
        <p className="font-mono text-sm">{message}</p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            className="rounded border-2 border-black bg-white px-3 py-1 font-bold"
            onClick={() => window.location.reload()}
          >
            Retry
          </button>
          {canTransfer && (
            <button
              className="rounded border-2 border-black bg-blue-100 px-3 py-1 font-bold"
              onClick={saveAndOpenCanvas}
            >
              Save and open here
            </button>
          )}
          {canChoose && (
            <>
              <button
                className="rounded border-2 border-black bg-green-100 px-3 py-1 font-bold"
                onClick={() => setMode("load")}
              >
                Open
              </button>
              <button
                className="rounded border-2 border-black bg-yellow-200 px-3 py-1 font-bold"
                onClick={() => setMode("new")}
              >
                New
              </button>
            </>
          )}
        </div>
        {canTransfer && (
          <p className="mt-3 text-sm">
            The other session will save its latest changes and uploads before this canvas opens here. If it cannot save
            or respond, it keeps the canvas.
          </p>
        )}
        {mode && (
          <LocalSaveDialog
            documentName="Canvas"
            mode={mode}
            onClose={() => setMode(null)}
            onLoad={async (path) => {
              const result = await loadLocalSessionPath(path);
              disconnectCanvas();
              window.location.assign(result.canvasUrl);
            }}
            onSave={async (options) => {
              const result = await newLocalSession(options, createEmptyCanvasJson());
              disconnectCanvas();
              window.location.assign(result.canvasUrl);
              return result;
            }}
          />
        )}
      </div>
    </div>
  );
}

export default function LocalKavlaApp() {
  const connection = useCanvasConnection();
  const [session, setSession] = useState<KavlaLocalSession | null>(null);
  const [initializationError, setInitializationError] = useState<string | null>(null);

  useEffect(() => {
    const preferences = { ...getUserPreferences(), colorScheme: "light" as const, locale: "en" };
    setUserPreferences(preferences);
    connectCanvas();
  }, []);

  useEffect(() => {
    if (connection.status === "transferred") {
      clearLocalSession();
      setSession(null);
    }
  }, [connection.status]);

  useEffect(() => {
    if (connection.status === "restarted" && !session) window.location.reload();
  }, [connection.status, session]);

  useEffect(() => {
    if (connection.status !== "ready" || session) return;
    let cancelled = false;
    discoverLocalSession()
      .then((nextSession) => {
        if (!cancelled) setSession(nextSession);
      })
      .catch((error: unknown) => {
        if (!cancelled) setInitializationError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [connection.status, session]);

  if (initializationError) return <CanvasUnavailable message={initializationError} canChoose />;
  if (!session) {
    if (connection.status === "blocked" || connection.status === "transferred" || connection.status === "restarted")
      return <CanvasUnavailable message={connection.message} canChoose canTransfer={connection.status === "blocked"} />;
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-[#f8f7f4]">
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border-2 border-black bg-violet-300 px-4 py-3 text-sm font-bold text-black shadow-[4px_4px_0_0_#000]"
        >
          <Loader2 size={18} className="animate-spin" aria-hidden="true" />
          Loading canvas…
        </div>
      </div>
    );
  }
  return (
    <div className="fixed inset-0">
      <LocalServerProvider>
        <SessionLifecycle session={session} />
      </LocalServerProvider>
      {connection.status !== "ready" && <CanvasUnavailable message={connection.message} canChoose={false} />}
    </div>
  );
}
