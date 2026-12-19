package localapp

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aleda145/kavla/cli/internal/python"
	"github.com/aleda145/kavla/cli/internal/session"
)

func (s *Server) pythonConfig() (string, python.Config) {
	manifest := s.document.Manifest()
	if manifest.Python != nil {
		return manifest.DocumentID, *manifest.Python
	}
	return manifest.DocumentID, python.DefaultConfig()
}

func (d *Document) setPythonConfig(id string, config python.Config) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if id != d.manifest.DocumentID {
		return fmt.Errorf("the active document changed")
	}
	previous := d.manifest
	d.manifest.Python = &config
	d.manifest.UpdatedAt = time.Now().UTC()
	if err := d.writeManifestLocked(); err != nil {
		d.manifest = previous
		return err
	}
	return nil
}

// These endpoints run code with the CLI user's privileges. Require a local
// connection and a local Host in addition to the editor and origin checks.
func allowLocalPython(w http.ResponseWriter, r *http.Request) bool {
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	host, _, hostErr := net.SplitHostPort(r.Host)
	if hostErr != nil {
		host = r.Host
	}
	if err != nil || !net.ParseIP(peer).IsLoopback() || (!strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback()) {
		writeAPIError(w, http.StatusForbidden, fmt.Errorf("Python is only available in a local Kavla session"))
		return false
	}
	return true
}

// Editor requests have a separate process and never queue behind a running script.
func (s *Server) handlePythonEditor(w http.ResponseWriter, r *http.Request) {
	if !allowLocalPython(w, r) {
		return
	}
	var req python.EditorRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, err)
		return
	}
	_, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	var result any
	if req.Action == "format" {
		result, err = python.Format(ctx, s.transientDir, req.Code)
	} else {
		id, config := s.pythonConfig()
		result, err = s.pythonEditor.Query(ctx, s.transientDir, id, config, req)
	}
	if err != nil {
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) pythonOperation(w http.ResponseWriter, r *http.Request, id, name string, run func(context.Context, *session.Session) (any, error)) {
	if !allowLocalPython(w, r) {
		return
	}
	queries, done, err := s.beginQueryOperation()
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, err)
		return
	}
	defer done()
	ctx, finish := queries.BeginPythonOperation(r.Context(), id, name)
	defer finish()
	select {
	case s.pythonGate <- struct{}{}:
	default:
		// The packages dialog covers the Stop button. Don't leave it waiting
		// for a script that the user might need to interrupt.
		if id == "python:restart" || id == "python:environment" {
			writeAPIError(w, http.StatusConflict, fmt.Errorf("Python is busy. Stop the running node or wait for it to finish"))
			return
		}
		select {
		case s.pythonGate <- struct{}{}:
		case <-ctx.Done():
			writeAPIError(w, http.StatusConflict, ctx.Err())
			return
		}
	}
	defer func() { <-s.pythonGate }()
	value, err := run(ctx, queries)
	if err != nil {
		writeAPIError(w, http.StatusUnprocessableEntity, err)
		return
	}
	writeJSON(w, http.StatusOK, value)
}

func (s *Server) ensurePython(ctx context.Context, id string, config python.Config) (string, python.Config, error) {
	executable, resolved, err := python.Ensure(ctx, id, config, s.logCLIOutput)
	if err != nil {
		return "", config, err
	}
	if err := ctx.Err(); err != nil {
		return "", config, err
	}
	_, current := s.pythonConfig()
	if resolved.Key() != current.Key() {
		if err := s.document.setPythonConfig(id, resolved); err != nil {
			return "", config, err
		}
	}
	return executable, resolved, nil
}

func (s *Server) handlePythonEnvironment(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		_, config := s.pythonConfig()
		writeJSON(w, http.StatusOK, map[string]any{"config": config, "external": os.Getenv("KAVLA_PYTHON") != ""})
		return
	}
	if os.Getenv("KAVLA_PYTHON") != "" {
		writeAPIError(w, http.StatusConflict, fmt.Errorf("manage packages in your KAVLA_PYTHON environment"))
		return
	}
	var update struct {
		Requirements []string `json:"requirements"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&update); err != nil {
		writeAPIError(w, http.StatusBadRequest, err)
		return
	}
	config := python.DefaultConfig()
	config.Requirements = update.Requirements
	if err := config.Validate(); err != nil {
		writeAPIError(w, http.StatusBadRequest, err)
		return
	}
	s.pythonOperation(w, r, "python:environment", "Python packages", func(ctx context.Context, queries *session.Session) (any, error) {
		id, _ := s.pythonConfig()
		_, resolved, err := s.ensurePython(ctx, id, config)
		if err == nil {
			queries.RestartPython()
		}
		return resolved, err
	})
}

func (s *Server) handlePythonRestart(w http.ResponseWriter, r *http.Request) {
	s.pythonOperation(w, r, "python:restart", "Restart Python", func(_ context.Context, queries *session.Session) (any, error) {
		queries.RestartPython()
		return struct{}{}, nil
	})
}

func (s *Server) handlePythonAnalyze(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ShapeID string   `json:"shapeId"`
		Code    string   `json:"code"`
		Names   []string `json:"names"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&req); err != nil || req.ShapeID == "" || strings.TrimSpace(req.Code) == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("shapeId and Python code are required"))
		return
	}
	s.pythonOperation(w, r, req.ShapeID, "Python inputs", func(ctx context.Context, queries *session.Session) (any, error) {
		id, config := s.pythonConfig()
		executable, resolved, err := s.ensurePython(ctx, id, config)
		if err != nil {
			return nil, err
		}
		dir, err := os.MkdirTemp(s.transientDir, "python-analysis-*")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(dir)
		response, err := queries.AnalyzePython(ctx, executable, dir, req.Code, req.Names)
		return struct {
			python.Response
			Environment string `json:"environment"`
		}{response, resolved.Key()}, err
	})
}

func (s *Server) handlePythonRun(w http.ResponseWriter, r *http.Request) {
	var req session.PythonRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<20)).Decode(&req); err != nil || req.ShapeID == "" || strings.TrimSpace(req.Code) == "" {
		writeAPIError(w, http.StatusBadRequest, fmt.Errorf("shapeId and Python code are required"))
		return
	}
	s.pythonOperation(w, r, req.ShapeID, req.Name, func(ctx context.Context, queries *session.Session) (any, error) {
		id, config := s.pythonConfig()
		if req.Environment != config.Key() {
			return nil, fmt.Errorf("Python packages changed while preparing inputs. Run the node again")
		}
		executable, _, err := s.ensurePython(ctx, id, config)
		if err != nil {
			return nil, err
		}
		start := time.Now()
		result, err := queries.RunPython(ctx, executable, s.transientDir, req)
		if err == nil && result.Error == "" {
			s.logCLIOutput("(%s) Python finished in %s (%d rows)", req.Name, time.Since(start).Round(time.Millisecond), result.RowCount)
		}
		return result, err
	})
}
