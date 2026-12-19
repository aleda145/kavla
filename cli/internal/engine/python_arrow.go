package engine

/*
// The bundled DuckDB exports these Arrow C Data functions even in ordinary
// Go builds where duckdb-go's optional duckdb_arrow wrappers are disabled.
#include <stdint.h>
#include <stdlib.h>
extern void *duckdb_to_arrow_schema(void *, void **, const char **, uint64_t, void *);
extern void *duckdb_data_chunk_to_arrow(void *, void *, void *);
extern void *duckdb_schema_from_arrow(void *, void *, void **);
extern void *duckdb_data_chunk_from_arrow(void *, void *, void *, void **);
extern void duckdb_destroy_arrow_converted_schema(void **);
extern const char *duckdb_error_data_message(void *);
extern void duckdb_destroy_error_data(void **);
*/
import "C"

import (
	"context"
	"fmt"
	"io"
	"strings"
	"unsafe"

	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/arrow-go/v18/arrow/array"
	"github.com/apache/arrow-go/v18/arrow/cdata"
	"github.com/apache/arrow-go/v18/arrow/ipc"
	"github.com/apache/arrow-go/v18/arrow/memory/mallocator"
	db "github.com/duckdb/duckdb-go-bindings"
	"github.com/duckdb/duckdb-go/v2"
)

// Use the driver's instance cache to get a native connection to this exact
// worker database, including attached catalogs and deferred source views.
func (e *Engine) withArrowConnection(ctx context.Context, run func(db.Connection) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var config db.Config
	if db.CreateConfig(&config) == db.StateError {
		return fmt.Errorf("create DuckDB Arrow configuration")
	}
	defer db.DestroyConfig(&config)
	if db.SetConfig(config, "duckdb_api", "go") == db.StateError {
		return fmt.Errorf("configure DuckDB Arrow connection")
	}
	var database db.Database
	var message string
	path := e.spillDir.DatabasePath("memory")
	if db.GetOrCreateFromCache(duckdb.GetInstanceCache(), path, &database, config, &message) == db.StateError {
		return fmt.Errorf("open DuckDB Arrow connection: %s", message)
	}
	defer db.Close(&database)
	var conn db.Connection
	if db.Connect(database, &conn) == db.StateError {
		return fmt.Errorf("connect to DuckDB for Arrow transfer")
	}
	defer db.Disconnect(&conn)
	interrupted := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		db.Interrupt(conn)
		close(interrupted)
	})
	defer func() {
		if !stop() {
			<-interrupted
		}
	}()
	return run(conn)
}

func arrowConversionError(data unsafe.Pointer) error {
	if data == nil {
		return nil
	}
	defer C.duckdb_destroy_error_data(&data)
	return fmt.Errorf("DuckDB Arrow conversion: %s", C.GoString(C.duckdb_error_data_message(data)))
}

func arrowSchema(result *db.Result, options db.ArrowOptions) (*arrow.Schema, error) {
	n := db.ColumnCount(result)
	if n == 0 {
		return nil, fmt.Errorf("Python input query returned no columns")
	}
	types := make([]unsafe.Pointer, n)
	names := make([]*C.char, n)
	for i := range n {
		t := db.ColumnLogicalType(result, i)
		defer db.DestroyLogicalType(&t)
		types[i] = t.Ptr
		names[i] = C.CString(db.ColumnName(result, i))
		defer C.free(unsafe.Pointer(names[i]))
	}
	var schema cdata.CArrowSchema
	if err := arrowConversionError(C.duckdb_to_arrow_schema(options.Ptr, &types[0], &names[0], C.uint64_t(n), unsafe.Pointer(&schema))); err != nil {
		return nil, err
	}
	return cdata.ImportCArrowSchema(&schema)
}

// Stream native columns directly. The canvas display conversion would turn
// decimals, binary, timestamps and nested types into strings.
func (e *Engine) WritePythonInput(ctx context.Context, query string, dst io.Writer) error {
	if err := e.ensureDeferredTables(ctx, query); err != nil {
		return err
	}
	return e.withArrowConnection(ctx, func(conn db.Connection) error {
		var stmt db.PreparedStatement
		defer db.DestroyPrepare(&stmt)
		if db.Prepare(conn, query, &stmt) == db.StateError {
			return fmt.Errorf("prepare Python input: %s", db.PrepareError(stmt))
		}
		var result db.Result
		defer db.DestroyResult(&result)
		if db.ExecutePreparedStreaming(stmt, &result) == db.StateError {
			return fmt.Errorf("query Python input: %s", db.ResultError(&result))
		}
		options := db.ResultGetArrowOptions(&result)
		defer db.DestroyArrowOptions(&options)
		schema, err := arrowSchema(&result, options)
		if err != nil {
			return err
		}
		writer := ipc.NewWriter(dst, ipc.WithSchema(schema))
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			chunk := db.FetchChunk(result)
			if chunk.Ptr == nil {
				if message := db.ResultError(&result); message != "" {
					return fmt.Errorf("fetch Python input: %s", message)
				}
				return writer.Close()
			}
			var arr cdata.CArrowArray
			err := arrowConversionError(C.duckdb_data_chunk_to_arrow(options.Ptr, chunk.Ptr, unsafe.Pointer(&arr)))
			db.DestroyDataChunk(&chunk)
			if err != nil {
				return err
			}
			batch, err := cdata.ImportCRecordBatchWithSchema(&arr, schema)
			if err != nil {
				cdata.ReleaseCArrowArray(&arr)
				return err
			}
			err = writer.Write(batch)
			batch.Release()
			if err != nil {
				return err
			}
		}
	})
}

// Use DuckDB's Arrow conversion for both the destination types and the data.
// Empty typed lists let DuckDB create the table without stringifying types or
// inferring them from the values in the first row.
func createPythonTable(conn db.Connection, table string, schema *arrow.Schema, chunk db.DataChunk) error {
	columns := make([]string, schema.NumFields())
	for i, field := range schema.Fields() {
		columns[i] = "unnest(?) AS " + quoteIdentifier(field.Name)
	}
	sql := "CREATE TABLE " + table + " AS SELECT " + strings.Join(columns, ", ")
	var stmt db.PreparedStatement
	defer db.DestroyPrepare(&stmt)
	if db.Prepare(conn, sql, &stmt) == db.StateError {
		return fmt.Errorf("prepare Python table: %s", db.PrepareError(stmt))
	}
	for i := range columns {
		t := db.VectorGetColumnType(db.DataChunkGetVector(chunk, db.IdxT(i)))
		list := db.CreateListValue(t, nil)
		db.DestroyLogicalType(&t)
		defer db.DestroyValue(&list)
		if list.Ptr == nil || db.BindValue(stmt, db.IdxT(i+1), list) == db.StateError {
			return fmt.Errorf("bind Python column %q", schema.Field(i).Name)
		}
	}
	var result db.Result
	defer db.DestroyResult(&result)
	if db.ExecutePrepared(stmt, &result) == db.StateError {
		return fmt.Errorf("create Python table: %s", db.ResultError(&result))
	}
	return nil
}

func pythonChunk(conn db.Connection, converted unsafe.Pointer, batch arrow.RecordBatch) (db.DataChunk, error) {
	var arr cdata.CArrowArray
	cdata.ExportArrowRecordBatch(batch, &arr, nil)
	defer cdata.ReleaseCArrowArray(&arr)
	var chunk db.DataChunk
	err := arrowConversionError(C.duckdb_data_chunk_from_arrow(conn.Ptr, unsafe.Pointer(&arr), converted, &chunk.Ptr))
	return chunk, err
}

func (e *Engine) ReadPythonResult(ctx context.Context, id string, src io.Reader) error {
	// DuckDB retains the buffers while appending each chunk. Allocate those
	// buffers outside the Go heap for the Arrow C Data interface.
	mem := mallocator.NewMallocator()
	reader, err := ipc.NewReader(src, ipc.WithAllocator(mem))
	if err != nil {
		return fmt.Errorf("read Python Arrow schema: %w", err)
	}
	defer reader.Release()
	return e.withArrowConnection(ctx, func(conn db.Connection) error {
		var schema cdata.CArrowSchema
		cdata.ExportArrowSchema(reader.Schema(), &schema)
		defer cdata.ReleaseCArrowSchema(&schema)
		var converted unsafe.Pointer
		if err := arrowConversionError(C.duckdb_schema_from_arrow(conn.Ptr, unsafe.Pointer(&schema), &converted)); err != nil {
			return err
		}
		defer C.duckdb_destroy_arrow_converted_schema(&converted)

		// The dedicated connection rolls the transaction back on disconnect
		// if the upload is interrupted or a batch cannot be converted.
		if err := pythonStatement(conn, "BEGIN"); err != nil {
			return err
		}
		var appender db.Appender
		defer db.AppenderDestroy(&appender)
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			var batch arrow.RecordBatch
			if reader.Next() {
				batch = reader.RecordBatch()
			} else if reader.Err() != nil {
				return reader.Err()
			} else if appender.Ptr != nil {
				break
			} else {
				// A zero-row result has a schema but no batches.
				builder := array.NewRecordBuilder(mem, reader.Schema())
				batch = builder.NewRecordBatch()
				builder.Release()
				defer batch.Release()
			}
			chunk, err := pythonChunk(conn, converted, batch)
			if err != nil {
				return err
			}
			if appender.Ptr == nil {
				if err := createPythonTable(conn, PythonResultTable(id), reader.Schema(), chunk); err != nil {
					db.DestroyDataChunk(&chunk)
					return err
				}
				if db.AppenderCreateExt(conn, "_kavla_python", "main", ResultTableName(id), &appender) == db.StateError {
					db.DestroyDataChunk(&chunk)
					return fmt.Errorf("open Python table: %s", db.AppenderError(appender))
				}
			}
			state := db.AppendDataChunk(appender, chunk)
			db.DestroyDataChunk(&chunk)
			if state == db.StateError {
				return fmt.Errorf("append Python result: %s", db.AppenderError(appender))
			}
		}
		// Verify HTTP completion, including the final chunk, before committing.
		if n, err := io.Copy(io.Discard, src); err != nil {
			return err
		} else if n != 0 {
			return fmt.Errorf("unexpected bytes after Python Arrow stream")
		}
		if db.AppenderClose(appender) == db.StateError {
			return fmt.Errorf("finish Python result: %s", db.AppenderError(appender))
		}
		return pythonStatement(conn, "COMMIT")
	})
}

func pythonStatement(conn db.Connection, sql string) error {
	var result db.Result
	defer db.DestroyResult(&result)
	if db.Query(conn, sql, &result) == db.StateError {
		return fmt.Errorf("Python result transaction: %s", db.ResultError(&result))
	}
	return nil
}

// The parent owns this database across worker replacements. Views live in
// the worker's normal catalog and are rebuilt from its journal.
func (e *Engine) AttachPythonCatalog(ctx context.Context, path string) error {
	_, err := e.db.ExecContext(ctx, "ATTACH "+sqlStringLiteral(path)+" AS _kavla_python")
	return err
}

func PythonResultTable(id string) string {
	return "_kavla_python.main." + quoteIdentifier(ResultTableName(id))
}

// Publish the immutable reference for downstream queries and the shape's
// latest view for canvas paging in a single catalog transaction.
func (e *Engine) PublishPythonResult(ctx context.Context, id, snapshotID string) ([]ResultColumn, int64, error) {
	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, 0, err
	}
	defer tx.Rollback()
	snapshot := ResultTableName(snapshotID)
	if _, err := tx.ExecContext(ctx, "CREATE VIEW "+snapshot+" AS SELECT * FROM "+PythonResultTable(snapshotID)); err != nil {
		return nil, 0, err
	}
	columns, err := resultSchema(ctx, tx, snapshotID)
	if err != nil {
		return nil, 0, err
	}
	var count int64
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+snapshot).Scan(&count); err != nil {
		return nil, 0, err
	}
	if _, err := tx.ExecContext(ctx, "CREATE OR REPLACE VIEW "+ResultTableName(id)+" AS SELECT * FROM "+snapshot); err != nil {
		return nil, 0, err
	}
	return columns, count, tx.Commit()
}

func (e *Engine) DropPythonResults(ctx context.Context, ids []string) error {
	// DuckDB permits writes to one database per transaction. Group the
	// drops by catalog to avoid a disk sync per obsolete version.
	for _, views := range []bool{true, false} {
		tx, err := e.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		for _, id := range ids {
			sql := "DROP TABLE IF EXISTS " + PythonResultTable(id)
			if views {
				sql = "DROP VIEW IF EXISTS " + ResultTableName(id)
			}
			if _, err := tx.ExecContext(ctx, sql); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}
