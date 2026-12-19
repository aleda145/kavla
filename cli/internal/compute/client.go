package compute

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	kavlaconfig "github.com/aleda145/kavla/cli/internal/config"
	"github.com/aleda145/kavla/cli/internal/engine"
	"github.com/aleda145/kavla/cli/internal/spilldir"
	"github.com/apache/arrow/go/v14/arrow/array"
	"github.com/apache/arrow/go/v14/arrow/ipc"
)

const interruptedConnection = "worker connection interrupted"
const stoppedMessage = "DuckDB service stopped or lost its connection. Your canvas is still open. Run the operation again to restart compute"

type WorkerFailure struct {
	Message        string `json:"message"`
	CustomSettings bool   `json:"customSettings"`
}

type process struct {
	cmd        *exec.Cmd
	control    io.WriteCloser
	address    string
	token      string
	done       chan struct{}
	stopReason atomic.Pointer[string]
	failure    string // Published by closing done.
	started    time.Time
	limits     ready
}

// Client serializes operations for one document. A streaming Arrow result owns
// the gate until Release, so results cross the process boundary batch by batch.
type Client struct {
	ctx             context.Context
	cancel          context.CancelFunc
	config          configuration
	logf            func(string, ...interface{})
	verbosef        func(string, ...interface{})
	transport       *http.Transport
	http            *http.Client
	gate            chan struct{}
	mu              sync.Mutex
	sourcesNotifyMu sync.Mutex
	worker          *process
	statuses        []engine.SourceStatus
	sourcesChanged  func()
	onWorkerFailure func(WorkerFailure)
	closed          bool
	uploadsEnabled  bool
	workerError     string
	journal         []request // Successful source/view mutations, replayed after a crash.
	restoredViews   map[string]bool
	pythonCleanup   bool               // Owned by the compute gate.
	pythonCatalog   string             // Session database shared across worker restarts.
	pythonResults   map[string]request // Immutable DuckDB tables referenced by result views.

	historyDone       chan struct{}
	frameSample       *FrameSample // Pending until the next stats history tick. Protected by mu.
	previousWorkerPID int          // Protected by mu.
}

func New(ctx context.Context, sources map[string]kavlaconfig.SourceConfig, logf, verbosef func(string, ...interface{}), directories []string, historyPath string, onWorkerFailure func(WorkerFailure)) (*Client, error) {
	c, err := NewLazy(ctx, sources, logf, verbosef, directories, historyPath, onWorkerFailure)
	if err != nil {
		return nil, err
	}
	if _, err := c.call(ctx, request{Op: "initialize"}); err != nil {
		_ = c.Close()
		return nil, err
	}
	return c, nil
}

// NewLazy keeps canvas opening independent of native compute and source I/O.
// The first compute request starts the supervised worker through the same gate.
func NewLazy(ctx context.Context, sources map[string]kavlaconfig.SourceConfig, logf, verbosef func(string, ...interface{}), directories []string, historyPath string, onWorkerFailure func(WorkerFailure)) (*Client, error) {
	if logf == nil {
		logf = log.Printf
	}
	ctx, cancel := context.WithCancel(ctx)
	transport := &http.Transport{MaxIdleConnsPerHost: 1, IdleConnTimeout: time.Minute}
	c := &Client{
		ctx: ctx, cancel: cancel, logf: logf, verbosef: verbosef, transport: transport,
		onWorkerFailure: onWorkerFailure,
		http:            &http.Client{Transport: transport}, gate: make(chan struct{}, 1),
		config: configuration{Sources: sources, Directories: slices.Clone(directories), Verbose: verbosef != nil},
	}
	for name, source := range sources {
		c.statuses = append(c.statuses, engine.SourceStatus{Name: name, Type: source.Type})
	}
	if historyPath != "" {
		c.config.StatsHistoryPath = historyPath
		if err := c.startStatsHistory(historyPath); err != nil {
			cancel()
			return nil, fmt.Errorf("open DuckDB stats history: %w", err)
		}
	}
	return c, nil
}

func (c *Client) startWorker(ctx context.Context) (*process, ready, error) {
	userConfig, err := kavlaconfig.LoadConfigAllowMissing()
	if err != nil {
		return nil, ready{}, fmt.Errorf("load compute settings: %w", err)
	}
	settings, err := userConfig.Memory.Resolve()
	if err != nil {
		return nil, ready{}, err
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, ready{}, err
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, ready{}, err
	}
	config := c.config
	config.Memory = settings
	if userConfig.DuckDBThreads != nil {
		config.DuckDBThreads = *userConfig.DuckDBThreads
	}
	config.Token = hex.EncodeToString(secret)
	cmd := exec.Command(executable, workerArgument)
	control, err := cmd.StdinPipe()
	if err != nil {
		return nil, ready{}, err
	}
	// Own the read ends ourselves. Cmd.Wait must not close them before the
	// startup decoder has read a worker's final error message.
	stdout, stdoutChild, err := os.Pipe()
	if err != nil {
		_ = control.Close()
		return nil, ready{}, err
	}
	stderr, stderrChild, err := os.Pipe()
	if err != nil {
		_ = control.Close()
		_ = stdout.Close()
		_ = stdoutChild.Close()
		return nil, ready{}, err
	}
	cmd.Stdout = stdoutChild
	cmd.Stderr = stderrChild
	started := time.Now()
	if err := cmd.Start(); err != nil {
		_ = control.Close()
		_ = stdout.Close()
		_ = stdoutChild.Close()
		_ = stderr.Close()
		_ = stderrChild.Close()
		return nil, ready{}, fmt.Errorf("start DuckDB service: %w", err)
	}
	_ = stdoutChild.Close()
	_ = stderrChild.Close()
	p := &process{cmd: cmd, control: control, token: config.Token, done: make(chan struct{}), started: time.Now()}
	go func() {
		defer stderr.Close()
		scanner := bufio.NewScanner(stderr)
		scanner.Buffer(make([]byte, 4096), 1<<20)
		for scanner.Scan() {
			if data, ok := strings.CutPrefix(scanner.Text(), sourceStatusPrefix); ok {
				var status engine.SourceStatus
				if err := json.Unmarshal([]byte(data), &status); err == nil {
					c.updateWorkerSourceStatuses(p, []engine.SourceStatus{status})
					c.logSourceStatus(p, status)
					continue
				}
			}
			c.logWorker(p, "%s", scanner.Text())
		}
		// Keep draining even if a native extension emits an unusually long line.
		if err := scanner.Err(); err != nil {
			c.logWorker(p, "Stopped forwarding DuckDB stderr: %v", err)
		}
		_, _ = io.Copy(io.Discard, stderr)
	}()
	go func() {
		waitErr := cmd.Wait()
		reason := p.stopReason.Load()
		switch {
		case reason == nil:
			p.failure = "DuckDB worker crashed"
			if waitErr != nil {
				p.failure += fmt.Sprintf(" (%v)", waitErr)
			} else {
				p.failure = "DuckDB worker exited unexpectedly"
			}
		case *reason == interruptedConnection:
			p.failure = "Lost the DuckDB worker connection; Kavla stopped the worker"
		}
		if p.failure != "" && settings.LimitMiB > 0 {
			p.failure += fmt.Sprintf(". Configured memory budget: %d MiB", settings.LimitMiB)
		}
		if err := spilldir.Cleanup(); err != nil {
			c.logWorker(p, "Could not clean up DuckDB spill files: %v", err)
		}
		close(p.done)
		if p.failure != "" {
			c.logWorker(p, "%s", p.failure)
			if c.onWorkerFailure != nil {
				c.onWorkerFailure(WorkerFailure{
					Message:        p.failure,
					CustomSettings: settings.Configured || settings.Enforcement != "auto" || config.DuckDBThreads > 0,
				})
			}
		} else {
			c.logWorker(p, "DuckDB worker stopped (%s)", *reason)
		}
		c.mu.Lock()
		isCurrent := c.worker == p
		c.mu.Unlock()
		if isCurrent {
			c.notifySourcesChanged()
		}
	}()
	startup := make(chan ready, 1)
	go func() {
		defer stdout.Close()
		if err := json.NewEncoder(control).Encode(config); err != nil {
			startup <- ready{Error: fmt.Sprintf("send compute configuration: %v", err)}
			return
		}
		var result ready
		if err := json.NewDecoder(io.LimitReader(stdout, 4<<20)).Decode(&result); err != nil {
			result.Error = fmt.Sprintf("read compute startup: %v", err)
		}
		startup <- result
		// Native extensions may write to stdout after the handshake. Drain it
		// so logging cannot block their query threads on a full pipe.
		_, _ = io.Copy(io.Discard, stdout)
	}()
	c.verboseWorker(p, "Starting DuckDB worker")
	select {
	case result := <-startup:
		if result.Error != "" {
			p.stopping("startup failed")
			p.kill()
			return nil, ready{}, fmt.Errorf("start DuckDB service: %s", result.Error)
		}
		p.address = "http://" + result.Address + "/execute"
		c.logWorkerStarted(p, result, time.Since(started))
		for _, status := range result.Statuses {
			c.logSourceStatus(p, status)
		}
		p.limits = result
		return p, result, nil
	case <-ctx.Done():
		p.stopping("startup interrupted")
		p.kill()
		return nil, ready{}, ctx.Err()
	}
}

func (p *process) stopping(reason string) {
	p.stopReason.CompareAndSwap(nil, &reason)
}

func (p *process) kill() {
	_ = p.control.Close()
	_ = p.cmd.Process.Kill()
	<-p.done
}

func (c *Client) ensureWorker(ctx context.Context) (_ *process, startupErr error) {
	c.mu.Lock()
	p := c.worker
	closed := c.closed
	c.mu.Unlock()
	if closed || c.ctx.Err() != nil {
		return nil, context.Canceled
	}
	if p != nil {
		select {
		case <-p.done:
			_ = p.control.Close()
		default:
			return p, nil
		}
	}
	c.mu.Lock()
	if p != nil {
		c.previousWorkerPID = p.cmd.Process.Pid
	}
	previousPID := c.previousWorkerPID
	c.worker = nil
	c.workerError = ""
	c.markSourcesDisconnectedLocked()
	c.mu.Unlock()
	c.notifySourcesChanged()
	defer func() {
		if startupErr != nil {
			c.logf("Could not start DuckDB worker: %v", startupErr)
			c.mu.Lock()
			c.workerError = startupErr.Error()
			c.mu.Unlock()
		}
		c.notifySourcesChanged()
	}()
	startupCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	next, info, err := c.startWorker(startupCtx)
	cancel()
	if err != nil {
		return nil, err
	}
	replayed := 0
	for _, req := range c.journal {
		if req.Op == "create-view" {
			// Restore views on demand. A view referencing a subsequently deleted
			// table must not prevent recovery of the rest of the document.
			continue
		}
		// Re-importing large files may legitimately take longer than worker
		// startup. Keep it cancellable by the request/session, without imposing
		// the handshake timeout on the document's data.
		if req.Op == "import" {
			req.Op = "register-upload"
		}
		if _, err := c.sendJSON(ctx, next, req); err != nil {
			c.logWorker(next, "Could not replay DuckDB source changes (%d completed)", replayed)
			next.stopping("source recovery failed")
			next.kill()
			return nil, fmt.Errorf("restore DuckDB service: %w", err)
		}
		replayed++
	}
	// SQL may reference a Python snapshot directly, before its result page
	// is requested. Restore these local views without executing any scripts.
	if c.pythonCatalog != "" {
		if _, err := c.sendJSON(ctx, next, request{Op: "python-attach", Path: c.pythonCatalog}); err != nil {
			next.stopping("Python catalog recovery failed")
			next.kill()
			return nil, fmt.Errorf("restore Python catalog: %w", err)
		}
	}
	for _, snapshot := range c.pythonResults {
		if _, err := c.sendJSON(ctx, next, snapshot); err != nil {
			next.stopping("Python result recovery failed")
			next.kill()
			return nil, fmt.Errorf("restore Python result: %w", err)
		}
	}
	c.schedulePythonCleanup()
	c.mu.Lock()
	if c.closed || c.ctx.Err() != nil {
		c.mu.Unlock()
		next.stopping("canvas closed during startup")
		next.kill()
		return nil, context.Canceled
	}
	c.worker = next
	c.previousWorkerPID = 0
	c.restoredViews = make(map[string]bool)
	c.statuses = info.Statuses
	c.workerError = ""
	c.mu.Unlock()
	if previousPID != 0 {
		c.logWorker(next, "Replaced DuckDB worker %d (source changes replayed: %d)", previousPID, replayed)
	}
	return next, nil
}

func (c *Client) operation(ctx context.Context) (context.Context, func(), error) {
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(c.ctx, cancel)
	finishWait := c.verboseWait(ctx, nil, "the compute slot")
	select {
	case c.gate <- struct{}{}:
		finishWait(nil)
		return ctx, func() { stop(); cancel(); <-c.gate }, nil
	case <-ctx.Done():
		finishWait(ctx.Err())
		stop()
		cancel()
		return nil, nil, ctx.Err()
	}
}

func (p *process) failureMessage() string {
	select {
	case <-p.done:
		if p.failure != "" {
			return p.failure
		}
	default:
	}
	return stoppedMessage
}

func (c *Client) invalidate(ctx context.Context, p *process, req request) {
	// Closing the worker HTTP request cancels DuckDB's QueryContext. Keep the
	// session and its prepared views alive when a chart abandons its read.
	if req.chart && ctx.Err() == context.Canceled {
		return
	}
	if ctx.Err() != nil {
		p.stopping("request canceled or timed out")
	} else if p.stopReason.Load() == nil {
		// A dead worker's socket can close just before Wait reports its exit.
		// Give the supervisor a chance to collect the real status before killing it.
		select {
		case <-p.done:
		case <-ctx.Done():
			p.stopping("request canceled or timed out")
		case <-time.After(200 * time.Millisecond):
			p.stopping(interruptedConnection)
		}
	}
	// Cancellation also discards the worker: an interrupted mutation must not
	// keep running after its caller rolls back an upload or deletes a file.
	p.kill()
	c.mu.Lock()
	if c.worker == p {
		c.worker = nil
		c.previousWorkerPID = p.cmd.Process.Pid
		c.workerError = p.failureMessage()
	}
	c.mu.Unlock()
	c.notifySourcesChanged()
}

func (c *Client) send(ctx context.Context, p *process, req request) (*http.Response, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	var payload io.Reader = bytes.NewReader(body)
	if req.arrow != nil {
		payload = io.MultiReader(payload, req.arrow)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, p.address, payload)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+p.token)
	if req.arrow == nil {
		httpReq.Header.Set("Content-Type", "application/json")
	} else {
		httpReq.Header.Set("Content-Type", "application/octet-stream")
	}
	if ctx.Err() == nil {
		c.logSQL(ctx, p, req)
	}
	finishWait := c.verboseWait(ctx, p, "the worker response to "+req.Op)
	result, err := c.http.Do(httpReq)
	finishWait(err)
	if err != nil {
		if req.Op != "estimate-ready" {
			c.invalidate(ctx, p, req)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("%s: %w", p.failureMessage(), err)
	}
	if data := result.Header.Get(sourceStatusesHeader); data != "" {
		var statuses []engine.SourceStatus
		if err := json.Unmarshal([]byte(data), &statuses); err != nil {
			_ = result.Body.Close()
			c.invalidate(ctx, p, req)
			return nil, fmt.Errorf("read compute source statuses: %w", err)
		}
		c.updateWorkerSourceStatuses(p, statuses)
	}
	return result, nil
}

func (c *Client) updateWorkerSourceStatuses(p *process, statuses []engine.SourceStatus) {
	c.mu.Lock()
	changed := false
	if c.worker == p && !c.closed {
		for _, status := range statuses {
			for i := range c.statuses {
				// Pipe progress and HTTP snapshots can arrive in either order.
				if c.statuses[i].Name == status.Name && status.Revision >= c.statuses[i].Revision && c.statuses[i] != status {
					c.statuses[i] = status
					changed = true
					break
				}
			}
		}
	}
	c.mu.Unlock()
	if changed {
		c.notifySourcesChanged()
	}
}

func (c *Client) sendJSON(ctx context.Context, p *process, req request) (response, error) {
	res, err := c.send(ctx, p, req)
	if err != nil {
		return response{}, err
	}
	defer res.Body.Close()
	var result response
	if err := json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(&result); err != nil {
		if req.Op != "estimate-ready" {
			c.invalidate(ctx, p, req)
		}
		return result, fmt.Errorf("%s: %w", p.failureMessage(), err)
	}
	if result.Error != "" {
		return result, fmt.Errorf("%s", result.Error)
	}
	if res.StatusCode != http.StatusOK {
		return result, fmt.Errorf("compute service returned HTTP %d", res.StatusCode)
	}
	return result, nil
}

func (c *Client) call(ctx context.Context, req request) (response, error) {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return response{}, err
	}
	defer done()
	p, err := c.ensureWorker(ctx)
	if err != nil {
		return response{}, err
	}
	if err := c.restoreView(ctx, p, req); err != nil {
		return response{}, err
	}
	result, err := c.sendJSON(ctx, p, req)
	if err == nil {
		c.remember(req)
		if req.Op == "create-view" || req.Op == "drop-view" {
			c.schedulePythonCleanup()
		}
	}
	return result, err
}

func (c *Client) remember(req request) {
	op, id := req.Op, req.ID
	switch op {
	case "import", "create-view":
		if op == "create-view" {
			c.restoredViews[id] = true
		}
	case "mount":
		id = req.Source
	case "drop-upload":
		op = "import"
	case "drop-view":
		op = "create-view"
		delete(c.restoredViews, id)
	default:
		return
	}
	for i, previous := range c.journal {
		previousID := previous.ID
		if previous.Op == "mount" {
			previousID = previous.Source
		}
		if previous.Op == op && previousID == id {
			if req.Op == op {
				c.journal[i] = req
				return
			}
			c.journal = slices.Delete(c.journal, i, i+1)
			break
		}
	}
	if req.Op == op {
		c.journal = append(c.journal, req)
	}
}

func (c *Client) restoreView(ctx context.Context, p *process, req request) error {
	switch req.Op {
	case "count", "schema", "page", "export-result":
	default:
		return nil
	}
	if c.restoredViews[req.ID] {
		return nil
	}
	for _, previous := range c.journal {
		if previous.Op == "create-view" && previous.ID == req.ID {
			if _, err := c.sendJSON(ctx, p, previous); err != nil {
				c.logWorker(p, "Could not restore query view")
				return fmt.Errorf("restore query result: %w", err)
			}
			c.restoredViews[req.ID] = true
			c.logWorker(p, "Restored query view")
			break
		}
	}
	return nil
}

func (c *Client) query(ctx context.Context, req request) (array.RecordReader, error) {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return nil, err
	}
	success := false
	defer func() {
		if !success {
			done()
		}
	}()
	p, err := c.ensureWorker(ctx)
	if err != nil {
		return nil, err
	}
	if err := c.restoreView(ctx, p, req); err != nil {
		return nil, err
	}
	res, err := c.send(ctx, p, req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		defer res.Body.Close()
		var result response
		if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&result); err != nil {
			c.invalidate(ctx, p, req)
			return nil, fmt.Errorf("%s: %w", p.failureMessage(), err)
		}
		return nil, fmt.Errorf("%s", result.Error)
	}
	reader, err := ipc.NewReader(res.Body)
	if err != nil {
		_ = res.Body.Close()
		c.invalidate(ctx, p, req)
		return nil, fmt.Errorf("%s: %w", p.failureMessage(), err)
	}
	result := &streamReader{Reader: reader, response: res, done: done, failed: func(abandoned bool) string {
		if req.chart && ctx.Err() == context.Canceled {
			return ctx.Err().Error()
		}
		if abandoned {
			p.stopping("result reader closed")
		}
		c.invalidate(ctx, p, req)
		return p.failureMessage()
	}}
	result.refs.Store(1)
	success = true
	return result, nil
}

type streamReader struct {
	*ipc.Reader
	response *http.Response
	done     func()
	failed   func(abandoned bool) string
	refs     atomic.Int64
	err      error
	finished bool
}

func (r *streamReader) Retain() { r.refs.Add(1) }
func (r *streamReader) Release() {
	if r.refs.Add(-1) == 0 {
		r.Reader.Release()
		_ = r.response.Body.Close()
		if !r.finished {
			r.failed(true)
		}
		r.done()
	}
}
func (r *streamReader) Next() bool {
	if r.finished {
		return false
	}
	if r.Reader.Next() {
		return true
	}
	r.finished = true
	_, transportErr := io.Copy(io.Discard, r.response.Body)
	if r.Reader.Err() != nil || transportErr != nil || r.response.Trailer.Get(completeTrailer) != "1" {
		r.err = fmt.Errorf("%s; the result was interrupted", r.failed(false))
	}
	return false
}
func (r *streamReader) Err() error { return r.err }

// Suspend releases the native process while retaining the replay journal and
// session context. The next operation restores compute through ensureWorker.
func (c *Client) Suspend(ctx context.Context) error {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return err
	}
	defer done()
	return c.stopWorker(ctx, "canvas idle")
}

func (c *Client) Restart(ctx context.Context) error {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return err
	}
	defer done()
	if err := c.stopWorker(ctx, "restart requested"); err != nil {
		return err
	}
	_, err = c.ensureWorker(ctx)
	return err
}

// The caller holds the operation gate through shutdown and any replacement.
func (c *Client) stopWorker(ctx context.Context, reason string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	p := c.worker
	if p != nil {
		c.previousWorkerPID = p.cmd.Process.Pid
		p.stopping(reason)
	}
	c.worker = nil
	c.workerError = ""
	c.markSourcesDisconnectedLocked()
	c.mu.Unlock()
	c.notifySourcesChanged()
	c.restoredViews = nil
	c.transport.CloseIdleConnections()
	if p == nil {
		return nil
	}
	_ = p.control.Close()
	timer := time.NewTimer(4 * time.Second)
	defer timer.Stop()
	select {
	case <-p.done:
	case <-ctx.Done():
		p.kill()
	case <-timer.C:
		p.kill()
	}
	return nil
}

func (c *Client) Close() error {
	c.cancel()
	if c.historyDone != nil {
		<-c.historyDone
	}
	c.mu.Lock()
	c.closed = true
	p := c.worker
	if p != nil {
		p.stopping("canvas closed")
	}
	c.worker = nil
	c.mu.Unlock()
	c.transport.CloseIdleConnections()
	if p != nil {
		_ = p.control.Close()
		select {
		case <-p.done:
		case <-time.After(4 * time.Second):
			p.kill()
		}
	}
	// Source changes can close this session while the canvas stays open.
	// An outstanding stream owns the gate until Release. In that case the
	// canvas still removes the transient directory on shutdown.
	select {
	case c.gate <- struct{}{}:
		if c.pythonCatalog != "" {
			for _, path := range []string{c.pythonCatalog, c.pythonCatalog + ".wal"} {
				if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
					c.logf("Could not remove Python result catalog: %v", err)
				}
			}
		}
		<-c.gate
	default:
	}
	return nil
}

func (c *Client) EnableUploadedFiles() {
	c.mu.Lock()
	c.uploadsEnabled = true
	c.mu.Unlock()
}

// The handler must not acquire the caller's session/operation locks. It runs
// outside mu so it can read SourceStatuses without blocking worker startup.
func (c *Client) SetSourcesChangedHandler(handler func()) {
	c.mu.Lock()
	c.sourcesChanged = handler
	c.mu.Unlock()
}

func (c *Client) notifySourcesChanged() {
	// Worker exit and operation callbacks can race. Keep snapshots and delivery
	// ordered so an older snapshot cannot overwrite a newer one in the browser.
	c.sourcesNotifyMu.Lock()
	defer c.sourcesNotifyMu.Unlock()
	c.mu.Lock()
	handler := c.sourcesChanged
	closed := c.closed
	c.mu.Unlock()
	if handler != nil && !closed {
		handler()
	}
}

func (c *Client) markSourcesDisconnectedLocked() {
	for i := range c.statuses {
		c.statuses[i].Available = false
		c.statuses[i].Loading = false
		c.statuses[i].Revision = 0
		c.statuses[i].Error = ""
	}
}

func (c *Client) SourceStatuses() []engine.SourceStatus {
	c.mu.Lock()
	defer c.mu.Unlock()
	statuses := slices.Clone(c.statuses)
	if c.uploadsEnabled {
		statuses = append(statuses, engine.SourceStatus{Name: engine.UploadedFilesSource, Type: "duckdb", Available: true})
	}
	message := c.workerError
	if c.worker != nil {
		select {
		case <-c.worker.done:
			message = c.worker.failureMessage()
		default:
		}
	}
	if message != "" {
		for i := range statuses {
			statuses[i].Available = false
			statuses[i].Loading = false
			statuses[i].Error = message
		}
	}
	slices.SortFunc(statuses, func(a, b engine.SourceStatus) int {
		if a.Name < b.Name {
			return -1
		}
		if a.Name > b.Name {
			return 1
		}
		return 0
	})
	return statuses
}
