package session

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/aleda145/kavla/cli/internal/python"
	"github.com/aleda145/kavla/cli/internal/runner"
	"github.com/google/uuid"
)

type PythonInput struct {
	Name            string `json:"name"`
	SQL             string `json:"sql"`
	SourceName      string `json:"sourceName"`
	ExecutionEngine string `json:"executionEngine"`
}

type PythonVariable struct {
	ID      string `json:"id"`
	Owner   string `json:"owner"`
	Version string `json:"version"`
}

type PythonRequest struct {
	ShapeID     string                    `json:"shapeId"`
	Name        string                    `json:"name"`
	Code        string                    `json:"code"`
	Environment string                    `json:"environment"`
	Inputs      []PythonInput             `json:"inputs"`
	Knobs       map[string]any            `json:"knobs"`
	Variables   map[string]PythonVariable `json:"variables"`
	Occupied    []string                  `json:"occupied"`
}

type PythonResult struct {
	*QueryResult
	python.Response
	Table string `json:"table,omitempty"`
}

// Share SQL's cancellation registry, including while uv is preparing Python.
func (s *Session) BeginPythonOperation(ctx context.Context, shapeID, name string) (context.Context, func()) {
	ctx, finish := s.beginActiveQuery(ctx, runner.QueryRequest{ShapeId: shapeID, QueryName: name})
	return ctx, func() { finish(nil) }
}

func (s *Session) RestartPython() {
	s.pythonRunner.Close()
}

func (s *Session) AnalyzePython(ctx context.Context, executable, dir, code string, names []string) (python.Response, error) {
	return s.pythonRunner.Invoke(ctx, s.ctx, executable, dir, map[string]any{
		"mode": "analyze", "code": code, "names": names,
	})
}

func (s *Session) RunPython(ctx context.Context, executable, root string, req PythonRequest) (*PythonResult, error) {
	dir, err := os.MkdirTemp(root, "python-run-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	// A run gets access only to its prepared inputs and one output stream.
	// Keep the worker's credentials and arbitrary SQL execution out of Python.
	mux := http.NewServeMux()
	inputs := make(map[string]string, len(req.Inputs))
	for i, input := range req.Inputs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if input.Name == "" || strings.TrimSpace(input.SQL) == "" || inputs[input.Name] != "" {
			return nil, fmt.Errorf("each Python input needs a unique name and a query")
		}
		sql, err := runner.PreparePreviewSQLContext(ctx, runner.QueryRequest{
			SQL: input.SQL, SourceName: input.SourceName, ExecutionEngine: input.ExecutionEngine,
		}, s.engine, 0)
		if err != nil {
			return nil, fmt.Errorf("prepare Python input %q: %w", input.Name, err)
		}
		path := fmt.Sprintf("/input/%d", i)
		inputs[input.Name] = path
		mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/vnd.apache.arrow.stream")
			if n, err := s.engine.WritePythonInput(r.Context(), sql, w); err != nil {
				// Abort a partial response. An IPC reader can otherwise mistake
				// EOF at a batch boundary for a complete input.
				if n > 0 {
					panic(http.ErrAbortHandler)
				}
				http.Error(w, err.Error(), http.StatusUnprocessableEntity)
			}
		})
	}
	snapshotID := "python:" + uuid.NewString()
	var staging, staged atomic.Bool
	mux.HandleFunc("PUT /result", func(w http.ResponseWriter, r *http.Request) {
		if !staging.CompareAndSwap(false, true) {
			http.Error(w, "result already sent", http.StatusConflict)
			return
		}
		if err := s.engine.StagePythonResult(r.Context(), root, snapshotID, r.Body); err != nil {
			http.Error(w, err.Error(), http.StatusUnprocessableEntity)
			return
		}
		staged.Store(true)
		w.WriteHeader(http.StatusNoContent)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("open Python Arrow exchange: %w", err)
	}
	defer listener.Close()
	token := uuid.NewString()
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+token {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			mux.ServeHTTP(w, r)
		}),
	}
	go func() {
		if err := server.Serve(listener); err != http.ErrServerClosed {
			s.log("Python Arrow exchange stopped: %v", err)
		}
	}()
	response, err := s.pythonRunner.Invoke(ctx, s.ctx, executable, dir, map[string]any{
		"mode": "run", "code": req.Code, "inputs": inputs,
		"name": req.Name, "shapeId": req.ShapeID, "version": snapshotID,
		"variables": req.Variables, "occupied": req.Occupied, "knobs": req.Knobs,
		"port": listener.Addr().(*net.TCPAddr).Port, "auth": token,
	})
	server.Close()
	if staging.Load() && (err != nil || response.Error != "" || !staged.Load()) {
		s.engine.DiscardPythonResult(snapshotID)
	}
	if err != nil {
		return nil, err
	}
	if response.Error != "" {
		return &PythonResult{Response: response}, nil
	}
	if !response.HasTable && !staging.Load() {
		if s.HasQueryResult(req.ShapeID) {
			if err := s.DropResults(ctx, []string{req.ShapeID}); err != nil {
				return nil, fmt.Errorf("clear previous Python table: %w", err)
			}
		}
		return &PythonResult{QueryResult: &QueryResult{}, Response: response}, nil
	}
	if !staged.Load() {
		return nil, fmt.Errorf("Python exited without sending a result")
	}
	table, count, columns, err := s.engine.PublishPythonResult(ctx, req.ShapeID, snapshotID)
	if err != nil {
		s.engine.DiscardPythonResult(snapshotID)
		return nil, fmt.Errorf("publish Python result: %w", err)
	}
	schema := make([]ResultColumn, len(columns))
	for i, column := range columns {
		schema[i] = ResultColumn{Name: column.Name, Type: column.Type}
	}
	s.mu.Lock()
	s.results[req.ShapeID] = QueryResultMetadata{Name: req.Name, RowCount: count}
	s.mu.Unlock()
	return &PythonResult{
		QueryResult: &QueryResult{RowCount: count, Schema: schema},
		Response:    response,
		Table:       table,
	}, nil
}
