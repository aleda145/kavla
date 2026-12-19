package session

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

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

type PythonRequest struct {
	ShapeID     string        `json:"shapeId"`
	Name        string        `json:"name"`
	Code        string        `json:"code"`
	Environment string        `json:"environment"`
	Inputs      []PythonInput `json:"inputs"`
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

func (s *Session) RunPython(ctx context.Context, executable, root string, req PythonRequest) (*PythonResult, error) {
	dir, err := os.MkdirTemp(root, "python-run-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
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
		path := filepath.Join(dir, fmt.Sprintf("input-%d.parquet", i))
		if err := s.engine.ExportPythonInput(ctx, sql, path); err != nil {
			return nil, fmt.Errorf("load Python input %q: %w", input.Name, err)
		}
		inputs[input.Name] = path
	}
	response, err := python.Invoke(ctx, executable, dir, map[string]any{
		"mode": "run", "code": req.Code, "inputs": inputs,
	})
	if err != nil {
		return nil, err
	}
	if response.Error != "" {
		return &PythonResult{Response: response}, nil
	}

	// Only the output survives the run. The compute journal owns its lifetime.
	path := filepath.Join(root, "python-"+uuid.NewString()+".parquet")
	if err := os.Rename(filepath.Join(dir, "result.parquet"), path); err != nil {
		return nil, fmt.Errorf("stage Python result: %w", err)
	}
	table, count, columns, err := s.engine.PublishPythonResult(ctx, req.ShapeID, path)
	if err != nil {
		_ = os.Remove(path)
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
