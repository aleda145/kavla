package compute

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/aleda145/kavla/cli/internal/engine"
	"github.com/google/uuid"
)

// Forward IPC bytes as they arrive. Never decode them into canvas display rows.
func (c *Client) WritePythonInput(ctx context.Context, sql string, dst io.Writer) (int64, error) {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return 0, err
	}
	defer done()
	p, err := c.ensureWorker(ctx)
	if err != nil {
		return 0, err
	}
	req := request{Op: "python-input", SQL: sql}
	res, err := c.send(ctx, p, req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		var failure response
		if err := json.NewDecoder(res.Body).Decode(&failure); err != nil {
			return 0, err
		}
		return 0, fmt.Errorf("%s", failure.Error)
	}
	n, err := io.Copy(dst, res.Body)
	if err != nil {
		return n, err
	}
	if res.Trailer.Get(completeTrailer) != "1" {
		return n, fmt.Errorf("DuckDB input stream was interrupted")
	}
	return n, nil
}

// Stage an immutable table. Only publish it once Python has confirmed the run
// succeeded, even if a kernel stops after sending its final batch.
func (c *Client) StagePythonResult(ctx context.Context, root, snapshotID string, src io.Reader) error {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return err
	}
	defer done()
	p, err := c.ensureWorker(ctx)
	if err != nil {
		return err
	}
	if c.pythonCatalog == "" {
		path := filepath.Join(root, "python-"+uuid.NewString()+".duckdb")
		if _, err := c.sendJSON(ctx, p, request{Op: "python-attach", Path: path}); err != nil {
			return err
		}
		c.pythonCatalog = path
	}
	_, err = c.sendJSON(ctx, p, request{Op: "python-result", ID: snapshotID, arrow: src})
	return err
}

func (c *Client) DiscardPythonResult(snapshotID string) {
	ctx, done, err := c.operation(c.ctx)
	if err != nil {
		return
	}
	defer done()
	if c.pythonCatalog == "" {
		return
	}
	c.mu.Lock()
	p := c.worker
	c.mu.Unlock()
	if p != nil {
		if _, err := c.sendJSON(ctx, p, request{Op: "python-drop", SnapshotIDs: []string{snapshotID}}); err != nil {
			c.logf("Could not discard staged Python result: %v", err)
		}
	}
}

// PublishPythonResult validates the new table before replacing the shape's last
// good result. The ordinary shape view serves tables, charts and downloads.
// Downstream SQL binds the immutable snapshot so paging an older result cannot
// silently start reading a different dataset after a Python rerun.
func (c *Client) PublishPythonResult(ctx context.Context, id, snapshotID string) (string, int64, []engine.ResultColumn, error) {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return "", 0, nil, err
	}
	defer done()
	p, err := c.ensureWorker(ctx)
	if err != nil {
		return "", 0, nil, err
	}
	snapshot := request{Op: "create-view", ID: snapshotID, SQL: "SELECT * FROM " + engine.PythonResultTable(snapshotID)}
	table := engine.ResultTableName(snapshotID)
	view := request{Op: "create-view", ID: id, SQL: "SELECT * FROM " + table}
	result, err := c.sendJSON(ctx, p, request{Op: "python-publish", ID: id, SnapshotID: snapshotID})
	if err != nil {
		return "", 0, nil, fmt.Errorf("publish Python view: %w", err)
	}
	if c.pythonResults == nil {
		c.pythonResults = make(map[string]request)
	}
	c.pythonResults[table] = snapshot
	c.remember(view)
	c.schedulePythonCleanup()
	return table, result.Count, result.Schema, nil
}

// Give the first page and chart queries a chance to read the new result
// before reclaiming old versions. Check references under the gate at cleanup
// time, since downstream SQL may still be paging a previous version.
func (c *Client) schedulePythonCleanup() {
	if c.pythonCleanup || len(c.pythonResults) == 0 {
		return
	}
	c.pythonCleanup = true
	time.AfterFunc(250*time.Millisecond, func() {
		ctx, done, err := c.operation(c.ctx)
		if err != nil {
			return
		}
		defer done()
		c.pythonCleanup = false
		c.mu.Lock()
		p := c.worker
		c.mu.Unlock()
		if p == nil || ctx.Err() != nil {
			return
		}
		var obsolete []string
		for table, snapshot := range c.pythonResults {
			inUse := false
			for _, view := range c.journal {
				if view.Op == "create-view" && strings.Contains(view.SQL, table) {
					inUse = true
					break
				}
			}
			if !inUse {
				// Forget before sending. A worker can exit after committing a
				// drop but before acknowledging it, making replay impossible.
				delete(c.pythonResults, table)
				obsolete = append(obsolete, snapshot.ID)
			}
		}
		if len(obsolete) > 0 {
			if _, err := c.sendJSON(ctx, p, request{Op: "python-drop", SnapshotIDs: obsolete}); err != nil {
				c.logf("Could not drop old Python results: %v", err)
			}
		}
	})
}
