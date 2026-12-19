//go:build !unix

package python

import "os/exec"

func configureProcess(cmd *exec.Cmd) {}
