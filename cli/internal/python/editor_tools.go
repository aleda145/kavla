package python

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Resolve only Kavla's pinned tools. Editing never installs document requirements,
// executes the selected Python interpreter, or changes the document lock.
func editorTool(ctx context.Context, name string) (string, string, error) {
	var packages []string
	switch name {
	case "ty":
		packages = []string{"ty==0.0.24", "pandas-stubs==2.2.3.250308"}
	case "ruff":
		packages = []string{"ruff==0.12.5"}
	default:
		return "", "", fmt.Errorf("unknown Python editor tool %q", name)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", "", err
	}
	root := filepath.Join(home, ".kavla", "python", "editor")
	dir := filepath.Join(root, strings.Join(packages, "_"))
	binary := filepath.Join("bin", name)
	if runtime.GOOS == "windows" {
		binary = filepath.Join("Scripts", name+".exe")
	}
	path := filepath.Join(dir, binary)
	if _, err := exec.LookPath(path); err == nil {
		return path, dir, nil
	}
	uv := uvPath(home)
	if uv == "" {
		if installed, err := exec.LookPath(name); err == nil {
			return installed, "", nil
		}
		return "", "", fmt.Errorf("install uv or %s on the Kavla host to use this editor feature", name)
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", "", err
	}
	temp, err := os.MkdirTemp(root, ".install-*")
	if err != nil {
		return "", "", err
	}
	defer os.RemoveAll(temp)
	args := []string{"pip", "install", "--no-config", "--no-deps", "--only-binary", ":all:", "--target", temp}
	if _, err := command(ctx, root, uv, append(args, packages...)...); err != nil {
		return "", "", fmt.Errorf("prepare %s: %w", name, err)
	}
	if _, err := exec.LookPath(filepath.Join(temp, binary)); err != nil {
		return "", "", err
	}
	if err := os.Rename(temp, dir); err != nil {
		// Concurrent canvases can prepare the same version.
		if _, installed := exec.LookPath(path); installed != nil {
			return "", "", err
		}
	}
	return path, dir, nil
}

func editorInterpreter(id string, config Config) (string, error) {
	if override := os.Getenv("KAVLA_PYTHON"); override != "" {
		if !filepath.IsAbs(override) {
			return "", fmt.Errorf("KAVLA_PYTHON must be an absolute path")
		}
		return override, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	path := interpreter(filepath.Join(venvRoot(home, id), config.Key()))
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	return path, nil
}

func Format(ctx context.Context, root, code string) (string, error) {
	path, _, err := editorTool(ctx, "ruff")
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, path, "format", "--isolated", "--no-cache", "--target-version", "py313", "-")
	cmd.Dir = root
	cmd.WaitDelay = 2 * time.Second
	configureProcess(cmd)
	var result bytes.Buffer
	var diagnostics limitedOutput
	cmd.Stdin = strings.NewReader(code)
	cmd.Stdout = &result
	cmd.Stderr = &diagnostics
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("Ruff: %w %s", err, strings.TrimSpace(diagnostics.text()))
	}
	return result.String(), nil
}
