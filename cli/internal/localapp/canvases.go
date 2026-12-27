package localapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	kavlaconfig "github.com/aleda145/kavla/cli/internal/config"
)

// The listener owns the registry; a Server remains a single document runtime.
// Names belong to server-side files, not to IDs inside portable archives.
type canvasRegistry struct {
	mu       sync.Mutex
	settings sync.RWMutex
	root     *Server
	path     string
	files    map[string]string
	runtimes map[string]*Server
	last     string
	closing  bool

	browserConnected chan struct{}
	browserOnce      sync.Once
}

type savedCanvasRegistry struct {
	Files map[string]string `json:"files"`
	Last  string            `json:"last"`
}

type canvasNotFoundEntry struct {
	Name       string     `json:"name"`
	URL        string     `json:"url"`
	Path       string     `json:"path"`
	Status     string     `json:"status,omitempty"`
	ModifiedAt *time.Time `json:"modifiedAt,omitempty"`
	Size       *int64     `json:"size,omitempty"`
}

type canvasNotFoundPage struct {
	Name    string                `json:"name"`
	Entries []canvasNotFoundEntry `json:"entries"`
}

func (c *canvasRegistry) registeredCanvasEntries() []canvasNotFoundEntry {
	c.mu.Lock()
	entries := make([]canvasNotFoundEntry, 0, len(c.files))
	for name, path := range c.files {
		entries = append(entries, canvasNotFoundEntry{Name: name, URL: "/" + url.PathEscape(name), Path: path})
	}
	c.mu.Unlock()
	sort.Slice(entries, func(i, j int) bool {
		left, right := entries[i], entries[j]
		if nameOrder := strings.Compare(strings.ToLower(left.Name), strings.ToLower(right.Name)); nameOrder != 0 {
			return nameOrder < 0
		}
		return left.Name < right.Name
	})
	for i := range entries {
		entry := &entries[i]
		info, err := os.Stat(entry.Path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				entry.Status = "File missing"
			} else {
				entry.Status = "File unavailable"
			}
			continue
		}
		if !info.Mode().IsRegular() {
			entry.Status = "Not a regular file"
			continue
		}
		modifiedAt, size := info.ModTime(), info.Size()
		entry.ModifiedAt, entry.Size = &modifiedAt, &size
	}
	return entries
}

func (c *canvasRegistry) importArchive(sourcePath, filename string) (string, string, error) {
	base := strings.TrimSuffix(filename, filepath.Ext(filename))
	importsDir := filepath.Join(filepath.Dir(c.path), "imports")
	for suffix := 1; suffix <= 10000; suffix++ {
		name := base
		if suffix > 1 {
			name = fmt.Sprintf("%s_%d", base, suffix)
		}
		path := filepath.Join(importsDir, name+".kavla")
		c.mu.Lock()
		registeredName, canonicalPath, err := c.checkPath(path)
		c.mu.Unlock()
		if err != nil || registeredName != name {
			continue
		}
		if err := copyPrivateFile(sourcePath, canonicalPath); errors.Is(err, os.ErrExist) {
			continue
		} else if err != nil {
			_ = os.Remove(canonicalPath)
			return "", "", fmt.Errorf("copy imported canvas: %w", err)
		}
		c.mu.Lock()
		registeredName, _, err = c.checkPath(canonicalPath)
		if err != nil || registeredName != name {
			c.mu.Unlock()
			_ = os.Remove(canonicalPath)
			continue
		}
		c.files[name] = canonicalPath
		err = c.save()
		if err != nil {
			delete(c.files, name)
		}
		c.mu.Unlock()
		if err != nil {
			return "", "", errors.Join(err, os.Remove(canonicalPath))
		}
		return canonicalPath, "/" + url.PathEscape(name), nil
	}
	return "", "", fmt.Errorf("could not find an available name for %q", filename)
}

func (c *canvasRegistry) handleImport(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	filename := r.URL.Query().Get("name")
	base := strings.TrimSuffix(filename, filepath.Ext(filename))
	if base == "" || base == "." || base == ".." || filepath.Base(filename) != filename || strings.ContainsAny(filename, "/\\\r\n\x00") || !strings.EqualFold(filepath.Ext(filename), ".kavla") {
		http.Error(w, "select a .kavla file", http.StatusBadRequest)
		return
	}
	importsDir := filepath.Join(filepath.Dir(c.path), "imports")
	if err := os.MkdirAll(importsDir, 0700); err != nil {
		http.Error(w, "could not prepare imports directory: "+err.Error(), http.StatusInternalServerError)
		return
	}
	tempFile, err := os.CreateTemp(importsDir, ".kavla-import-*.kavla")
	if err != nil {
		http.Error(w, "could not prepare import: "+err.Error(), http.StatusInternalServerError)
		return
	}
	defer os.Remove(tempFile.Name())
	r.Body = http.MaxBytesReader(w, r.Body, 4<<30)
	_, copyErr := io.Copy(tempFile, r.Body)
	if copyErr == nil {
		copyErr = tempFile.Sync()
	}
	if err := tempFile.Close(); copyErr == nil {
		copyErr = err
	}
	if copyErr != nil {
		http.Error(w, "could not import canvas: "+copyErr.Error(), http.StatusBadRequest)
		return
	}
	document, err := openDocument(tempFile.Name(), false)
	if err != nil {
		http.Error(w, "invalid Kavla document: "+err.Error(), http.StatusBadRequest)
		return
	}
	defer document.CleanupWorkingCopy()
	path, canvasURL, err := c.importArchive(tempFile.Name(), filename)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	c.root.writeCLIOutput(fmt.Sprintf("(%s) Imported canvas from %q in %s", strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)), filename, time.Since(started).Round(time.Millisecond)))
	writeJSON(w, http.StatusOK, map[string]string{"path": path, "canvasUrl": canvasURL})
}

func (c *canvasRegistry) serveCanvasNotFound(w http.ResponseWriter, name string) {
	page := canvasNotFoundPage{Name: name, Entries: c.registeredCanvasEntries()}
	data, err := json.Marshal(page)
	if err != nil {
		http.Error(w, "Could not encode canvas list", http.StatusInternalServerError)
		return
	}
	index, err := fs.ReadFile(c.root.assets, "index.html")
	if err != nil {
		http.Error(w, "Could not load Kavla", http.StatusInternalServerError)
		return
	}
	html := strings.Replace(string(index), "</body>", `<script id="kavla-canvas-not-found" type="application/json">`+string(data)+`</script></body>`, 1)
	if html == string(index) {
		http.Error(w, "Kavla page is missing its closing body tag", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNotFound)
	_, _ = w.Write([]byte(html))
}

func canonicalDocumentPath(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(absolute)
	if err == nil {
		return resolved, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(absolute))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, filepath.Base(absolute)), nil
}

func newCanvasRegistry(root *Server) (*canvasRegistry, error) {
	configPath, err := kavlaconfig.GetConfigPath()
	if err != nil {
		return nil, err
	}
	registry := &canvasRegistry{
		root:             root,
		path:             filepath.Join(filepath.Dir(configPath), "canvases.json"),
		files:            make(map[string]string),
		runtimes:         make(map[string]*Server),
		browserConnected: make(chan struct{}),
	}
	data, err := os.ReadFile(registry.path)
	if err == nil {
		var saved savedCanvasRegistry
		if err := json.Unmarshal(data, &saved); err != nil {
			return nil, fmt.Errorf("read canvas registry: %w", err)
		}
		if saved.Files != nil {
			registry.files = saved.Files
		}
		registry.last = saved.Last
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	name, path, err := registry.checkPath(root.document.Path())
	if err != nil {
		return nil, err
	}
	registry.files[name] = path
	registry.last = name
	if err := registry.save(); err != nil {
		return nil, err
	}
	root.document.mu.Lock()
	// Keep the live archive path aligned when resolving symlinks or platform
	// path aliases, so Rename can move it along with the document. A separate
	// history archive remains the source of blobs during a pending restore.
	if root.document.archivePath == root.document.path {
		root.document.archivePath = path
	}
	root.document.path = path
	root.document.mu.Unlock()
	root.canvases, root.canvasName = registry, name
	registry.runtimes[name] = root
	return registry, nil
}

// BrowserConnected closes when the first canvas client connects to this server.
func (s *Server) BrowserConnected() <-chan struct{} {
	if s.canvases == nil {
		return nil
	}
	return s.canvases.browserConnected
}

// Called with mu held once the registry has been published.
func (c *canvasRegistry) checkPath(path string) (string, string, error) {
	path, err := canonicalDocumentPath(path)
	if err != nil {
		return "", "", err
	}
	if !strings.EqualFold(filepath.Ext(path), ".kavla") {
		return "", "", fmt.Errorf("select a .kavla document")
	}
	name := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\r\n\x00") {
		return "", "", fmt.Errorf("invalid canvas filename")
	}
	if strings.EqualFold(name, "api") || strings.EqualFold(name, "assets") {
		return "", "", fmt.Errorf("%q is reserved by Kavla; choose another filename", name)
	}
	// Public assets occupy root URL names as well.
	if file, err := c.root.assets.Open(name); err == nil {
		file.Close()
		return "", "", fmt.Errorf("%q is reserved by Kavla; choose another filename", name)
	}
	for existingName, existingPath := range c.files {
		if existingPath == path {
			return existingName, path, nil
		}
		if strings.EqualFold(existingName, name) {
			return "", "", fmt.Errorf("%w: a canvas named %q is already registered; choose a unique filename", os.ErrExist, name)
		}
	}
	return name, path, nil
}

func (c *canvasRegistry) save() error {
	data, err := json.MarshalIndent(savedCanvasRegistry{Files: c.files, Last: c.last}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(c.path), 0700); err != nil {
		return err
	}
	return atomicWriteFile(c.path, data, 0600)
}

func (s *Server) canvasURL() string {
	if s.canvases != nil {
		s.canvases.mu.Lock()
		defer s.canvases.mu.Unlock()
	}
	return "/" + url.PathEscape(s.canvasName)
}
func (s *Server) scopedURL(path string) string {
	if s.canvases == nil {
		return path
	}
	return s.canvasURL() + path
}

func (c *canvasRegistry) runtime(name string) (*Server, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closing {
		return nil, fmt.Errorf("Kavla is closing")
	}
	if runtime := c.runtimes[name]; runtime != nil {
		return runtime, nil
	}
	path, exists := c.files[name]
	if !exists {
		return nil, os.ErrNotExist
	}
	// OpenDocument also creates new documents. A bookmark must never do that.
	if info, err := os.Stat(path); err != nil {
		return nil, err
	} else if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("canvas is not a regular file")
	}
	document, err := OpenDocument(path)
	if err != nil {
		return nil, err
	}
	config, err := kavlaconfig.LoadConfigAllowMissing()
	if err != nil {
		document.CleanupWorkingCopy()
		return nil, err
	}
	runtime, err := NewServer(document, c.root.assets, config.Sources, c.root.verbose)
	if err != nil {
		document.CleanupWorkingCopy()
		return nil, err
	}
	runtime.canvases, runtime.canvasName = c, name
	c.runtimes[name] = runtime
	return runtime, nil
}

func (c *canvasRegistry) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/" {
		c.mu.Lock()
		name := c.last
		c.mu.Unlock()
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, "/"+url.PathEscape(name), http.StatusTemporaryRedirect)
		return
	}
	parts := strings.SplitN(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/", 2)
	name, err := url.PathUnescape(parts[0])
	if err != nil {
		http.Error(w, "invalid canvas URL", http.StatusBadRequest)
		return
	}
	if name == "api" {
		if r.URL.Path == "/api/canvases/import" && r.Method == http.MethodPost {
			c.root.serveLoggedRequest(w, r, "POST /api/canvases/import", c.root.sameOriginMutation(c.handleImport))
			return
		}
		if r.URL.Path == "/api/canvases" && r.Method == http.MethodGet {
			c.root.serveLoggedRequest(w, r, "GET /api/canvases", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, http.StatusOK, c.registeredCanvasEntries())
			}))
			return
		}
		if r.URL.Path == "/api/canvases/directories" && r.Method == http.MethodGet {
			c.root.serveLoggedRequest(w, r, "GET /api/canvases/directories", http.HandlerFunc(c.root.handleDirectories))
			return
		}
		if r.URL.Path == "/api/canvases/new" && r.Method == http.MethodPost {
			c.root.serveLoggedRequest(w, r, "POST /api/canvases/new", c.root.sameOriginMutation(c.root.handleNew))
			return
		}
		http.NotFound(w, r)
		return
	}
	c.mu.Lock()
	_, registered := c.files[name]
	c.mu.Unlock()
	if !registered {
		if file, err := c.root.assets.Open(strings.TrimPrefix(r.URL.Path, "/")); err == nil {
			file.Close()
			c.root.handleStatic(w, r)
		} else if r.Method == http.MethodGet && (len(parts) == 1 || parts[1] == "") {
			c.serveCanvasNotFound(w, name)
		} else {
			http.Error(w, "This canvas is not registered. Open its .kavla file from Kavla.", http.StatusNotFound)
		}
		return
	}
	apiPath, escapedAPIPath := "", ""
	if len(parts) == 2 {
		escapedAPIPath = "/" + parts[1]
		apiPath, err = url.PathUnescape(escapedAPIPath)
		if err != nil {
			http.Error(w, "invalid API URL", http.StatusBadRequest)
			return
		}
	}
	// MCP authenticates separately and can only reach an already open editor.
	// Don't hold the registry or editor locks while waiting for that editor's
	// own requests to run queries, stage changes and send back the result.
	if apiPath == "/api/mcp" {
		c.mu.Lock()
		runtime, closing := c.runtimes[name], c.closing
		c.mu.Unlock()
		if runtime == nil || closing {
			http.NotFound(w, r)
			return
		}
		runtime.serveMCP(w, r)
		return
	}
	stream := strings.HasSuffix(apiPath, "/events")
	sharedMutation := r.Method != http.MethodGet && (strings.HasPrefix(apiPath, "/api/cli/sources") || apiPath == "/api/agent/auth" || apiPath == "/api/session/compute-settings")
	if !stream {
		if sharedMutation {
			c.settings.Lock()
			defer c.settings.Unlock()
		} else {
			c.settings.RLock()
			defer c.settings.RUnlock()
		}
	}
	if stream {
		c.settings.RLock()
	}
	runtime, err := c.runtime(name)
	if stream {
		c.settings.RUnlock()
	}
	if err != nil {
		if r.Method == http.MethodGet && (apiPath == "" || apiPath == "/") {
			c.serveCanvasNotFound(w, name)
		} else {
			http.Error(w, "Could not open canvas: "+err.Error(), http.StatusNotFound)
		}
		return
	}
	if apiPath == "" || apiPath == "/" {
		if r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}
		c.mu.Lock()
		previous := c.last
		c.last = name
		err := c.save()
		if err != nil {
			c.last = previous
		} else {
			runtime.notifyDocumentChanged()
		}
		c.mu.Unlock()
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		if previous != name {
			runtime.logCLIOutput("Switched to canvas")
		}
		request := r.Clone(r.Context())
		request.URL.Path = "/"
		request.URL.RawPath = ""
		runtime.handleStatic(w, request)
		return
	}
	if !strings.HasPrefix(apiPath, "/api/") && apiPath != "/api" {
		http.NotFound(w, r)
		return
	}
	if apiPath == "/api/cli/events" || apiPath == "/api/agent/events" {
		http.NotFound(w, r)
		return
	}
	request := r.Clone(r.Context())
	request.URL.Path, request.URL.RawPath = apiPath, escapedAPIPath
	// Streaming ownership is acquired in handleRuntimeEvents. Navigation and
	// file browsing remain available to a tab that could not acquire it.
	mutation := r.Method != http.MethodGet && apiPath != "/api/session/load-path" && apiPath != "/api/session/new"
	if mutation {
		runtime.ownerMu.RLock()
		defer runtime.ownerMu.RUnlock()
		if runtime.ownerToken == "" || runtime.ownerContext.Err() != nil || r.Header.Get("X-Kavla-Editor") != runtime.ownerToken {
			if runtime.verbose || (apiPath != "/api/session/document" && apiPath != "/api/session/undo") {
				runtime.logCLIOutput("Canvas request rejected: editor ownership lost")
			}
			writeAPIError(w, http.StatusConflict, fmt.Errorf("this tab does not own the canvas editor; reconnect before changing it"))
			return
		}
		requestContext, cancel := context.WithCancel(r.Context())
		body := request.Body
		stop := context.AfterFunc(runtime.ownerContext, func() {
			cancel()
			if body != nil {
				_ = body.Close()
			}
		})
		defer cancel()
		defer stop()
		request = request.WithContext(requestContext)
	}
	if sharedMutation && apiPath == "/api/agent/auth" {
		for _, other := range c.snapshot() {
			other.agentMu.Lock()
			active := activeAgentRun(other.agentRun)
			other.agentMu.Unlock()
			if active {
				runtime.logCLIOutput("Could not change Agent authentication while a run is active")
				writeAPIError(w, 409, fmt.Errorf("stop active Agent runs before changing authentication"))
				return
			}
		}
	}
	runtime.canvasHandler.ServeHTTP(w, request)
}

func (c *canvasRegistry) snapshot() []*Server {
	c.mu.Lock()
	defer c.mu.Unlock()
	result := make([]*Server, 0, len(c.runtimes))
	for _, runtime := range c.runtimes {
		result = append(result, runtime)
	}
	return result
}

func (c *canvasRegistry) openPath(path string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	name, path, err := c.checkPath(path)
	if err != nil {
		return "", err
	}
	if info, err := os.Stat(path); err != nil {
		return "", err
	} else if !info.Mode().IsRegular() {
		return "", fmt.Errorf("canvas is not a regular file")
	}
	previous, exists := c.files[name]
	c.files[name] = path
	if err := c.save(); err != nil {
		if exists {
			c.files[name] = previous
		} else {
			delete(c.files, name)
		}
		return "", err
	}
	return "/" + url.PathEscape(name), nil
}

func (c *canvasRegistry) newDocument(directory, filename string, overwrite bool, canvasJSON string) (*Server, error) {
	path, err := resolveSelectedDocumentPath(directory, filename)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	name, path, err := c.checkPath(path)
	if err != nil {
		return nil, err
	}
	if c.runtimes[name] != nil {
		return nil, fmt.Errorf("this canvas is loaded; choose another filename")
	}
	document := &Document{}
	if err := document.NewAtPath(path, []byte(canvasJSON), overwrite); err != nil {
		return nil, err
	}
	defer document.CleanupWorkingCopy()
	previous, exists := c.files[name]
	c.files[name] = path
	if err := c.save(); err != nil {
		if exists {
			c.files[name] = previous
		} else {
			delete(c.files, name)
		}
		return nil, err
	}
	// The actual runtime is opened on navigation. The response only needs the
	// saved document's name, file size and URL.
	return &Server{document: document, canvases: c, canvasName: name}, nil
}

func (c *canvasRegistry) saveAs(runtime *Server, path string, overwrite bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	name, path, err := c.checkPath(path)
	if err != nil {
		return err
	}
	if other := c.runtimes[name]; other != nil && other != runtime {
		return fmt.Errorf("this canvas is loaded; choose another filename")
	}
	if path != runtime.document.Path() && !overwrite {
		if _, err := os.Stat(path); err == nil {
			return os.ErrExist
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	oldName, oldPath, oldLast := runtime.canvasName, runtime.document.Path(), c.last
	previous, exists := c.files[name]
	c.files[name], c.last = path, name
	if err := c.save(); err != nil {
		if exists {
			c.files[name] = previous
		} else {
			delete(c.files, name)
		}
		c.last = oldLast
		return err
	}
	if err := runtime.document.SaveAs(path); err != nil {
		if exists {
			c.files[name] = previous
		} else {
			delete(c.files, name)
		}
		c.last = oldLast
		return errors.Join(err, c.save())
	}
	if oldPath != path {
		delete(c.runtimes, oldName)
	}
	runtime.canvasName = name
	c.runtimes[name] = runtime
	return nil
}

func (c *canvasRegistry) rename(runtime *Server, path string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	oldName, oldPath, oldLast := runtime.canvasName, runtime.document.Path(), c.last
	delete(c.files, oldName)
	name, path, err := c.checkPath(path)
	c.files[oldName] = oldPath
	if err != nil {
		return err
	}
	if path == oldPath {
		return nil
	}
	if err := runtime.document.Rename(path); err != nil {
		return err
	}
	delete(c.files, oldName)
	c.files[name] = path
	if c.last == oldName {
		c.last = name
	}
	if err := c.save(); err != nil {
		delete(c.files, name)
		c.files[oldName], c.last = oldPath, oldLast
		return errors.Join(err, runtime.document.Rename(oldPath))
	}
	delete(c.runtimes, oldName)
	runtime.canvasName = name
	c.runtimes[name] = runtime
	return nil
}

func (c *canvasRegistry) closeOthers(ctx context.Context) error {
	c.mu.Lock()
	c.closing = true
	c.mu.Unlock()
	for _, runtime := range c.snapshot() {
		runtime.queriesMu.RLock()
		runtime.queries.Cancel()
		runtime.queriesMu.RUnlock()
		runtime.closeAgent()
	}
	c.settings.Lock()
	defer c.settings.Unlock()
	var result error
	for _, runtime := range c.snapshot() {
		if runtime != c.root {
			result = errors.Join(result, runtime.Close(ctx))
		}
	}
	return result
}
