// Package compute runs each document's DuckDB engine in a supervised process.
// Only the worker enters the memory cgroup; the canvas server owns documents.
package compute

import (
	"io"
	"time"

	kavlaconfig "github.com/aleda145/kavla/cli/internal/config"
	"github.com/aleda145/kavla/cli/internal/engine"
	"github.com/aleda145/kavla/cli/internal/memoryguard"
	"github.com/aleda145/kavla/cli/internal/sources"
)

const workerArgument = "_kavla_compute_worker"
const completeTrailer = "Kavla-Compute-Complete"
const sourceStatusesHeader = "Kavla-Source-Statuses"
const sourceStatusPrefix = "KAVLA_SOURCE_STATUS "

type configuration struct {
	Sources          map[string]kavlaconfig.SourceConfig
	Directories      []string
	Token            string
	Memory           kavlaconfig.MemorySettings
	DuckDBThreads    int
	StatsHistoryPath string
	Verbose          bool
}

type ready struct {
	Address                string
	Statuses               []engine.SourceStatus
	Memory                 memoryguard.Status
	SystemLimits           memoryguard.SystemLimits
	DuckDBMemoryLimit      string
	DuckDBMemoryLimitBytes uint64
	DuckDBThreads          int
	Error                  string
}

type request struct {
	arrow           io.Reader // Only for python-result. Follows the JSON header on the wire.
	chart           bool      // Client-side cancellation policy for a read-only chart request.
	StartedAt       time.Time
	FinishedAt      time.Time
	Op              string
	SQL             string
	ID              string
	SnapshotID      string
	SnapshotIDs     []string
	Source          string
	ExecutionEngine string
	FileName        string
	Path            string
	Format          string
	Offset          int
	OrderBy         int
	Limit           int
	Columns         []engine.WidgetColumn
	Rows            [][]interface{}
}

type response struct {
	Scan     *sources.QueryScan
	Estimate *sources.QueryEstimate
	Error    string
	SQL      string
	Tables   []string
	Columns  []map[string]string
	Stats    map[string]int64
	Count    int64
	Schema   []engine.ResultColumn
}
