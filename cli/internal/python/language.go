package python

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/textproto"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

type EditorRequest struct {
	Action   string `json:"action"`
	Code     string `json:"code"`
	Position struct {
		Line      int `json:"line"`
		Character int `json:"character"`
	} `json:"position"`
}

// Only one canvas editor can be focused at a time. Serialize document updates
// with their request so a late completion can never read a different draft.
type LanguageServer struct {
	mu      sync.Mutex
	current *tyProcess
	idle    *time.Timer
}

type tyProcess struct {
	program     *exec.Cmd
	cancel      context.CancelFunc
	input       io.WriteCloser
	output      *textproto.Reader
	workspace   string
	interpreter string
	document    string
	uri         string
	code        string
	version     int
	sequence    int
}

func (s *LanguageServer) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stop()
}

func (s *LanguageServer) stop() {
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	if p := s.current; p != nil {
		p.cancel()
		p.input.Close()
		p.program.Wait()
		os.RemoveAll(p.workspace)
		s.current = nil
	}
}

func fileURI(path string) string {
	path = filepath.ToSlash(path)
	if path[0] != '/' {
		path = "/" + path
	}
	return (&url.URL{Scheme: "file", Path: path}).String()
}

func (s *LanguageServer) start(ctx context.Context, root, id, interpreter string) error {
	path, stubs, err := editorTool(ctx, "ty")
	if err != nil {
		return err
	}
	workspace, err := os.MkdirTemp(root, "python-editor-*")
	if err != nil {
		return err
	}
	lifetime, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(lifetime, path, "server")
	cmd.Dir = workspace
	configureProcess(cmd)
	input, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		os.RemoveAll(workspace)
		return err
	}
	output, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		cancel()
		input.Close()
		os.RemoveAll(workspace)
		return err
	}
	p := &tyProcess{
		program: cmd, cancel: cancel, input: input, output: textproto.NewReader(bufio.NewReader(output)),
		document: id, interpreter: interpreter, workspace: workspace, uri: fileURI(filepath.Join(workspace, "query.py")),
	}
	s.current = p
	env := map[string]any{"python-version": "3.13"}
	if interpreter != "" {
		env["python"] = interpreter
	} else if stubs != "" {
		env["extra-paths"] = []string{stubs}
	}
	timeout := time.AfterFunc(15*time.Second, cancel)
	defer timeout.Stop()
	_, err = p.request("initialize", map[string]any{
		"processId": os.Getpid(), "rootUri": fileURI(workspace),
		"workspaceFolders": []any{map[string]string{"uri": fileURI(workspace), "name": "Kavla"}},
		"capabilities": map[string]any{
			"general": map[string]any{"positionEncodings": []string{"utf-16"}},
			"textDocument": map[string]any{
				"diagnostic": struct{}{},
				"hover":      map[string]any{"contentFormat": []string{"plaintext"}},
				"completion": map[string]any{"completionItem": map[string]any{"documentationFormat": []string{"plaintext"}}},
			},
		},
		"initializationOptions": map[string]any{"configuration": map[string]any{"environment": env}},
	})
	if err != nil {
		return err
	}
	return p.send("initialized", struct{}{}, 0)
}

func (p *tyProcess) send(method string, params any, id int) error {
	msg := map[string]any{"jsonrpc": "2.0", "method": method, "params": params}
	if id != 0 {
		msg["id"] = id
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(p.input, "Content-Length: %d\r\n\r\n", len(data)); err != nil {
		return err
	}
	_, err = p.input.Write(data)
	return err
}

func (p *tyProcess) request(method string, params any) (json.RawMessage, error) {
	// Finish reading a cancelled request to keep the stream synchronized.
	p.sequence++
	if err := p.send(method, params, p.sequence); err != nil {
		return nil, err
	}
	for {
		header, err := p.output.ReadMIMEHeader()
		if err != nil {
			return nil, fmt.Errorf("read ty response: %w", err)
		}
		size, err := strconv.Atoi(header.Get("Content-Length"))
		if err != nil || size < 1 || size > 32<<20 {
			return nil, fmt.Errorf("invalid ty response length")
		}
		body := make([]byte, size)
		if _, err := io.ReadFull(p.output.R, body); err != nil {
			return nil, err
		}
		var response struct {
			ID     int
			Method string
			Result json.RawMessage
			Error  *struct{ Message string }
		}
		if err := json.Unmarshal(body, &response); err != nil {
			return nil, err
		}
		if response.Method != "" {
			continue // Server notifications. No client-side RPC capabilities are advertised.
		}
		if response.ID != p.sequence {
			return nil, fmt.Errorf("unexpected ty response ID")
		}
		if response.Error != nil {
			return nil, fmt.Errorf("ty: %s", response.Error.Message)
		}
		return response.Result, nil
	}
}

func (p *tyProcess) query(req EditorRequest) (json.RawMessage, error) {
	timeout := time.AfterFunc(15*time.Second, p.cancel)
	defer timeout.Stop()
	doc := map[string]any{"uri": p.uri}
	if p.version == 0 || p.code != req.Code {
		p.version++
		var err error
		if p.version == 1 {
			err = p.send("textDocument/didOpen", map[string]any{"textDocument": map[string]any{
				"uri": p.uri, "languageId": "python", "version": p.version, "text": req.Code,
			}}, 0)
		} else {
			err = p.send("textDocument/didChange", map[string]any{
				"textDocument":   map[string]any{"uri": p.uri, "version": p.version},
				"contentChanges": []map[string]string{{"text": req.Code}},
			}, 0)
		}
		if err != nil {
			return nil, err
		}
		p.code = req.Code
	}
	params := map[string]any{"textDocument": doc}
	if req.Action != "diagnostic" {
		params["position"] = req.Position
	}
	result, err := p.request("textDocument/"+req.Action, params)
	if err != nil || req.Action != "completion" {
		return result, err
	}
	// A pandas completion can include hundreds of full docstrings. Send
	// signatures with the list and fetch documentation on hover instead.
	var list struct {
		Items []struct {
			Label  string `json:"label"`
			Kind   int    `json:"kind,omitempty"`
			Detail string `json:"detail,omitempty"`
		} `json:"items"`
	}
	if err := json.Unmarshal(result, &list); err != nil {
		return nil, err
	}
	return json.Marshal(list)
}

func (s *LanguageServer) Query(ctx context.Context, root, id string, config Config, req EditorRequest) (json.RawMessage, error) {
	switch req.Action {
	case "completion", "signatureHelp", "hover", "diagnostic":
	default:
		return nil, fmt.Errorf("unsupported Python editor request")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	python, err := editorInterpreter(id, config)
	if err != nil {
		return nil, err
	}
	if s.current == nil || s.current.document != id || s.current.interpreter != python {
		s.stop()
		if err := s.start(ctx, root, id, python); err != nil {
			s.stop()
			return nil, err
		}
	}
	result, err := s.current.query(req)
	if err != nil {
		s.stop()
		return nil, err
	}
	if s.idle != nil {
		s.idle.Stop()
	}
	var idle *time.Timer
	idle = time.AfterFunc(5*time.Minute, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.idle == idle {
			s.stop()
		}
	})
	s.idle = idle
	return result, nil
}
