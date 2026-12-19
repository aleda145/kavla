package python

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

// Runner owns one kernel per document. The document's Python gate serializes
// requests, but Close must be able to interrupt a running script.
type Runner struct {
	mu      sync.Mutex
	current *kernel
}

type kernel struct {
	executable string
	input      io.WriteCloser
	output     *bufio.Reader
	cancel     context.CancelFunc
	idle       *time.Timer
	done       chan struct{}
	err        error // available after done closes
}

func (r *Runner) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.current != nil {
		r.current.close()
		r.current = nil
	}
}

func (p *kernel) close() {
	if p.idle != nil {
		p.idle.Stop()
	}
	p.cancel()
	<-p.done
}

func (r *Runner) acquire(session context.Context, executable, root string) (*kernel, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p := r.current; p != nil {
		if p.idle == nil {
			return nil, fmt.Errorf("Python kernel is already running a request")
		}
		if p.executable == executable && p.idle.Stop() {
			select {
			case <-p.done:
			default:
				p.idle = nil
				return p, nil
			}
		}
		p.close()
		r.current = nil
	}

	// Merge prints, warnings and native/subprocess output in order. Own the
	// read end so a descendant holding stdout open cannot stall cancellation.
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer writer.Close()
	ctx, cancel := context.WithCancel(session)
	cmd := exec.CommandContext(ctx, executable, "-I", "-B", "-u", "-c", worker)
	cmd.Dir = root
	cmd.Stdout, cmd.Stderr = writer, writer
	configureProcess(cmd)
	input, err := cmd.StdinPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		reader.Close()
		cancel()
		return nil, err
	}
	p := &kernel{
		executable: executable, input: input, output: bufio.NewReader(reader),
		cancel: cancel, done: make(chan struct{}),
	}
	r.current = p
	go func() {
		p.err = cmd.Wait()
		reader.Close()
		cancel()
		close(p.done)
	}()
	return p, nil
}

// The worker brackets each request with a unique line, even when a script
// prints without a trailing newline. Drain long lines past the console limit.
func (p *kernel) exchange(request map[string]any) (string, error) {
	token := uuid.NewString()
	request["token"] = token
	if err := json.NewEncoder(p.input).Encode(request); err != nil {
		return "", fmt.Errorf("send Python request: %w", err)
	}
	marker := []byte(token + "\n")
	var output limitedOutput
	started := false
	pendingNewline := false
	for {
		line, err := p.output.ReadSlice('\n')
		if bytes.Equal(line, marker) {
			if started {
				return output.text(), nil
			}
			started = true
			pendingNewline = false
			output = limitedOutput{}
			continue
		}
		// The newline immediately before a marker belongs to the protocol.
		// Defer counting it against the output limit until we see more text.
		if pendingNewline {
			output.Write([]byte{'\n'})
		}
		pendingNewline = err == nil
		if pendingNewline {
			line = line[:len(line)-1]
		}
		output.Write(line)
		if err != nil && err != bufio.ErrBufferFull {
			return output.text(), err
		}
	}
}

func (r *Runner) Invoke(ctx, session context.Context, executable, dir string, request map[string]any) (Response, error) {
	if err := ctx.Err(); err != nil {
		return Response{}, err
	}
	p, err := r.acquire(session, executable, filepath.Dir(dir))
	if err != nil {
		return Response{}, err
	}
	request["directory"] = dir
	stop := context.AfterFunc(ctx, p.cancel)
	output, err := p.exchange(request)
	stop()

	r.mu.Lock()
	defer r.mu.Unlock()
	if err != nil || ctx.Err() != nil {
		// Never replay a request after sending it. It may have had side effects.
		p.close()
		if r.current == p {
			r.current = nil
		}
		if ctx.Err() != nil {
			return Response{}, ctx.Err()
		}
		if p.err != nil {
			err = p.err
		}
		if output = strings.TrimSpace(output); output != "" {
			output = "\n" + output
		}
		return Response{}, fmt.Errorf("Python kernel stopped unexpectedly (%v). Run again to start a new kernel.%s", err, output)
	}
	if r.current == p {
		p.idle = time.AfterFunc(5*time.Minute, p.cancel)
	}
	return readResponse(dir, output)
}
