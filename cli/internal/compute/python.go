package compute

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/aleda145/kavla/cli/internal/engine"
	"github.com/google/uuid"
)

func (c *Client) ExportPythonInput(ctx context.Context, sql, path string) error {
	_, err := c.call(ctx, request{Op: "python-input", SQL: sql, Path: path})
	return err
}

// PublishPythonResult validates the new file before replacing the shape's last
// good result. The ordinary shape view serves tables, charts and downloads.
// Downstream SQL binds the immutable snapshot so paging an older result cannot
// silently start reading a different dataset after a Python rerun.
func (c *Client) PublishPythonResult(ctx context.Context, id, path string) (string, int64, []engine.ResultColumn, error) {
	ctx, done, err := c.operation(ctx)
	if err != nil {
		return "", 0, nil, err
	}
	defer done()
	p, err := c.ensureWorker(ctx)
	if err != nil {
		return "", 0, nil, err
	}
	snapshot := request{Op: "create-view", ID: "python:" + uuid.NewString(), Path: path, SQL: engine.ParquetResultSQL(path)}
	if _, err := c.sendJSON(ctx, p, snapshot); err != nil {
		return "", 0, nil, err
	}
	table := engine.ResultTableName(snapshot.ID)
	if c.pythonResults == nil {
		c.pythonResults = make(map[string]request)
	}
	c.pythonResults[table] = snapshot
	defer c.releasePythonResults(ctx, p)
	schema, err := c.sendJSON(ctx, p, request{Op: "schema", ID: snapshot.ID})
	if err != nil {
		return "", 0, nil, err
	}
	count, err := c.sendJSON(ctx, p, request{Op: "count", ID: snapshot.ID})
	if err != nil {
		return "", 0, nil, err
	}
	view := request{Op: "create-view", ID: id, SQL: "SELECT * FROM " + table}
	if _, err := c.sendJSON(ctx, p, view); err != nil {
		return "", 0, nil, fmt.Errorf("publish Python view: %w", err)
	}
	c.remember(view)
	return table, count.Count, schema.Schema, nil
}

// Called under the same gate as view mutations and streaming result readers.
func (c *Client) releasePythonResults(ctx context.Context, p *process) {
	for table, snapshot := range c.pythonResults {
		inUse := false
		for _, view := range c.journal {
			if view.Op == "create-view" && strings.Contains(view.SQL, table) {
				inUse = true
				break
			}
		}
		if inUse {
			continue
		}
		delete(c.pythonResults, table)
		if ctx.Err() == nil {
			if _, err := c.sendJSON(ctx, p, request{Op: "drop-view", ID: snapshot.ID}); err != nil {
				c.logf("Could not drop old Python view: %v", err)
			}
		}
		if err := os.Remove(snapshot.Path); err != nil && !os.IsNotExist(err) {
			c.logf("Could not remove old Python result: %v", err)
		}
	}
}
