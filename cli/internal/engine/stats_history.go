package engine

import "context"

func (e *Engine) createStatsHistoryView(ctx context.Context, path string) error {
	if _, err := e.db.ExecContext(ctx, "CREATE SCHEMA IF NOT EXISTS memory.kavla"); err != nil {
		return err
	}
	// Fix the schema even when the first samples describe a sleeping worker.
	_, err := e.db.ExecContext(ctx, `CREATE VIEW memory.kavla.duckdb_stats AS
		SELECT * REPLACE (round(uptime)::BIGINT AS uptime),
			round(1000.0 * frame_count / nullif(frame_window_ms, 0), 1) AS fps
		FROM read_json(`+sqlStringLiteral(path)+`, format='newline_delimited', columns={
			'timestamp':'TIMESTAMPTZ', 'state':'VARCHAR', 'pid':'BIGINT', 'uptime':'DOUBLE',
			'memory_allocated':'UBIGINT', 'memory_limit':'UBIGINT', 'threads_limit':'INTEGER',
			'cpu_usage':'DOUBLE', 'error':'VARCHAR',
			'frame_count':'BIGINT', 'frame_window_ms':'DOUBLE', 'max_frame_ms':'DOUBLE',
			'frames_over_50ms':'BIGINT', 'worst_frame_at':'TIMESTAMPTZ', 'canvas_state':'VARCHAR'
		})`)
	return err
}
