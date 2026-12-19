package session

import (
	"context"
	"crypto/sha256"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/aleda145/kavla/cli/internal/compute"
	kavlaconfig "github.com/aleda145/kavla/cli/internal/config"
	"github.com/aleda145/kavla/cli/internal/engine"
	"github.com/aleda145/kavla/cli/internal/python"
	"github.com/aleda145/kavla/cli/internal/runner"
	"github.com/aleda145/kavla/cli/internal/sources"
	"github.com/apache/arrow/go/v14/arrow/array"
)

type Client interface {
	SendJSON(msg map[string]interface{}) error
	SendResultData(shapeID string, format runner.ResultFormat, data []byte, rowCount int64, transient bool) error
	ResolveBlobURL(blobID string) (string, error)
}

type Session struct {
	StatsHistoryPath   string
	OnWorkerFailure    func(compute.WorkerFailure)
	sources            map[string]kavlaconfig.SourceConfig
	allowedDirectories []string
	engine             *compute.Client
	pythonRunner       python.Runner
	logf               func(string, ...interface{})
	verbosef           func(string, ...interface{})
	ctx                context.Context
	cancel             context.CancelFunc
	mu                 sync.Mutex
	queries            map[string]activeQuery
	results            map[string]QueryResultMetadata
	nextQueryID        uint64
}

type activeQuery struct {
	cancel func()
	name   string
	id     uint64
}

type SessionTransport struct {
	client   Client
	logf     func(string, ...interface{})
	verbosef func(string, ...interface{})
}

type ResultColumn struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type QueryResult struct {
	Scan           *sources.QueryScan `json:"scan,omitempty"`
	RowCount       int64              `json:"rowCount"`
	RowCountSource string             `json:"-"`
	Schema         []ResultColumn     `json:"schema"`
}

type QueryResultMetadata struct {
	Name     string
	RowCount int64
}

func New(sources map[string]kavlaconfig.SourceConfig) *Session {
	return NewWithAllowedDirectories(sources, nil)
}

func NewWithAllowedDirectories(sources map[string]kavlaconfig.SourceConfig, allowedDirectories []string) *Session {
	if sources == nil {
		sources = make(map[string]kavlaconfig.SourceConfig)
	}
	return &Session{
		sources:            sources,
		allowedDirectories: append([]string(nil), allowedDirectories...),
		queries:            make(map[string]activeQuery),
		results:            make(map[string]QueryResultMetadata),
	}
}

func (s *Session) SetLogger(logf func(string, ...interface{})) {
	s.logf = logf
}

func (s *Session) SetVerboseLogger(verbosef func(string, ...interface{})) {
	s.verbosef = verbosef
}

func (s *Session) log(format string, args ...interface{}) {
	if s.logf != nil {
		s.logf(format, args...)
	}
}

func (s *Session) verbose(format string, args ...interface{}) {
	if s.verbosef != nil {
		s.verbosef(format, args...)
	}
}

func (s *Session) Start() error {
	s.ctx, s.cancel = context.WithCancel(context.Background())
	eng, err := compute.New(s.ctx, s.sources, s.logf, s.verbosef, s.allowedDirectories, s.StatsHistoryPath, s.OnWorkerFailure)
	if err != nil {
		s.cancel()
		s.ctx = nil
		s.cancel = nil
		return err
	}
	s.engine = eng
	return nil
}

func (s *Session) StartLazy() error {
	s.ctx, s.cancel = context.WithCancel(context.Background())
	eng, err := compute.NewLazy(s.ctx, s.sources, s.logf, s.verbosef, s.allowedDirectories, s.StatsHistoryPath, s.OnWorkerFailure)
	if err != nil {
		s.cancel()
		return err
	}
	s.engine = eng
	return nil
}

func (s *Session) Cancel() {
	if s.cancel != nil {
		s.cancel()
	}
	s.mu.Lock()
	for shapeID, query := range s.queries {
		query.cancel()
		delete(s.queries, shapeID)
	}
	s.mu.Unlock()
}

func (s *Session) Close() error {
	s.Cancel()
	s.pythonRunner.Close()
	if s.engine == nil {
		return nil
	}
	return s.engine.Close()
}

func (s *Session) RestartCompute(ctx context.Context) error {
	if s.engine == nil {
		return fmt.Errorf("compute session is unavailable")
	}
	return s.engine.Restart(ctx)
}

func (s *Session) SuspendCompute(ctx context.Context) error {
	s.pythonRunner.Close()
	if s.engine == nil {
		return nil
	}
	return s.engine.Suspend(ctx)
}

func (s *Session) SourceList() []map[string]interface{} {
	if s.engine != nil {
		statuses := s.engine.SourceStatuses()
		sourceList := make([]map[string]interface{}, 0, len(statuses))
		for _, status := range statuses {
			entry := map[string]interface{}{
				"name":      status.Name,
				"type":      status.Type,
				"available": status.Available,
				"loading":   status.Loading,
				"builtin":   status.Name == engine.UploadedFilesSource,
			}
			if status.Error != "" {
				entry["error"] = status.Error
			}
			sourceList = append(sourceList, entry)
		}
		return sourceList
	}

	sourceList := make([]map[string]interface{}, 0, len(s.sources))
	for name, src := range s.sources {
		sourceList = append(sourceList, map[string]interface{}{
			"name":      name,
			"type":      src.Type,
			"available": true,
		})
	}
	return sourceList
}

func (s *Session) SetSourcesChangedHandler(handler func([]map[string]interface{})) {
	s.engine.SetSourcesChangedHandler(func() {
		handler(s.SourceList())
	})
}

func (s *Session) HandleQuery(client Client, req runner.QueryRequest) {
	err := s.ExecuteQuery(s.ctx, client, req)
	if err == nil || err == context.Canceled {
		return
	}
	_ = client.SendJSON(map[string]interface{}{
		"type":    "query_error",
		"error":   err.Error(),
		"shapeId": req.ShapeId,
	})
}

func (s *Session) ExecuteQuery(parent context.Context, client Client, req runner.QueryRequest) (queryErr error) {
	queryCtx, finish := s.beginActiveQuery(parent, req)
	defer func() { finish(queryErr) }()
	started := time.Now()

	if err := s.mountRemoteFileSources(queryCtx, client, req.MountedFileSources); err != nil {
		if queryCtx.Err() != nil {
			return context.Canceled
		}
		return err
	}

	result, err := runner.Execute(queryCtx, req, &SessionTransport{
		client:   client,
		logf:     s.logf,
		verbosef: s.verbosef,
	}, s.engine)
	if err != nil {
		if queryCtx.Err() != nil {
			return context.Canceled
		}
		return err
	}

	s.log("%sQuery finished in %s (%d rows, %d result bytes sent)", compute.QueryLogPrefix(queryCtx), time.Since(started).Round(time.Millisecond), result.RowCount, result.DataSize)
	return nil
}

func (s *Session) beginActiveQuery(parent context.Context, req runner.QueryRequest) (context.Context, func(error)) {
	started := time.Now()
	queryCtx, cancel := context.WithCancel(parent)
	stopSessionCancellation := context.AfterFunc(s.ctx, cancel)
	s.mu.Lock()
	if existing, ok := s.queries[req.ShapeId]; ok {
		existing.cancel()
	}
	s.nextQueryID++
	queryID := s.nextQueryID
	s.queries[req.ShapeId] = activeQuery{
		cancel: cancel,
		name:   req.QueryName,
		id:     queryID,
	}
	s.mu.Unlock()
	queryCtx = compute.WithQueryLog(queryCtx, req.QueryName, req.SQL)
	finish := func(err error) {
		canceled := queryCtx.Err()
		stopSessionCancellation()
		cancel()
		s.mu.Lock()
		if active, ok := s.queries[req.ShapeId]; ok && active.id == queryID {
			delete(s.queries, req.ShapeId)
		}
		s.mu.Unlock()
		if err != nil && canceled == nil {
			s.log("%sQuery failed after %s: %v", compute.QueryLogPrefix(queryCtx), time.Since(started).Round(time.Millisecond), err)
		}
	}
	return queryCtx, finish
}

const FirstPageSize = 1000

// SendFirstPage consumes the page synchronously, before any total or scan lookup.
type SendFirstPage func([]ResultColumn, array.RecordReader) (int64, error)

func (s *Session) RunQuery(parent context.Context, client Client, req runner.QueryRequest, sendPage SendFirstPage) (_ *QueryResult, queryErr error) {
	if req.ChartRowCount != nil {
		local := req.SourceName == engine.UploadedFilesSource || s.sources[req.SourceName].Type == "duckdb"
		if *req.ChartRowCount < 0 || req.Transient || req.Restore || !local ||
			(req.ExecutionEngine != "" && req.ExecutionEngine != "duckdb") {
			return nil, fmt.Errorf("chart row counts require a nonnegative count and a local DuckDB query")
		}
	}
	queryCtx, finish := s.beginActiveQuery(parent, req)
	defer func() { finish(queryErr) }()

	if err := s.mountRemoteFileSources(queryCtx, client, req.MountedFileSources); err != nil {
		return nil, err
	}
	readScan := req.ExecutionEngine == "bigquery"
	if readScan {
		// Stable across reruns so the tracking comment does not bust query caches.
		tagInput := req.ShapeId
		if req.Transient {
			tagInput = req.SourceName + "\x00" + req.SQL
		}
		tag := sha256.Sum256([]byte(tagInput))
		req.SQL = strings.TrimSuffix(strings.TrimSpace(req.SQL), ";") + fmt.Sprintf("\n/* kavla:%x */", tag[:16])
	}
	startedAt := time.Now()
	preparedSQL, err := runner.PreparePreviewSQLContext(queryCtx, req, s.engine, 0)
	if err != nil {
		return nil, err
	}
	if err := s.engine.CreateResultView(queryCtx, req.ShapeId, preparedSQL); err != nil {
		if queryCtx.Err() != nil {
			return nil, context.Canceled
		}
		return nil, err
	}
	var schema []ResultColumn
	var rowCount int64
	if sendPage != nil {
		page, err := s.engine.QueryResultPage(queryCtx, req.ShapeId, 0, FirstPageSize, 0)
		if err != nil {
			return nil, err
		}
		fields := page.Schema().Fields()
		schema = make([]ResultColumn, len(fields))
		for i, field := range fields {
			typeName, ok := field.Metadata.GetValue(engine.DuckDBTypeMetadata)
			if !ok {
				page.Release()
				return nil, fmt.Errorf("missing DuckDB type for result column %q", field.Name)
			}
			schema[i] = ResultColumn{Name: field.Name, Type: typeName}
		}
		rowCount, err = sendPage(schema, page)
		page.Release()
		if err != nil {
			return nil, err
		}
	} else {
		engineSchema, err := s.engine.ResultSchema(queryCtx, req.ShapeId)
		if err != nil {
			return nil, err
		}
		schema = make([]ResultColumn, len(engineSchema))
		for index, field := range engineSchema {
			schema[index] = ResultColumn{Name: field.Name, Type: field.Type}
		}
	}
	scanFinishedAt := time.Now()
	// A short page already contains every row. For a full page, reuse the
	// scatter count only when it covers at least the rows we just sent.
	var rowCountSource string
	switch {
	case sendPage != nil && rowCount < FirstPageSize:
		rowCountSource = "first page"
	case req.ChartRowCount != nil && *req.ChartRowCount >= rowCount:
		rowCountSource = "chart"
		rowCount = *req.ChartRowCount
	default:
		rowCountSource = "COUNT(*)"
		rowCount, err = s.engine.ResultRowCount(queryCtx, req.ShapeId)
		if err != nil {
			return nil, err
		}
		if sendPage == nil {
			scanFinishedAt = time.Now()
		}
	}
	var scan *sources.QueryScan
	if readScan {
		scan, err = s.engine.ReadQueryScan(queryCtx, req.SourceName, req.SQL, startedAt, scanFinishedAt)
		if err != nil {
			if queryCtx.Err() != nil {
				return nil, queryCtx.Err()
			}
			// Keep successful results usable when metadata permissions are missing,
			// but expose the failure to the footer instead of reporting zero bytes.
			scan = &sources.QueryScan{Error: err.Error()}
			s.log("Could not read scanned bytes: %v", err)
		}
	}
	s.mu.Lock()
	s.results[req.ShapeId] = QueryResultMetadata{Name: strings.TrimSpace(req.QueryName), RowCount: rowCount}
	s.mu.Unlock()
	return &QueryResult{RowCount: rowCount, RowCountSource: rowCountSource, Schema: schema, Scan: scan}, nil
}

func (s *Session) QueryResultPage(ctx context.Context, shapeID string, offset, limit int) (array.RecordReader, error) {
	return s.engine.QueryResultPage(ctx, shapeID, offset, limit, 0)
}

func (s *Session) OrderedQueryResultPage(ctx context.Context, shapeID string, offset, limit, orderBy int) (array.RecordReader, error) {
	return s.engine.QueryResultPage(ctx, shapeID, offset, limit, orderBy)
}

func (s *Session) ExportQueryResult(ctx context.Context, shapeID, format, outputPath string, orderBy int) (QueryResultMetadata, error) {
	if strings.TrimSpace(shapeID) == "" {
		return QueryResultMetadata{}, fmt.Errorf("shape id is required")
	}
	if strings.TrimSpace(outputPath) == "" {
		return QueryResultMetadata{}, fmt.Errorf("query result export path is required")
	}
	metadata, ok := s.QueryResultMetadata(shapeID)
	if !ok {
		return QueryResultMetadata{}, fmt.Errorf("query result is not loaded")
	}
	if err := s.engine.ExportResult(ctx, shapeID, format, outputPath, orderBy); err != nil {
		return QueryResultMetadata{}, err
	}
	return metadata, nil
}

func (s *Session) HasQueryResult(shapeID string) bool {
	_, ok := s.QueryResultMetadata(shapeID)
	return ok
}

func (s *Session) QueryResultMetadata(shapeID string) (QueryResultMetadata, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	metadata, ok := s.results[shapeID]
	return metadata, ok
}

func (s *Session) DropResults(ctx context.Context, shapeIDs []string) error {
	for _, shapeID := range shapeIDs {
		if err := s.engine.DropResult(ctx, shapeID); err != nil {
			return err
		}
		s.mu.Lock()
		delete(s.results, shapeID)
		s.mu.Unlock()
	}
	return nil
}

func (s *Session) mountRemoteFileSources(ctx context.Context, client Client, mountedFileSources []runner.MountedFileSource) error {
	for _, mountedFileSource := range mountedFileSources {
		started := time.Now()
		fileReference := mountedFileSource.BlobID
		if fileReference == "" {
			fileReference = mountedFileSource.R2ObjectKey
		}
		blobURL, err := client.ResolveBlobURL(fileReference)
		if err != nil {
			return fmt.Errorf("failed to resolve canvas file for %q: %w", mountedFileSource.SourceName, err)
		}

		s.verbose("Mounting canvas file source=%q", mountedFileSource.SourceName)

		if err := s.engine.MountRemoteFileSource(ctx, mountedFileSource.SourceName, mountedFileSource.FileName, blobURL); err != nil {
			return err
		}
		s.log("Mounted file source %q in %s", mountedFileSource.SourceName, time.Since(started).Round(time.Millisecond))
	}

	return nil
}

func (s *Session) CancelQuery(shapeID string) (string, bool) {
	s.mu.Lock()

	query, ok := s.queries[shapeID]
	if !ok {
		s.mu.Unlock()
		return "", false
	}

	query.cancel()
	delete(s.queries, shapeID)
	s.mu.Unlock()
	if query.name == "" {
		s.log("Canceled query")
	} else {
		s.log("Canceled query %q", query.name)
	}
	return query.name, true
}

func (s *Session) GetTables(sourceName string) ([]string, error) {
	return s.GetTablesContext(s.ctx, sourceName)
}

func (s *Session) GetTablesContext(ctx context.Context, sourceName string) ([]string, error) {
	if strings.TrimSpace(sourceName) == "" {
		return nil, fmt.Errorf("source name is required")
	}
	return s.engine.GetTablesContext(ctx, sourceName)
}

func (s *Session) GetSourceSchema(ctx context.Context, tableRef string) ([]map[string]string, error) {
	if strings.TrimSpace(tableRef) == "" {
		return nil, fmt.Errorf("table reference is required")
	}
	return s.engine.DescribeTable(ctx, tableRef)
}

func (s *Session) GetSourceStats(ctx context.Context, tableRef string) (map[string]int64, error) {
	if strings.TrimSpace(tableRef) == "" {
		return nil, fmt.Errorf("table reference is required")
	}
	return s.engine.GetSourceStats(ctx, tableRef)
}

func (s *Session) ExportSourceTable(ctx context.Context, tableRef, format, outputPath string) error {
	if strings.TrimSpace(tableRef) == "" {
		return fmt.Errorf("table reference is required")
	}
	if strings.TrimSpace(outputPath) == "" {
		return fmt.Errorf("source export path is required")
	}
	return s.engine.ExportSourceTable(ctx, tableRef, format, outputPath)
}

func (s *Session) HandleGetTables(client Client, requestID, sourceName string) {
	if strings.TrimSpace(sourceName) == "" {
		_ = client.SendJSON(map[string]interface{}{
			"type":      "error",
			"requestId": requestID,
			"error":     "failed to get tables: source name is required",
			"payload": map[string]string{
				"message": "failed to get tables: source name is required",
				"error":   "failed to get tables: source name is required",
			},
		})
		return
	}

	tables, err := s.GetTables(sourceName)
	if err != nil {
		s.log("Failed to get tables for source '%s': %v\n", sourceName, err)
		message := fmt.Sprintf("failed to get tables: %v", err)
		_ = client.SendJSON(map[string]interface{}{
			"type":      "error",
			"requestId": requestID,
			"error":     message,
			"payload": map[string]string{
				"message": message,
				"error":   message,
			},
		})
		return
	}

	_ = client.SendJSON(map[string]interface{}{
		"type":      "get_source_tables_response",
		"requestId": requestID,
		"payload": map[string]interface{}{
			"tables": tables,
		},
	})
}

func (s *Session) HandleGetSourceSchema(client Client, requestID, tableRef string) {
	columns, err := s.GetSourceSchema(s.ctx, tableRef)
	if err != nil {
		s.log("Failed to get schema for table '%s': %v\n", tableRef, err)
		message := fmt.Sprintf("failed to get schema: %v", err)
		_ = client.SendJSON(map[string]interface{}{
			"type":      "error",
			"requestId": requestID,
			"error":     message,
			"payload": map[string]string{
				"message": message,
				"error":   message,
			},
		})
		return
	}

	_ = client.SendJSON(map[string]interface{}{
		"type":      "get_source_schema_response",
		"requestId": requestID,
		"payload": map[string]interface{}{
			"columns": columns,
		},
	})
}

func (s *Session) HandleGetSourceStats(client Client, requestID, tableRef string) {
	stats, err := s.GetSourceStats(s.ctx, tableRef)
	if err != nil {
		s.log("Failed to get stats for table '%s': %v\n", tableRef, err)
		message := fmt.Sprintf("failed to get source stats: %v", err)
		_ = client.SendJSON(map[string]interface{}{
			"type":      "error",
			"requestId": requestID,
			"error":     message,
			"payload": map[string]string{
				"message": message,
				"error":   message,
			},
		})
		return
	}

	_ = client.SendJSON(map[string]interface{}{
		"type":      "get_source_stats_response",
		"requestId": requestID,
		"payload":   stats,
	})
}

func (t *SessionTransport) SendResultData(shapeID string, format runner.ResultFormat, data []byte, rowCount int64, transient bool) error {
	return t.client.SendResultData(shapeID, format, data, rowCount, transient)
}

func (t *SessionTransport) MaxResultDataBytes() int {
	limiter, ok := t.client.(interface{ MaxResultDataBytes() int })
	if !ok {
		return 0
	}
	return limiter.MaxResultDataBytes()
}

func (t *SessionTransport) SendJSON(msg map[string]interface{}) error {
	return t.client.SendJSON(msg)
}

func (t *SessionTransport) Log(format string, args ...interface{}) {
	if t.logf != nil {
		t.logf(format, args...)
	}
}

func (t *SessionTransport) Verbose(format string, args ...interface{}) {
	if t.verbosef != nil {
		t.verbosef(format, args...)
	}
}

func (s *Session) ImportUploadedFile(ctx context.Context, name, filename, path string) error {
	ctx, cancel := s.OperationContext(ctx)
	defer cancel()
	return s.engine.ImportUploadedFile(ctx, name, filename, path)
}
func (s *Session) RegisterUploadedFile(ctx context.Context, name, filename, path string) error {
	return s.engine.RegisterUploadedFile(ctx, name, filename, path)
}
func (s *Session) DropUploadedFile(ctx context.Context, name string) error {
	return s.engine.DropUploadedFile(ctx, name)
}
func (s *Session) Compute(ctx context.Context, query string, chart bool) (array.RecordReader, error) {
	// The compute client keeps the session context attached until the streamed
	// Arrow reader is released, rather than cancelling it when headers arrive.
	ctx = compute.WithQueryLog(ctx, "", query)
	sql := "SELECT * FROM (" + strings.TrimRight(strings.TrimSpace(query), ";") + ")"
	if chart {
		return s.engine.QueryChart(ctx, sql)
	}
	return s.engine.Query(ctx, sql)
}
func (s *Session) ValidateQuery(ctx context.Context, query string) error {
	ctx, cancel := s.OperationContext(ctx)
	defer cancel()
	return s.engine.ValidateQuery(ctx, query)
}
func (s *Session) QueryWidget(ctx context.Context, query, name string, columns []engine.WidgetColumn, rows [][]interface{}) (array.RecordReader, error) {
	return s.engine.QueryWidget(ctx, query, name, columns, rows)
}
func (s *Session) Sources() map[string]kavlaconfig.SourceConfig { return s.sources }

func (s *Session) EnableUploadedFiles() { s.engine.EnableUploadedFiles() }

// OperationContext cancels auxiliary compute and file ingestion on session close.
func (s *Session) OperationContext(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(s.ctx, cancel)
	return ctx, func() { stop(); cancel() }
}

func (s *Session) EstimateQuery(ctx context.Context, executionEngine, sourceName, sql string) (*sources.QueryEstimate, error) {
	ctx, cancel := s.OperationContext(ctx)
	defer cancel()
	return s.engine.EstimateQuery(ctx, executionEngine, sourceName, sql)
}

// ComputeStats observes the worker without starting it or waiting for SQL.
func (s *Session) RecordFrameSample(sample compute.FrameSample) {
	s.engine.RecordFrameSample(sample)
}

func (s *Session) ComputeStats() compute.Stats {
	if s.engine == nil {
		return compute.Stats{State: "standby"}
	}
	return s.engine.Stats()
}
