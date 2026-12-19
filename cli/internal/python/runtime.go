// Package python runs explicitly requested canvas scripts in a per-document kernel.
package python

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
)

//go:embed worker.py
var worker string

type Config struct {
	Version      string   `json:"version"`
	Requirements []string `json:"requirements"`
	Lock         string   `json:"lock,omitempty"`
}

func DefaultConfig() Config {
	return Config{Version: "3.13", Requirements: []string{"pandas>=2.2", "numpy", "pyarrow"}}
}

// Accept package names and version constraints only. A document may be
// shared, so its contents must never become installer flags, URLs or paths.
var requirement = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:(?:==|!=|>=|<=|~=|>|<)[a-zA-Z0-9][a-zA-Z0-9.+!*_-]*(?:,(?:==|!=|>=|<=|~=|>|<)[a-zA-Z0-9][a-zA-Z0-9.+!*_-]*)*)?$`)

func (config Config) Validate() error {
	if config.Version != "3.13" {
		return fmt.Errorf("unsupported Python version %q", config.Version)
	}
	if len(config.Requirements) > 128 || len(config.Lock) > 128<<10 {
		return fmt.Errorf("too many Python requirements")
	}
	for _, spec := range append(append([]string{}, config.Requirements...), strings.Fields(config.Lock)...) {
		if len(spec) > 256 || !requirement.MatchString(spec) {
			return fmt.Errorf("invalid Python requirement %q; use a package name with an optional version constraint", spec)
		}
	}
	return nil
}

func (config Config) Key() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(config.Version+"\n"+strings.Join(config.Requirements, "\n")+"\n\n"+config.Lock)))
}

type Export struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type Response struct {
	Previews     json.RawMessage `json:"previews,omitempty"`
	Exports      []Export        `json:"exports,omitempty"`
	HasTable     bool            `json:"hasTable,omitempty"`
	Version      string          `json:"version,omitempty"`
	Dependencies []string        `json:"dependencies"`
	LiveVersions []string        `json:"liveVersions"`
	Output       string          `json:"output,omitempty"`
	Traceback    string          `json:"traceback,omitempty"`
	Error        string          `json:"error,omitempty"`
	Line         int             `json:"line,omitempty"`
}

type limitedOutput struct {
	buffer    bytes.Buffer
	truncated bool
}

func (w *limitedOutput) Write(p []byte) (int, error) {
	n := min(len(p), (64<<10)-w.buffer.Len())
	w.buffer.Write(p[:n])
	w.truncated = w.truncated || n < len(p)
	return len(p), nil
}

func (w *limitedOutput) text() string {
	text := w.buffer.String()
	if w.truncated {
		text += "\n[Output truncated at 64 KiB]"
	}
	return text
}

func command(ctx context.Context, dir, program string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Dir = dir
	cmd.WaitDelay = 2 * time.Second
	configureProcess(cmd)
	var output, diagnostics limitedOutput
	cmd.Stdout = &output
	cmd.Stderr = &diagnostics
	err := cmd.Run()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	text := output.text()
	if err != nil {
		return "", fmt.Errorf("%s: %w\n%s", filepath.Base(program), err, strings.TrimSpace(text+diagnostics.buffer.String()))
	}
	return text, nil
}

func readResponse(dir, output string) (Response, error) {
	file, err := os.Open(filepath.Join(dir, "response.json"))
	if err != nil {
		return Response{}, fmt.Errorf("Python exited without returning a result: %w", err)
	}
	defer file.Close()
	var response Response
	if err := json.NewDecoder(io.LimitReader(file, 2<<20)).Decode(&response); err != nil {
		return Response{}, fmt.Errorf("read Python response: %w", err)
	}
	response.Output = output
	return response, nil
}

func interpreter(env string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(env, "Scripts", "python.exe")
	}
	return filepath.Join(env, "bin", "python")
}

func uvPath(home string) string {
	if path, err := exec.LookPath("uv"); err == nil {
		return path
	}
	// The desktop launcher may not inherit the user's interactive PATH.
	for _, path := range []string{filepath.Join(home, ".local", "bin", "uv"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv"} {
		if _, err := exec.LookPath(path); err == nil {
			return path
		}
	}
	return ""
}

func venvRoot(home, documentID string) string {
	return filepath.Join(home, ".kavla", "python", "venvs", fmt.Sprintf("%x", sha256.Sum256([]byte(documentID))))
}

// Ensure prepares a per-document venv only on Run or an explicit package edit.
// A completed environment is immutable and usable without network access.
func Ensure(ctx context.Context, documentID string, config Config, logf func(string, ...interface{})) (string, Config, error) {
	if err := config.Validate(); err != nil {
		return "", config, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", config, err
	}
	root := venvRoot(home, documentID)
	path := interpreter(filepath.Join(root, config.Key()))
	if override := os.Getenv("KAVLA_PYTHON"); override != "" {
		if !filepath.IsAbs(override) {
			return "", config, fmt.Errorf("KAVLA_PYTHON must be the absolute path to a Python interpreter with pandas, NumPy and PyArrow")
		}
		return override, config, nil
	}
	if _, err := os.Stat(path); err == nil {
		return path, config, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", config, err
	}
	uv := uvPath(home)
	if uv == "" {
		return "", config, fmt.Errorf("install uv on the Kavla host, or set KAVLA_PYTHON to a Python interpreter with pandas >= 2.2, NumPy and PyArrow")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", config, err
	}
	temp, err := os.MkdirTemp(root, ".setup-*")
	if err != nil {
		return "", config, err
	}
	defer os.RemoveAll(temp)
	logf("Preparing Python %s and packages for this canvas", config.Version)
	if _, err := command(ctx, root, uv, "venv", "--no-config", "--no-project", "--relocatable", "--python", config.Version, temp); err != nil {
		return "", config, err
	}
	python := interpreter(temp)
	args := []string{"pip", "install", "--no-config", "--only-binary", ":all:", "--python", python}
	// Required packages stay installed even if a user clears the package list.
	for _, required := range DefaultConfig().Requirements {
		if !slices.Contains(config.Requirements, required) {
			args = append(args, required)
		}
	}
	args = append(args, config.Requirements...)
	args = append(args, strings.Fields(config.Lock)...)
	if _, err := command(ctx, root, uv, args...); err != nil {
		return "", config, err
	}
	lock, err := command(ctx, root, uv, "pip", "freeze", "--no-config", "--python", python, "--color", "never")
	if err != nil {
		return "", config, err
	}
	config.Lock = strings.TrimSpace(lock)
	if err := config.Validate(); err != nil {
		return "", config, err
	}
	destination := filepath.Join(root, config.Key())
	if err := os.Rename(temp, destination); err != nil {
		// Another instance may have finished the identical environment first.
		if _, statErr := os.Stat(interpreter(destination)); statErr != nil {
			return "", config, err
		}
	}
	logf("Python %s environment ready", config.Version)
	return interpreter(destination), config, nil
}
