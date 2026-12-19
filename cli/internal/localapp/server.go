package localapp

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/aleda145/kavla/cli/internal/agent"
	"github.com/aleda145/kavla/cli/internal/compute"
	kavlaconfig "github.com/aleda145/kavla/cli/internal/config"
	"github.com/aleda145/kavla/cli/internal/logging"
	"github.com/aleda145/kavla/cli/internal/python"
	"github.com/aleda145/kavla/cli/internal/runner"
	"github.com/aleda145/kavla/cli/internal/session"
	"github.com/aleda145/kavla/cli/internal/sources"
	"github.com/apache/arrow/go/v14/arrow/array"
	"github.com/apache/arrow/go/v14/arrow/ipc"
	"github.com/google/uuid"
)

const maxCLIOutputLines = 50

type cliOutputLine struct {
	Line      string `json:"line"`
	Timestamp int64  `json:"timestamp"`
}

type transientResult struct {
	path       string
	descriptor BlobDescriptor
}

type cliRuntimeEvent struct {
	name string
	data interface{}
}

type Server struct {
	canvasHandler    http.Handler
	canvases         *canvasRegistry
	canvasName       string
	editorMu         sync.Mutex
	idleComputeTimer *time.Timer // Protected by editorMu.
	ownerCancel      context.CancelFunc
	ownerRevoked     chan struct{}
	ownerEvents      chan cliRuntimeEvent
	transferMu       sync.Mutex
	transfer         *editorTransfer
	ownerMu          sync.RWMutex
	ownerContext     context.Context
	ownerToken       string
	ownerClient      string
	ownerGeneration  uint64
	runtimeID        string
	connections      sync.WaitGroup

	documentGate sync.RWMutex
	document     *Document
	assets       fs.FS
	verbose      bool
	versionMu    sync.RWMutex
	versionInfo  versionInfo

	listener         net.Listener
	http             *http.Server
	baseURL          string
	queries          *session.Session
	queriesMu        sync.RWMutex
	statsDir         string
	pythonGate       chan struct{}
	pythonEditor     python.LanguageServer
	transientDir     string
	transientMu      sync.Mutex
	transientResults map[string]transientResult

	eventMu               sync.Mutex
	eventSubscribers      map[chan cliRuntimeEvent]struct{}
	outputMu              sync.Mutex
	output                []cliOutputLine
	documentChangeMu      sync.RWMutex
	documentChangeHandler func(string, string)
	workerMu              sync.Mutex
	workers               sync.WaitGroup
	closing               bool
	reconfiguring         bool
	sourceConfigMu        sync.Mutex
	shutdownOnce          sync.Once

	agentMu            sync.Mutex
	agentAuthMu        sync.Mutex
	agentAuthMode      string
	agentAPIKey        string
	apiProvider        agent.APIConfig
	agentConfigPath    string
	agentAuthChanging  bool
	agentJournalMu     sync.Mutex
	agentRun           *agentRunState
	agentHistory       []*agentRunState
	agentClient        agent.Runtime
	agentStatus        agent.Status
	agentContext       context.Context
	agentCancel        context.CancelFunc
	agentStarting      bool
	agentActiveThread  string
	agentActiveTurn    string
	agentToolRequests  map[string]json.RawMessage
	agentModels        []agent.Model
	agentThreads       map[string]struct{}
	agentToolCallCount int
	agentEventMu       sync.Mutex
	agentSubscribers   map[chan cliRuntimeEvent]struct{}
}

// SetDocumentChangeHandler registers a callback for successful document
// switches and renames. The desktop app uses it to keep its native title in
// sync with the active canvas.
func (s *Server) SetDocumentChangeHandler(handler func(documentName, documentPath string)) {
	s.documentChangeMu.Lock()
	s.documentChangeHandler = handler
	s.documentChangeMu.Unlock()
}

func (s *Server) notifyDocumentChanged() {
	documentName := s.document.Manifest().DocumentName
	documentPath := s.document.Path()
	owner := s
	if s.canvases != nil {
		owner = s.canvases.root
	}
	owner.documentChangeMu.RLock()
	handler := owner.documentChangeHandler
	owner.documentChangeMu.RUnlock()
	if handler != nil {
		handler(documentName, documentPath)
	}
}

func NewServer(document *Document, assets fs.FS, sources map[string]kavlaconfig.SourceConfig, verbose bool) (*Server, error) {
	configPath, err := kavlaconfig.GetConfigPath()
	if err != nil {
		return nil, err
	}
	transientDir, err := os.MkdirTemp("", "kavla-query-results-*")
	if err != nil {
		return nil, fmt.Errorf("create temporary query result directory: %w", err)
	}
	if err := os.Chmod(transientDir, 0700); err != nil {
		_ = os.RemoveAll(transientDir)
		return nil, fmt.Errorf("secure temporary query result directory: %w", err)
	}
	server := &Server{
		document:          document,
		runtimeID:         uuid.NewString(),
		assets:            assets,
		verbose:           verbose,
		pythonGate:        make(chan struct{}, 1),
		transientDir:      transientDir,
		statsDir:          filepath.Join(filepath.Dir(configPath), "duckdb-stats"),
		transientResults:  make(map[string]transientResult),
		eventSubscribers:  make(map[chan cliRuntimeEvent]struct{}),
		agentStatus:       agent.Status{State: "checking", Message: "Preparing Agent connection…"},
		agentToolRequests: make(map[string]json.RawMessage),
		agentThreads:      make(map[string]struct{}),
		agentSubscribers:  make(map[chan cliRuntimeEvent]struct{}),
	}
	querySession := server.newQuerySession(document, sources)
	server.queries = querySession
	if err := server.loadAgentConfig(); err != nil {
		_ = os.RemoveAll(transientDir)
		return nil, err
	}
	if err := querySession.StartLazy(); err != nil {
		_ = os.RemoveAll(transientDir)
		return nil, fmt.Errorf("start local query session: %w", err)
	}
	if err := server.restoreUploads(context.Background(), querySession); err != nil {
		_ = querySession.Close()
		_ = os.RemoveAll(transientDir)
		return nil, err
	}
	server.watchSourceStatuses(querySession)
	if err := server.loadAgentRuns(); err != nil {
		_ = querySession.Close()
		_ = os.RemoveAll(transientDir)
		return nil, fmt.Errorf("load agent run history: %w", err)
	}
	document.mu.Lock()
	document.archiveOutput = server.writeCLIOutput
	document.mu.Unlock()
	server.startAgentDetection()
	server.canvasHandler = server.routes()
	return server, nil
}

func (s *Server) newQuerySession(document *Document, sources map[string]kavlaconfig.SourceConfig) *session.Session {
	document.mu.RLock()
	workingDir, originalName := document.workingDir, document.nameLocked()
	documentID := document.manifest.DocumentID
	if documentID == "" {
		documentID = document.path
	}
	document.mu.RUnlock()
	querySession := session.NewWithAllowedDirectories(sources, []string{s.transientDir, workingDir})
	if s.statsDir != "" {
		querySession.StatsHistoryPath = filepath.Join(s.statsDir, fmt.Sprintf("%x.jsonl", sha256.Sum256([]byte(documentID))))
	}
	logf := func(format string, args ...interface{}) {
		// The working copy survives renames and is replaced on a canvas switch.
		// Keep late logs from the outgoing worker attributed to its own canvas.
		canvas := originalName
		s.document.mu.RLock()
		if s.document.workingDir == workingDir {
			canvas = s.document.nameLocked()
		}
		s.document.mu.RUnlock()
		s.writeCLIOutput(fmt.Sprintf("(%s) %s", canvas, fmt.Sprintf(format, args...)))
	}
	querySession.OnWorkerFailure = func(failure compute.WorkerFailure) {
		s.document.mu.RLock()
		defer s.document.mu.RUnlock()
		if s.document.workingDir == workingDir {
			s.broadcastRuntimeEvent(cliRuntimeEvent{name: "duckdb-worker-failure", data: failure})
		}
	}
	querySession.SetLogger(logf)
	if s.verbose {
		querySession.SetVerboseLogger(logf)
	}
	return querySession
}

func (s *Server) logCLIOutput(format string, args ...interface{}) {
	message := fmt.Sprintf(format, args...)
	if s.document != nil {
		message = fmt.Sprintf("(%s) %s", s.document.name(), message)
	}
	s.writeCLIOutput(message)
}

func (s *Server) writeCLIOutput(message string) {
	s.outputMu.Lock()
	defer s.outputMu.Unlock()
	now := time.Now()
	line := logging.Entry(now, message)
	fmt.Println(line)
	entry := cliOutputLine{Line: line, Timestamp: now.UnixMilli()}
	s.output = append(s.output, entry)
	if len(s.output) > maxCLIOutputLines {
		s.output = append([]cliOutputLine(nil), s.output[len(s.output)-maxCLIOutputLines:]...)
	}
	s.broadcastRuntimeEvent(cliRuntimeEvent{name: "output", data: entry})
}

func (s *Server) broadcastRuntimeEvent(event cliRuntimeEvent) {
	s.eventMu.Lock()
	defer s.eventMu.Unlock()
	for subscriber := range s.eventSubscribers {
		select {
		case subscriber <- event:
		default:
			delete(s.eventSubscribers, subscriber)
			close(subscriber)
		}
	}
}

func (s *Server) closeRuntimeSubscribers() {
	s.eventMu.Lock()
	defer s.eventMu.Unlock()
	for subscriber := range s.eventSubscribers {
		delete(s.eventSubscribers, subscriber)
		close(subscriber)
	}
}

func (s *Server) cliOutputHistory() []cliOutputLine {
	s.outputMu.Lock()
	defer s.outputMu.Unlock()
	return append([]cliOutputLine(nil), s.output...)
}

func (s *Server) Start(host string, port int, fallbackIfPortIsBusy bool) (string, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return "", fmt.Errorf("listen host is required")
	}
	if port < 1 || port > 65535 {
		return "", fmt.Errorf("listen port must be between 1 and 65535")
	}
	listenAddress := net.JoinHostPort(host, fmt.Sprintf("%d", port))
	listener, err := net.Listen("tcp", listenAddress)
	usedFallbackPort := false
	if err != nil {
		addressInUse := errors.Is(err, syscall.EADDRINUSE)
		if runtime.GOOS == "windows" {
			// Winsock's WSAEADDRINUSE differs from Go's POSIX EADDRINUSE.
			addressInUse = errors.Is(err, syscall.Errno(10048))
		}
		if !fallbackIfPortIsBusy || !addressInUse {
			return "", fmt.Errorf("listen on %s: %w", listenAddress, err)
		}
		listener, err = net.Listen("tcp", net.JoinHostPort(host, "0"))
		if err != nil {
			return "", fmt.Errorf("listen on an available port after %s was busy: %w", listenAddress, err)
		}
		usedFallbackPort = true
	}
	tcpAddress, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		_ = listener.Close()
		return "", fmt.Errorf("resolve TCP listener address %s", listener.Addr())
	}
	actualPort := tcpAddress.Port
	if usedFallbackPort {
		s.logCLIOutput("Default port %d is already in use, using port %d", port, actualPort)
	}
	internalHost := host
	advertisedHost := host
	if ip := net.ParseIP(host); ip != nil && ip.IsUnspecified() {
		advertisedHost = "localhost"
		if ip.To4() != nil {
			internalHost = "127.0.0.1"
		} else {
			internalHost = "::1"
		}
	}
	var handler http.Handler = http.HandlerFunc(s.handleStatic)
	if s.document != nil {
		registry, err := newCanvasRegistry(s)
		if err != nil {
			_ = listener.Close()
			return "", err
		}
		handler = registry
	}
	s.listener = listener
	s.baseURL = "http://" + net.JoinHostPort(internalHost, fmt.Sprintf("%d", actualPort))
	s.http = &http.Server{
		Handler:           s.securityHeaders(handler),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	if s.document != nil {
		s.logCLIOutput("Opened canvas")
	}
	go func() {
		if err := s.http.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("Kavla local server stopped: %v", err)
		}
	}()
	launchURL := "http://" + net.JoinHostPort(advertisedHost, fmt.Sprintf("%d", actualPort))
	return launchURL + s.canvasURL(), nil
}

func (s *Server) Close(ctx context.Context) error {
	var closeErr error
	s.shutdownOnce.Do(func() {
		if s.canvases != nil && s.canvases.root == s {
			closeErr = s.canvases.closeOthers(ctx)
		}
		s.workerMu.Lock()
		s.closing = true
		s.workerMu.Unlock()
		s.editorMu.Lock()
		s.cancelIdleComputeLocked()
		s.editorMu.Unlock()

		s.closeRuntimeSubscribers()
		s.closeAgentSubscribers()
		s.closeAgent()
		s.queriesMu.RLock()
		s.queries.Cancel()
		s.queriesMu.RUnlock()
		if s.http != nil {
			if err := s.http.Shutdown(ctx); closeErr == nil && err != nil {
				closeErr = err
			}
		}
		s.workers.Wait()
		s.pythonEditor.Close()
		s.connections.Wait()
		if err := s.queries.Close(); closeErr == nil && err != nil {
			closeErr = err
		}

		if err := s.document.Save(); err != nil {
			closeErr = errors.Join(closeErr, fmt.Errorf("save %s (working copy retained at %s): %w", s.document.Path(), s.document.workingDir, err))
			return
		}
		if err := s.document.CleanupWorkingCopy(); closeErr == nil && err != nil {
			closeErr = err
		}
		if err := os.RemoveAll(s.transientDir); closeErr == nil && err != nil {
			closeErr = fmt.Errorf("remove temporary query results: %w", err)
		}
		if closeErr == nil {
			s.logCLIOutput("Closed canvas")
		}
	})
	return closeErr
}

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/session/python", s.handlePythonEnvironment)
	mux.HandleFunc("PUT /api/session/python", s.sameOriginMutation(s.handlePythonEnvironment))
	mux.HandleFunc("POST /api/session/python/editor", s.sameOriginMutation(s.handlePythonEditor))
	mux.HandleFunc("POST /api/session/python/restart", s.sameOriginMutation(s.handlePythonRestart))
	mux.HandleFunc("POST /api/session/python/analyze", s.sameOriginMutation(s.handlePythonAnalyze))
	mux.HandleFunc("POST /api/session/python/run", s.sameOriginMutation(s.handlePythonRun))
	mux.HandleFunc("POST /api/session/uploads", s.sameOriginMutation(s.handleUpload))
	mux.HandleFunc("DELETE /api/session/uploads/{id}", s.sameOriginMutation(s.handleDeleteUpload))
	mux.HandleFunc("POST /api/session/compute", s.sameOriginMutation(s.handleCompute))
	mux.HandleFunc("POST /api/session/validate", s.sameOriginMutation(s.handleCompute))
	mux.HandleFunc("POST /api/session/query-estimate", s.sameOriginMutation(s.handleQueryEstimate))
	mux.HandleFunc("POST /api/session/widget-query", s.sameOriginMutation(s.handleCompute))
	mux.HandleFunc("GET /api/session", s.handleSession)
	mux.HandleFunc("GET /api/session/compute-stats", s.handleComputeStats)
	mux.HandleFunc("POST /api/session/frame-stats", s.sameOriginMutation(s.handleFrameStats))
	mux.HandleFunc("POST /api/session/compute-restart", s.sameOriginMutation(s.handleComputeRestart))
	mux.HandleFunc("GET /api/session/compute-settings", s.handleComputeSettings)
	mux.HandleFunc("PUT /api/session/compute-settings", s.sameOriginMutation(s.handleComputeSettings))
	mux.HandleFunc("GET /api/runtime/events", s.sameOriginMutation(s.handleRuntimeEvents))
	mux.HandleFunc("PUT /api/session/document", s.sameOriginMutation(s.handleDocument))
	mux.HandleFunc("PUT /api/session/undo", s.sameOriginMutation(s.handleUndo))
	mux.HandleFunc("GET /api/session/snapshots", s.handleListSnapshots)
	mux.HandleFunc("GET /api/session/snapshots/{id}", s.handleReadSnapshot)
	mux.HandleFunc("GET /api/session/snapshots/{id}/download", s.handleDownloadSnapshot)
	mux.HandleFunc("POST /api/session/snapshots/{id}/restore", s.sameOriginMutation(s.handleRestoreSnapshot))
	mux.HandleFunc("PUT /api/session/snapshots/settings", s.sameOriginMutation(s.handleHistoryLimit))
	mux.HandleFunc("POST /api/session/snapshots", s.sameOriginMutation(s.handleCreateSnapshot))
	mux.HandleFunc("POST /api/session/transfer", s.sameOriginMutation(s.handleEditorTransferResult))
	mux.HandleFunc("POST /api/session/save", s.sameOriginMutation(s.handleSave))
	mux.HandleFunc("POST /api/session/save-as", s.sameOriginMutation(s.handleSaveAs))
	mux.HandleFunc("POST /api/session/rename", s.sameOriginMutation(s.handleRename))
	mux.HandleFunc("GET /api/session/directories", s.handleDirectories)
	mux.HandleFunc("POST /api/session/load-path", s.sameOriginMutation(s.handleLoadPath))
	mux.HandleFunc("POST /api/session/new", s.sameOriginMutation(s.handleNew))
	mux.HandleFunc("GET /api/cli/sources", s.handleGetCLISources)
	mux.HandleFunc("GET /api/cli/sources/{name}/tables", s.handleGetSourceTables)
	mux.HandleFunc("POST /api/cli/source-schema", s.sameOriginMutation(s.handleGetSourceSchema))
	mux.HandleFunc("POST /api/cli/source-stats", s.sameOriginMutation(s.handleGetSourceStats))
	mux.HandleFunc("POST /api/cli/source-export", s.sameOriginMutation(s.handleExportSourceTable))
	mux.HandleFunc("GET /api/cli/events", s.handleCLIEvents)
	mux.HandleFunc("POST /api/cli/sources", s.sameOriginMutation(s.handleCreateCLISource))
	mux.HandleFunc("PUT /api/cli/sources/{name}", s.sameOriginMutation(s.handleUpdateCLISource))
	mux.HandleFunc("DELETE /api/cli/sources/{name}", s.sameOriginMutation(s.handleDeleteCLISource))
	mux.HandleFunc("GET /api/cli/source-paths", s.handleCLISourcePaths)
	mux.HandleFunc("GET /api/agent/events", s.handleAgentEvents)
	mux.HandleFunc("GET /api/agent/auth", s.handleAgentAuth)
	mux.HandleFunc("POST /api/agent/auth", s.sameOriginMutation(s.handleAgentAuth))
	mux.HandleFunc("POST /api/agent/tool-claims", s.sameOriginMutation(s.handleAgentToolClaim))
	mux.HandleFunc("POST /api/agent/generate-lens", s.sameOriginMutation(s.handleAgentGenerateLens))
	mux.HandleFunc("POST /api/agent/prompts", s.sameOriginMutation(s.handleAgentPrompt))
	mux.HandleFunc("POST /api/agent/cancel", s.sameOriginMutation(s.handleAgentCancel))
	mux.HandleFunc("POST /api/agent/tool-results", s.sameOriginMutation(s.handleAgentToolResult))
	mux.HandleFunc("POST /api/agent/retry", s.sameOriginMutation(s.handleAgentRetry))
	mux.HandleFunc("POST /api/session/close", s.sameOriginMutation(s.handleSave))
	mux.HandleFunc("GET /api/session/blobs/{id}", s.handleGetBlob)
	mux.HandleFunc("GET /api/session/query-results/{id}", s.handleGetTransientResult)
	mux.HandleFunc("POST /api/session/queries", s.sameOriginMutation(s.handleQuery))
	mux.HandleFunc("POST /api/session/queries/{shapeId}/export", s.sameOriginMutation(s.handleExportQueryResult))
	mux.HandleFunc("DELETE /api/session/queries/{shapeId}", s.sameOriginMutation(s.handleCancelQuery))
	mux.HandleFunc("GET /api/session/queries/{shapeId}/rows", s.handleQueryResultPage)
	mux.HandleFunc("DELETE /api/session/queries/{shapeId}/result", s.sameOriginMutation(s.handleDropQueryResult))
	mux.HandleFunc("POST /api/session/blobs/delete-for-shapes", s.sameOriginMutation(s.handleDeleteBlobsForShapes))
	mux.HandleFunc("PUT /api/session/blobs/{id}", s.sameOriginMutation(s.handlePutBlob))
	mux.HandleFunc("DELETE /api/session/blobs/{id}", s.sameOriginMutation(s.handleDeleteBlob))
	mux.HandleFunc("/", s.handleStatic)
	return s.securityHeaders(s.logAPIRequests(mux, s.documentRequests(mux)))
}

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		// Allow external requests to any origin, including generated Lens assets and modules.
		// Lens compiles user-visible React code with Function; WASM permission alone does not allow it.
		w.Header().Set("Content-Security-Policy", "default-src 'self' * data: blob:; base-uri 'none'; object-src * data: blob:; frame-src * data: blob:; script-src 'self' * data: blob: 'wasm-unsafe-eval' 'unsafe-eval'; style-src 'self' * data: blob: 'unsafe-inline'; img-src 'self' * data: blob:; media-src 'self' * data: blob:; font-src 'self' * data: blob:; connect-src 'self' * data: blob: ws: wss:; worker-src 'self' * data: blob:")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		// Permit external no-cors resources while retaining cross-origin isolation.
		w.Header().Set("Cross-Origin-Embedder-Policy", "credentialless")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) sameOriginMutation(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !hasSameRequestOrigin(r) {
			http.Error(w, "invalid request origin", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func hasSameRequestOrigin(r *http.Request) bool {
	origin, err := url.Parse(r.Header.Get("Origin"))
	if err != nil || (origin.Scheme != "http" && origin.Scheme != "https") {
		return false
	}
	if origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" {
		return false
	}
	return strings.EqualFold(origin.Host, r.Host)
}

func (s *Server) handleSession(w http.ResponseWriter, _ *http.Request) {
	s.writeSession(w, "")
}

func (s *Server) writeSession(w http.ResponseWriter, beforeRestoreID string) {
	manifest := s.document.Manifest()
	canvas := s.document.CanvasJSON()
	undo := s.document.UndoJSON()
	fileSize, err := currentDocumentFileSize(s.document.Path())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	response := struct {
		DocumentID              string           `json:"documentId"`
		DocumentName            string           `json:"documentName"`
		FileSize                int64            `json:"fileSize"`
		CanvasJSON              *string          `json:"canvasJson"`
		UndoJSON                *string          `json:"undoJson"`
		BeforeRestoreSnapshotID string           `json:"beforeRestoreSnapshotId,omitempty"`
		Blobs                   []BlobDescriptor `json:"blobs"`
	}{
		DocumentID:              manifest.DocumentID,
		DocumentName:            manifest.DocumentName,
		FileSize:                fileSize,
		Blobs:                   manifest.Blobs,
		BeforeRestoreSnapshotID: beforeRestoreID,
	}
	if len(canvas) > 0 {
		value := string(canvas)
		response.CanvasJSON = &value
	}
	if len(undo) > 0 {
		value := string(undo)
		response.UndoJSON = &value
	}
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("encode session response: %v", err)
	}
}

func (s *Server) handleDocument(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 256<<20)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.document.StageCanvas(data); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleUndo(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.document.StageUndo(data); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSave(w http.ResponseWriter, r *http.Request) {
	if err := s.document.Save(); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if r.URL.Path == "/api/session/close" {
		s.logCLIOutput("Saved canvas on close")
	}
	s.writeSavedDocumentResponse(w)
}

func currentDocumentFileSize(documentPath string) (int64, error) {
	info, err := os.Stat(documentPath)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("inspect Kavla document size: %w", err)
	}
	return info.Size(), nil
}

func (s *Server) writeSavedDocumentResponse(w http.ResponseWriter) {
	fileSize, err := currentDocumentFileSize(s.document.Path())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	manifest := s.document.Manifest()
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"path":         s.document.Path(),
		"documentName": manifest.DocumentName,
		"fileSize":     fileSize,
		"canvasUrl":    s.canvasURL(),
	})
}

func (s *Server) handleDirectories(w http.ResponseWriter, r *http.Request) {
	requestedPath := r.URL.Query().Get("path")
	if requestedPath == "" {
		requestedPath = filepath.Dir(s.document.Path())
	} else if !filepath.IsAbs(requestedPath) {
		http.Error(w, "directory path must be absolute", http.StatusBadRequest)
		return
	}
	requestedPath = filepath.Clean(requestedPath)
	info, err := os.Stat(requestedPath)
	if err != nil {
		http.Error(w, "could not open directory: "+err.Error(), http.StatusBadRequest)
		return
	}
	if !info.IsDir() {
		http.Error(w, "selected path is not a directory", http.StatusBadRequest)
		return
	}
	directoryEntries, err := os.ReadDir(requestedPath)
	if err != nil {
		http.Error(w, "could not list directory: "+err.Error(), http.StatusForbidden)
		return
	}

	type directoryEntry struct {
		Name string `json:"name"`
		Path string `json:"path"`
		Type string `json:"type"`
	}
	entries := make([]directoryEntry, 0, len(directoryEntries))
	for _, entry := range directoryEntries {
		entryPath := filepath.Join(requestedPath, entry.Name())
		entryInfo, err := os.Stat(entryPath)
		if err != nil {
			continue
		}
		if entryInfo.IsDir() {
			entries = append(entries, directoryEntry{Name: entry.Name(), Path: entryPath, Type: "directory"})
			continue
		}
		if strings.EqualFold(filepath.Ext(entry.Name()), ".kavla") {
			entries = append(entries, directoryEntry{Name: entry.Name(), Path: entryPath, Type: "document"})
		}
	}
	homePath, _ := os.UserHomeDir()
	parentPath := filepath.Dir(requestedPath)
	if parentPath == requestedPath {
		parentPath = ""
	}
	response := struct {
		Path                string           `json:"path"`
		ParentPath          string           `json:"parentPath,omitempty"`
		HomePath            string           `json:"homePath,omitempty"`
		CurrentDocumentPath string           `json:"currentDocumentPath"`
		Entries             []directoryEntry `json:"entries"`
	}{
		Path:                requestedPath,
		ParentPath:          parentPath,
		HomePath:            homePath,
		CurrentDocumentPath: s.document.Path(),
		Entries:             entries,
	}
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("encode directory listing: %v", err)
	}
}

func (s *Server) handleSaveAs(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		Directory string `json:"directory"`
		FileName  string `json:"fileName"`
		Overwrite bool   `json:"overwrite"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		http.Error(w, "invalid save request", http.StatusBadRequest)
		return
	}
	if !filepath.IsAbs(request.Directory) {
		http.Error(w, "save directory must be absolute", http.StatusBadRequest)
		return
	}
	request.Directory = filepath.Clean(request.Directory)
	info, err := os.Stat(request.Directory)
	if err != nil || !info.IsDir() {
		http.Error(w, "save directory does not exist", http.StatusBadRequest)
		return
	}
	fileName := strings.TrimSpace(request.FileName)
	if !strings.EqualFold(filepath.Ext(fileName), ".kavla") {
		fileName += ".kavla"
	}
	if fileName == ".kavla" || filepath.Base(fileName) != fileName || strings.ContainsAny(fileName, "\r\n\x00") {
		http.Error(w, "invalid Kavla filename", http.StatusBadRequest)
		return
	}
	targetPath := filepath.Join(request.Directory, fileName)
	originalPath := s.document.Path()
	originalName := s.document.name()
	if filepath.Clean(targetPath) != filepath.Clean(originalPath) && !request.Overwrite {
		if _, err := os.Stat(targetPath); err == nil {
			http.Error(w, "A Kavla document with this name already exists.", http.StatusConflict)
			return
		} else if !errors.Is(err, os.ErrNotExist) {
			http.Error(w, "could not inspect save path: "+err.Error(), http.StatusBadRequest)
			return
		}
	}
	if s.canvases != nil {
		if err := s.canvases.saveAs(s, targetPath, request.Overwrite); err != nil {
			writeAPIError(w, 409, err)
			return
		}
		s.publishAgentRuns(true)
	} else if err := s.document.SaveAs(targetPath); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.notifyDocumentChanged()
	if s.document.Path() == originalPath {
		s.logCLIOutput("Saved canvas")
	} else {
		s.logCLIOutput("Saved canvas as a copy of %q", originalName)
	}
	s.writeSavedDocumentResponse(w)
}

func (s *Server) handleRename(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		http.Error(w, "invalid rename request", http.StatusBadRequest)
		return
	}
	name := strings.TrimSpace(request.Name)
	if name == "" || strings.EqualFold(filepath.Ext(name), ".kavla") {
		http.Error(w, "enter a canvas name without the .kavla extension", http.StatusBadRequest)
		return
	}
	path, err := resolveSelectedDocumentPath(filepath.Dir(s.document.Path()), name+".kavla")
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	originalName := s.document.name()
	if s.canvases != nil {
		err = s.canvases.rename(s, path)
	} else {
		err = s.document.Rename(path)
	}
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, os.ErrExist) {
			status = http.StatusConflict
		}
		writeAPIError(w, status, err)
		return
	}
	s.notifyDocumentChanged()
	if s.document.name() != originalName {
		s.logCLIOutput("Renamed canvas from %q", originalName)
	}
	s.writeSavedDocumentResponse(w)
}

func (s *Server) handleLoadPath(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		http.Error(w, "invalid load request", http.StatusBadRequest)
		return
	}
	if !filepath.IsAbs(request.Path) || !strings.EqualFold(filepath.Ext(request.Path), ".kavla") {
		http.Error(w, "select an absolute .kavla document path", http.StatusBadRequest)
		return
	}
	info, err := os.Stat(request.Path)
	if err != nil || !info.Mode().IsRegular() {
		http.Error(w, "selected Kavla document does not exist", http.StatusBadRequest)
		return
	}
	if s.canvases != nil {
		canvasURL, err := s.canvases.openPath(request.Path)
		if err != nil {
			writeAPIError(w, 409, err)
			return
		}
		s.logCLIOutput("Selected canvas %q to open", strings.TrimSuffix(filepath.Base(request.Path), filepath.Ext(request.Path)))
		writeJSON(w, 200, map[string]string{"canvasUrl": canvasURL})
		return
	}
	s.closeAgent()
	defer s.startAgentDetection()
	nextDocument, err := OpenDocument(filepath.Clean(request.Path))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	defer nextDocument.CleanupWorkingCopy()
	if err := s.switchDocument(r.Context(), nextDocument); err != nil {
		writeAPIError(w, 422, err)
		return
	}
	if err := s.loadAgentRuns(); err != nil {
		writeAPIError(w, 500, err)
		return
	}
	s.publishAgentRuns(false)
	s.notifyDocumentChanged()
	s.logCLIOutput("Opened canvas")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleNew(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
	var request struct {
		Directory  string `json:"directory"`
		FileName   string `json:"fileName"`
		Overwrite  bool   `json:"overwrite"`
		CanvasJSON string `json:"canvasJson"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		http.Error(w, "invalid new document request", http.StatusBadRequest)
		return
	}
	if s.canvases != nil {
		next, err := s.canvases.newDocument(request.Directory, request.FileName, request.Overwrite, request.CanvasJSON)
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, os.ErrExist) {
				status = http.StatusConflict
			}
			writeAPIError(w, status, err)
			return
		}
		s.writeCLIOutput(fmt.Sprintf("(%s) Created canvas", next.document.name()))
		next.writeSavedDocumentResponse(w)
		return
	}
	targetPath, err := resolveSelectedDocumentPath(request.Directory, request.FileName)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !request.Overwrite {
		if _, err := os.Stat(targetPath); err == nil {
			http.Error(w, "A Kavla document with this name already exists.", http.StatusConflict)
			return
		} else if !errors.Is(err, os.ErrNotExist) {
			http.Error(w, "could not inspect new document path: "+err.Error(), http.StatusBadRequest)
			return
		}
	}
	s.closeAgent()
	defer s.startAgentDetection()
	nextDocument := &Document{}
	if err := nextDocument.NewAtPath(targetPath, []byte(request.CanvasJSON), request.Overwrite); err != nil {
		if !request.Overwrite && errors.Is(err, os.ErrExist) {
			http.Error(w, "A Kavla document with this name already exists.", http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer nextDocument.CleanupWorkingCopy()
	if err := s.switchDocument(r.Context(), nextDocument); err != nil {
		writeAPIError(w, 500, err)
		return
	}
	if err := s.loadAgentRuns(); err != nil {
		writeAPIError(w, 500, err)
		return
	}
	s.publishAgentRuns(false)
	s.notifyDocumentChanged()
	s.logCLIOutput("Created canvas")
	s.writeSavedDocumentResponse(w)
}

func resolveSelectedDocumentPath(directory, fileName string) (string, error) {
	if !filepath.IsAbs(directory) {
		return "", fmt.Errorf("document directory must be absolute")
	}
	directory = filepath.Clean(directory)
	info, err := os.Stat(directory)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("document directory does not exist")
	}
	fileName = strings.TrimSpace(fileName)
	if !strings.EqualFold(filepath.Ext(fileName), ".kavla") {
		fileName += ".kavla"
	}
	if fileName == ".kavla" || filepath.Base(fileName) != fileName || strings.ContainsAny(fileName, "\r\n\x00") {
		return "", fmt.Errorf("invalid Kavla filename")
	}
	return filepath.Join(directory, fileName), nil
}

func (s *Server) handleGetBlob(w http.ResponseWriter, r *http.Request) {
	content, descriptor, close, err := s.document.OpenBlob(r.PathValue("id"))
	if errors.Is(err, fs.ErrNotExist) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer close()
	contentType := descriptor.MIMEType
	if _, _, err := mime.ParseMediaType(contentType); err != nil {
		contentType = "application/octet-stream"
	}
	version := r.URL.Query().Get("v")
	if version != "" && version != descriptor.SHA256 {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("ETag", `"`+descriptor.SHA256+`"`)
	if version == descriptor.SHA256 {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	}
	if r.Header.Get("If-None-Match") == `"`+descriptor.SHA256+`"` {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": descriptor.FileName}))
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	http.ServeContent(w, r, descriptor.FileName, time.Time{}, content)
}

func (s *Server) handleGetTransientResult(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.transientMu.Lock()
	result, ok := s.transientResults[id]
	if ok {
		delete(s.transientResults, id)
	}
	s.transientMu.Unlock()
	if !ok {
		http.NotFound(w, r)
		return
	}
	defer os.Remove(result.path)

	w.Header().Set("Content-Type", result.descriptor.MIMEType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": result.descriptor.FileName}))
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	http.ServeFile(w, r, result.path)
}

func (s *Server) stageTransientResult(format runner.ResultFormat, data []byte) (string, error) {
	file, err := os.CreateTemp(s.transientDir, "result-*")
	if err != nil {
		return "", fmt.Errorf("create temporary query result: %w", err)
	}
	filePath := file.Name()
	cleanup := true
	defer func() {
		_ = file.Close()
		if cleanup {
			_ = os.Remove(filePath)
		}
	}()
	if _, err := file.Write(data); err != nil {
		return "", fmt.Errorf("write temporary query result: %w", err)
	}
	if err := file.Sync(); err != nil {
		return "", fmt.Errorf("sync temporary query result: %w", err)
	}
	if err := file.Close(); err != nil {
		return "", fmt.Errorf("close temporary query result: %w", err)
	}
	if err := os.Chmod(filePath, 0600); err != nil {
		return "", fmt.Errorf("secure temporary query result: %w", err)
	}

	id := filepath.Base(filePath)
	s.transientMu.Lock()
	s.transientResults[id] = transientResult{
		path: filePath,
		descriptor: BlobDescriptor{
			FileName: "query-result." + string(format),
			MIMEType: "application/octet-stream",
		},
	}
	s.transientMu.Unlock()
	cleanup = false
	return id, nil
}

func (s *Server) stageTransientFile(filePath, fileName, mimeType string) (string, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return "", fmt.Errorf("inspect temporary source export: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("temporary source export is not a regular file")
	}
	if err := os.Chmod(filePath, 0600); err != nil {
		return "", fmt.Errorf("secure temporary source export: %w", err)
	}
	id := filepath.Base(filePath)
	s.transientMu.Lock()
	s.transientResults[id] = transientResult{
		path: filePath,
		descriptor: BlobDescriptor{
			FileName: fileName,
			MIMEType: mimeType,
			Size:     info.Size(),
		},
	}
	s.transientMu.Unlock()
	return id, nil
}

func (s *Server) discardTransientResult(id string) {
	s.transientMu.Lock()
	result, ok := s.transientResults[id]
	if ok {
		delete(s.transientResults, id)
	}
	s.transientMu.Unlock()
	if ok {
		_ = os.Remove(result.path)
	}
}

func (s *Server) handlePutBlob(w http.ResponseWriter, r *http.Request) {
	if existing, err := s.document.BlobDescriptor(r.PathValue("id")); err == nil && existing.TableName != "" {
		writeAPIError(w, http.StatusConflict, fmt.Errorf("uploaded files must be managed through the uploads API"))
		return
	}

	query := r.URL.Query()
	descriptor, err := s.document.PutBlob(r.PathValue("id"), BlobDescriptor{
		Kind:     BlobKind(query.Get("kind")),
		ShapeID:  query.Get("shapeId"),
		FileName: query.Get("fileName"),
		MIMEType: query.Get("mimeType"),
	}, r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.logCLIOutput("Stored %s file %q (%s)", descriptor.Kind, filepath.Base(descriptor.FileName), formatExportBytes(descriptor.Size))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	if err := json.NewEncoder(w).Encode(descriptor); err != nil {
		log.Printf("encode blob response: %v", err)
	}
}

func (s *Server) handleDeleteBlob(w http.ResponseWriter, r *http.Request) {
	existing, err := s.document.BlobDescriptor(r.PathValue("id"))
	if err == nil && existing.TableName != "" {
		writeAPIError(w, http.StatusConflict, fmt.Errorf("delete this table through the uploads API"))
		return
	}

	if err := s.document.DeleteBlob(r.PathValue("id")); errors.Is(err, fs.ErrNotExist) {
		http.NotFound(w, r)
		return
	} else if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.logCLIOutput("Deleted %s file %q", existing.Kind, filepath.Base(existing.FileName))
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	requested := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if requested == "api" || strings.HasPrefix(requested, "api/") {
		http.NotFound(w, r)
		return
	}
	if requested == "." || requested == "" {
		requested = "index.html"
	}
	if file, err := s.assets.Open(requested); err == nil {
		file.Close()
		if requested == "index.html" {
			w.Header().Set("Cache-Control", "no-store")
		} else if strings.HasPrefix(requested, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=3600")
		}
		if contentType := mime.TypeByExtension(path.Ext(requested)); contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		http.FileServer(http.FS(s.assets)).ServeHTTP(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	r.URL.Path = "/"
	http.FileServer(http.FS(s.assets)).ServeHTTP(w, r)
}

func (s *Server) beginQueryOperation() (*session.Session, func(), error) {
	s.workerMu.Lock()
	if s.closing {
		s.workerMu.Unlock()
		return nil, nil, fmt.Errorf("Kavla is closing")
	}
	if s.reconfiguring {
		s.workerMu.Unlock()
		return nil, nil, fmt.Errorf("Kavla CLI sources are being updated")
	}
	s.queriesMu.RLock()
	querySession := s.queries
	s.queriesMu.RUnlock()
	s.workers.Add(1)
	s.workerMu.Unlock()
	return querySession, s.workers.Done, nil
}

func writeJSON(w http.ResponseWriter, status int, value interface{}) (int64, error) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	payload := &responsePayload{Writer: w}
	err := json.NewEncoder(payload).Encode(value)
	if err != nil {
		log.Printf("encode JSON response: %v", err)
	}
	return payload.bytes, err
}

func writeAPIError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func (s *Server) handleGetSourceTables(w http.ResponseWriter, r *http.Request) {
	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	tables, err := querySession.GetTablesContext(r.Context(), r.PathValue("name"))
	if err != nil {
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"tables": tables})
}

func decodeTableReference(w http.ResponseWriter, r *http.Request) (string, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		TableRef string `json:"tableRef"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("invalid table request"))
		return "", false
	}
	request.TableRef = strings.TrimSpace(request.TableRef)
	if request.TableRef == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("tableRef is required"))
		return "", false
	}
	return request.TableRef, true
}

func (s *Server) handleGetSourceSchema(w http.ResponseWriter, r *http.Request) {
	tableRef, ok := decodeTableReference(w, r)
	if !ok {
		return
	}
	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	columns, err := querySession.GetSourceSchema(r.Context(), tableRef)
	if err != nil {
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"columns": columns})
}

func (s *Server) handleGetSourceStats(w http.ResponseWriter, r *http.Request) {
	tableRef, ok := decodeTableReference(w, r)
	if !ok {
		return
	}
	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	stats, err := querySession.GetSourceStats(r.Context(), tableRef)
	if err != nil {
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

func (s *Server) handleExportSourceTable(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		TableRef string `json:"tableRef"`
		Format   string `json:"format"`
		FileName string `json:"fileName"`
		RowCount *int64 `json:"rowCount"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("invalid source export request"))
		return
	}
	request.TableRef = strings.TrimSpace(request.TableRef)
	request.Format = strings.ToLower(strings.TrimSpace(request.Format))
	if request.TableRef == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("tableRef is required"))
		return
	}
	if request.Format != "csv" && request.Format != "parquet" && request.Format != "json" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("format must be csv, parquet, or json"))
		return
	}

	file, err := os.CreateTemp(s.transientDir, "source-export-*."+request.Format)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("create source export: %w", err))
		return
	}
	outputPath := file.Name()
	if err := file.Close(); err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("close source export placeholder: %w", err))
		return
	}
	if err := os.Remove(outputPath); err != nil {
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("prepare source export path: %w", err))
		return
	}

	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	if err := querySession.ExportSourceTable(r.Context(), request.TableRef, request.Format, outputPath); err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	fileInfo, err := os.Stat(outputPath)
	if err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("inspect source export: %w", err))
		return
	}

	fileName := sourceExportFileName(request.FileName, request.TableRef, request.Format)
	mimeType := "application/vnd.apache.parquet"
	if request.Format == "csv" {
		mimeType = "text/csv; charset=utf-8"
	}
	if request.Format == "json" {
		mimeType = "application/json"
	}
	id, err := s.stageTransientFile(outputPath, fileName, mimeType)
	if err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusInternalServerError, err)
		return
	}
	s.logExport("source", request.TableRef, request.RowCount, request.Format, fileInfo.Size(), time.Since(started))
	writeJSON(w, http.StatusCreated, map[string]string{
		"downloadUrl": s.scopedURL("/api/session/query-results/" + url.PathEscape(id)),
		"fileName":    fileName,
	})
}

func (s *Server) handleExportQueryResult(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		Format   string `json:"format"`
		FileName string `json:"fileName"`
		OrderBy  int    `json:"orderBy"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("invalid query result export request"))
		return
	}
	shapeID := strings.TrimSpace(r.PathValue("shapeId"))
	request.Format = strings.ToLower(strings.TrimSpace(request.Format))
	if shapeID == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("shapeId is required"))
		return
	}
	if request.Format != "csv" && request.Format != "parquet" && request.Format != "json" && request.Format != "tsv" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("format must be csv, tsv, parquet, or json"))
		return
	}

	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	if !querySession.HasQueryResult(shapeID) {
		writeAPIError(w, http.StatusNotFound, fmt.Errorf("query result is not loaded; run the query to load it"))
		return
	}

	file, err := os.CreateTemp(s.transientDir, "query-export-*."+request.Format)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("create query result export: %w", err))
		return
	}
	outputPath := file.Name()
	if err := file.Close(); err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("close query result export placeholder: %w", err))
		return
	}
	if err := os.Remove(outputPath); err != nil {
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("prepare query result export path: %w", err))
		return
	}
	resultMetadata, err := querySession.ExportQueryResult(r.Context(), shapeID, request.Format, outputPath, request.OrderBy)
	if err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	fileInfo, err := os.Stat(outputPath)
	if err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("inspect query result export: %w", err))
		return
	}

	fileName := sourceExportFileName(request.FileName, shapeID, request.Format)
	mimeType := "application/vnd.apache.parquet"
	if request.Format == "tsv" {
		mimeType = "text/tab-separated-values; charset=utf-8"
	}
	if request.Format == "json" {
		mimeType = "application/json"
	}
	if request.Format == "csv" {
		mimeType = "text/csv; charset=utf-8"
	}
	id, err := s.stageTransientFile(outputPath, fileName, mimeType)
	if err != nil {
		_ = os.Remove(outputPath)
		writeAPIError(w, http.StatusInternalServerError, err)
		return
	}
	s.logExport("query", resultMetadata.Name, &resultMetadata.RowCount, request.Format, fileInfo.Size(), time.Since(started))
	writeJSON(w, http.StatusCreated, map[string]string{
		"downloadUrl": s.scopedURL("/api/session/query-results/" + url.PathEscape(id)),
		"fileName":    fileName,
	})
}

func (s *Server) logExport(kind, name string, rowCount *int64, format string, size int64, elapsed time.Duration) {
	rowLabel := "unknown rows"
	if rowCount != nil {
		rowLabel = fmt.Sprintf("%d rows", *rowCount)
	}
	if name != "" {
		kind += " (" + name + ")"
	}
	s.logCLIOutput(
		"Exported %s as %s in %s (%s, %s)",
		kind,
		strings.ToUpper(format),
		elapsed.Round(time.Millisecond),
		rowLabel,
		formatExportBytes(size),
	)
}

func formatExportBytes(size int64) string {
	units := []string{"B", "KB", "MB", "GB", "TB"}
	value := float64(size)
	unitIndex := 0
	for value >= 1024 && unitIndex < len(units)-1 {
		value /= 1024
		unitIndex++
	}
	if unitIndex == 0 {
		return fmt.Sprintf("%d %s", size, units[unitIndex])
	}
	return fmt.Sprintf("%.1f %s", value, units[unitIndex])
}

func sourceExportFileName(requestedName, tableRef, format string) string {
	name := strings.TrimSpace(requestedName)
	if name == "" {
		parts := strings.Split(tableRef, ".")
		name = strings.Trim(strings.TrimSpace(parts[len(parts)-1]), `"`)
	}
	name = filepath.Base(name)
	lowerName := strings.ToLower(name)
	if strings.HasSuffix(lowerName, ".csv") {
		name = name[:len(name)-len(".csv")]
	} else if strings.HasSuffix(lowerName, ".parquet") {
		name = name[:len(name)-len(".parquet")]
	} else if strings.HasSuffix(lowerName, ".json") {
		name = name[:len(name)-len(".json")]
	}
	name = strings.Map(func(character rune) rune {
		if character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z' || character >= '0' && character <= '9' || character == '-' || character == '_' || character == ' ' {
			return character
		}
		return '_'
	}, name)
	name = strings.TrimSpace(name)
	if name == "" {
		name = "source"
	}
	return name + "." + format
}

type localQueryResponse struct {
	Scan     *sources.QueryScan     `json:"scan,omitempty"`
	ShapeID  string                 `json:"shapeId"`
	RowCount int64                  `json:"rowCount"`
	Schema   []session.ResultColumn `json:"schema"`
}

type localHTTPQueryClient struct {
	server *Server
}

func (c *localHTTPQueryClient) SendJSON(_ map[string]interface{}) error {
	return nil
}

func (c *localHTTPQueryClient) SendResultData(shapeID string, format runner.ResultFormat, data []byte, rowCount int64, transient bool) error {
	return fmt.Errorf("paginated local queries do not send complete result buffers")
}

func (c *localHTTPQueryClient) ResolveBlobURL(blobID string) (string, error) {
	return c.server.document.BlobURL(blobID)
}

func (s *Server) handleQuery(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<20)
	var request runner.QueryRequest
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("invalid query request"))
		return
	}
	request.SQL = strings.TrimSpace(request.SQL)
	request.ShapeId = strings.TrimSpace(request.ShapeId)
	if request.SQL == "" || request.ShapeId == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("sql and shapeId are required"))
		return
	}
	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	started := time.Now()
	ctx := compute.WithQueryLog(r.Context(), request.QueryName, request.SQL)
	client := &localHTTPQueryClient{server: s}
	var sendPage session.SendFirstPage
	streaming := r.Header.Get("Accept") == "application/x-ndjson"
	pageSent := false
	metadataStarted := started
	if streaming {
		sendPage = func(schema []session.ResultColumn, page array.RecordReader) (int64, error) {
			var data bytes.Buffer
			rows, _, err := encodeArrowResult(&data, page)
			if err != nil {
				return 0, err
			}
			w.Header().Set("Content-Type", "application/x-ndjson")
			payload := &responsePayload{Writer: w}
			pageSent = true
			err = json.NewEncoder(payload).Encode(map[string]interface{}{"schema": schema, "arrow": data.Bytes()})
			if err == nil {
				err = http.NewResponseController(w).Flush()
			}
			if err == nil {
				s.logCLIOutput("%sFirst page finished in %s, %d rows, %d bytes sent", compute.QueryLogPrefix(ctx), time.Since(started).Round(time.Millisecond), rows, payload.bytes)
			}
			metadataStarted = time.Now()
			return rows, err
		}
	}
	result, err := querySession.RunQuery(ctx, client, request, sendPage)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		if pageSent {
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	response := localQueryResponse{
		Scan:     result.Scan,
		ShapeID:  request.ShapeId,
		RowCount: result.RowCount,
		Schema:   result.Schema,
	}
	var size int64
	if streaming {
		payload := &responsePayload{Writer: w}
		err = json.NewEncoder(payload).Encode(response)
		size = payload.bytes
	} else {
		size, err = writeJSON(w, http.StatusOK, response)
	}
	elapsed := time.Since(metadataStarted).Round(time.Millisecond)
	if err != nil {
		s.logCLIOutput("%sQuery metadata interrupted after %s (%d bytes sent)", compute.QueryLogPrefix(ctx), elapsed, size)
		return
	}
	s.logCLIOutput("%sResult metadata sent in %s (%d total rows from %s, %d bytes)", compute.QueryLogPrefix(ctx), elapsed, result.RowCount, result.RowCountSource, size)
}

func resultPageInteger(r *http.Request, name string, defaultValue int) (int, error) {
	raw := strings.TrimSpace(r.URL.Query().Get(name))
	if raw == "" {
		return defaultValue, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("%s must be an integer", name)
	}
	return value, nil
}

func (s *Server) handleQueryResultPage(w http.ResponseWriter, r *http.Request) {
	orderBy, err := resultPageInteger(r, "orderBy", 0)
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("orderBy must be a signed column position"))
		return
	}
	offset, err := resultPageInteger(r, "offset", 0)
	if err != nil || offset < 0 {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("offset must be a non-negative integer"))
		return
	}
	limit, err := resultPageInteger(r, "limit", 1000)
	if err != nil || limit < 1 || limit > 10001 {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("limit must be between 1 and 10001"))
		return
	}
	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	shapeID := r.PathValue("shapeId")
	metadata, ok := querySession.QueryResultMetadata(shapeID)
	if !ok {
		writeAPIError(w, http.StatusNotFound, fmt.Errorf("query result is not loaded; run the query to load it"))
		return
	}
	ctx := compute.WithQueryLog(r.Context(), metadata.Name, "")
	started := time.Now()
	reader, err := querySession.OrderedQueryResultPage(ctx, shapeID, offset, limit, orderBy)
	if err != nil {
		if r.Context().Err() == nil {
			s.logCLIOutput("%sQuery result page failed after %s: %v", compute.QueryLogPrefix(ctx), time.Since(started).Round(time.Millisecond), err)
		}
		writeAPIError(w, http.StatusUnprocessableEntity, fmt.Errorf("read query result: %w", err))
		return
	}
	defer reader.Release()
	s.writeQueryArrow(w, ctx, reader, "Query result page", started)
}

type responsePayload struct {
	io.Writer
	bytes int64
}

func (w *responsePayload) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	w.bytes += int64(n)
	return n, err
}

func (s *Server) writeQueryArrow(w http.ResponseWriter, ctx context.Context, reader array.RecordReader, label string, started time.Time) {
	rows, size, err := writeArrowResult(w, reader)
	elapsed := time.Since(started).Round(time.Millisecond)
	if err != nil {
		s.logCLIOutput("%s%s interrupted after %s (%d rows, %d result bytes sent): %v", compute.QueryLogPrefix(ctx), label, elapsed, rows, size, err)
		panic(http.ErrAbortHandler)
	}
	if label == "Query result page" {
		s.logCLIOutput("%sfinished in %s, %d rows, %d bytes sent", compute.QueryLogPrefix(ctx), elapsed, rows, size)
		return
	}
	s.logCLIOutput("%s%s finished in %s (%d rows, %d result bytes sent)", compute.QueryLogPrefix(ctx), label, elapsed, rows, size)
}

func writeArrowResult(w http.ResponseWriter, reader array.RecordReader) (rows, size int64, err error) {
	w.Header().Set("Content-Type", "application/vnd.apache.arrow.stream")
	return encodeArrowResult(resultWriter{w: w}, reader)
}

const maxChartBytes = 20 << 20

var errChartTooLarge = errors.New("Chart data exceeds 20 MiB. Choose different columns or narrow the source query.")

type chartArrowBuffer struct {
	bytes.Buffer
}

func (b *chartArrowBuffer) Write(p []byte) (int, error) {
	if len(p) > maxChartBytes-b.Len() {
		return 0, errChartTooLarge
	}
	return b.Buffer.Write(p)
}

func (s *Server) writeChartArrow(w http.ResponseWriter, ctx context.Context, reader array.RecordReader, started time.Time) {
	// Commit the response only after the complete Arrow stream fits. A partial
	// stream could otherwise be decoded as a chart with silently missing rows.
	var payload chartArrowBuffer
	rows, size, err := encodeArrowResult(&payload, reader)
	if errors.Is(err, errChartTooLarge) {
		writeAPIError(w, http.StatusUnprocessableEntity, errChartTooLarge)
		return
	}
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.apache.arrow.stream")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	if _, err := (resultWriter{w: w}).Write(payload.Bytes()); err != nil {
		panic(http.ErrAbortHandler)
	}
	s.logCLIOutput("%sChart query finished in %s (%d rows, %d result bytes sent)", compute.QueryLogPrefix(ctx), time.Since(started).Round(time.Millisecond), rows, size)
}

func encodeArrowResult(w io.Writer, reader array.RecordReader) (rows, size int64, err error) {
	payload := &responsePayload{Writer: w}
	writer := ipc.NewWriter(payload, ipc.WithSchema(reader.Schema()))
	for reader.Next() {
		record := reader.Record()
		if err := writer.Write(record); err != nil {
			return rows, payload.bytes, err
		}
		rows += record.NumRows()
	}
	if err := reader.Err(); err != nil {
		return rows, payload.bytes, err
	}
	err = writer.Close()
	return rows, payload.bytes, err
}

func (s *Server) handleCancelQuery(w http.ResponseWriter, r *http.Request) {
	if documentID := r.Header.Get("X-Kavla-Document-ID"); documentID != "" && documentID != s.document.Manifest().DocumentID {
		writeAPIError(w, http.StatusConflict, fmt.Errorf("the active document changed; reload the canvas"))
		return
	}

	shapeID := strings.TrimSpace(r.PathValue("shapeId"))
	if shapeID == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("shapeId is required"))
		return
	}
	s.queriesMu.RLock()
	s.queries.CancelQuery(shapeID)
	s.queriesMu.RUnlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDropQueryResult(w http.ResponseWriter, r *http.Request) {
	shapeID := strings.TrimSpace(r.PathValue("shapeId"))
	if shapeID == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("shapeId is required"))
		return
	}
	querySession, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	loaded := querySession.HasQueryResult(shapeID)
	if err := querySession.DropResults(r.Context(), []string{shapeID}); err != nil {
		writeAPIError(w, http.StatusInternalServerError, err)
		return
	}
	if loaded {
		s.logCLIOutput("Cleared query result")
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeleteBlobsForShapes(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	var request struct {
		ShapeIDs []string `json:"shapeIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("invalid shape blob deletion request"))
		return
	}
	if err := s.document.DeleteBlobsForShapes(request.ShapeIDs); err != nil {
		writeAPIError(w, http.StatusInternalServerError, err)
		return
	}
	s.queriesMu.RLock()
	err := s.queries.DropResults(r.Context(), request.ShapeIDs)
	s.queriesMu.RUnlock()
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, err)
		return
	}
	if len(request.ShapeIDs) > 0 {
		s.logCLIOutput("Cleared backend data for %d canvas shapes", len(request.ShapeIDs))
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeSSEEvent(w io.Writer, event cliRuntimeEvent) error {
	data, err := json.Marshal(event.data)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event.name, data)
	return err
}

func (s *Server) handleCLIEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeAPIError(w, http.StatusInternalServerError, fmt.Errorf("streaming is unavailable"))
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")

	s.queriesMu.RLock()
	sources := s.queries.SourceList()
	s.queriesMu.RUnlock()
	if err := writeSSEEvent(w, cliRuntimeEvent{name: "snapshot", data: map[string]interface{}{
		"sources": sources,
		"output":  s.cliOutputHistory(),
		"version": s.currentVersionInfo(),
	}}); err != nil {
		return
	}
	flusher.Flush()

	subscriber := make(chan cliRuntimeEvent, 64)
	s.eventMu.Lock()
	s.eventSubscribers[subscriber] = struct{}{}
	s.eventMu.Unlock()
	defer func() {
		s.eventMu.Lock()
		if _, exists := s.eventSubscribers[subscriber]; exists {
			delete(s.eventSubscribers, subscriber)
			close(subscriber)
		}
		s.eventMu.Unlock()
	}()

	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case event, open := <-subscriber:
			if !open || writeSSEEvent(w, event) != nil {
				return
			}
			flusher.Flush()
		case <-heartbeat.C:
			if _, err := io.WriteString(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case <-r.Context().Done():
			return
		}
	}
}
