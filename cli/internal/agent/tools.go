package agent

type CanvasTool struct {
	Type        string                 `json:"type"`
	Name        string                 `json:"name"`
	Description string                 `json:"description"`
	InputSchema map[string]interface{} `json:"inputSchema"`
	ReadOnly    bool                   `json:"-"`
}

// Return fresh schemas so adding provider-specific fields doesn't affect
// the other tool lists.
func canvasTools() []CanvasTool {
	return []CanvasTool{
		tool("get_canvas_context", "List the data sources, SQL queries, query results, charts, knobs with their current values/configuration, and notes currently on the Kavla canvas.", map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"shapeIds": map[string]interface{}{"type": "array", "items": map[string]string{"type": "string"}},
			},
			"additionalProperties": false,
		}),
		tool("create_knob", "Create a configured interactive knob. Use sparingly for a meaningful exploration, or whenever the user requests/mentions a knob. Supply a real initial value and complete ranges/options. Then connect it using the returned unquoted {name} parameter in create_query/update_query SQL. anchorShapeId associates the knob with a nearby source or query; SQL parameter usage creates the connection. Reuse existing knobs instead of duplicating them.", knobSchema(false)),
		tool("update_knob", "Configure an existing knob in place, preserving its name and connections. Supply its kind, value, and complete range/step or category options. This applies manual settings; connected queries rerun automatically when the value changes.", knobSchema(true)),
		tool("create_query", "Create and execute ONE analytical operation reading the immediate sourceShapeId's table. No CTEs or subqueries. Use HAVING/QUALIFY sparingly for simple result filters. Split combined operations into chained nodes; reuse cleaned inputs. To add an interactive parameter, create/configure its knob first and reference its exact unquoted {name} in SQL.", objectSchema(map[string]interface{}{
			"sourceShapeId": map[string]string{"type": "string"},
			"name":          map[string]string{"type": "string"},
			"sql":           map[string]string{"type": "string"},
			"showTable":     map[string]interface{}{"type": "boolean", "description": "Show a result table for this step. Defaults to false; enable for final answer-producing queries and useful checks, including repeated questions."},
		}, "sourceShapeId", "sql")),
		tool("run_query", "Execute an SQL query shape that already exists visibly on the Kavla canvas. This cannot accept new SQL; use create_query for new work and update_query to correct existing SQL.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"},
		}, "shapeId")),
		tool("set_query_table", "Show or hide an existing query's result table without changing SQL. Showing requires a successful current result. Hiding removes only the linked result-table display.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"}, "show": map[string]string{"type": "boolean"},
		}, "shapeId", "show")),
		tool("update_query", "Edit or repair ONE operation in an existing query and execute it. No CTEs or subqueries. Use HAVING/QUALIFY sparingly for simple result filters. Keep repairs in place; new analytical operations belong in new downstream nodes.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"},
			"name":    map[string]string{"type": "string"},
			"sql":     map[string]string{"type": "string"},
		}, "shapeId", "sql")),
		tool("create_chart", "Create a Kavla chart from a query shape. Supply y unless the chart is a count-rows bar chart.", objectSchema(map[string]interface{}{
			"sourceShapeId":  map[string]string{"type": "string"},
			"name":           map[string]string{"type": "string"},
			"chartType":      map[string]interface{}{"type": "string", "enum": []string{"scatter", "line", "bar"}},
			"x":              map[string]string{"type": "string"},
			"y":              map[string]string{"type": "string"},
			"color":          map[string]string{"type": "string"},
			"yAxisScale":     map[string]interface{}{"type": "string", "enum": []string{"default", "auto", "zero"}},
			"isStacked":      map[string]string{"type": "boolean"},
			"barAggregation": map[string]interface{}{"type": "string", "enum": []string{"none", "sum", "average", "count", "first"}},
			"limit":          map[string]interface{}{"type": []string{"integer", "null"}, "minimum": 1},
			"w":              map[string]string{"type": "number"}, "h": map[string]string{"type": "number"},
		}, "sourceShapeId", "chartType", "x")),
		tool("create_note", "Add a short explanatory post-it near its supporting shape when useful: a cleaning rationale, assumption, join purpose, finding, or transition. Explain why it matters; avoid repeating titles or adding a note for every step.", objectSchema(map[string]interface{}{
			"anchorShapeId": map[string]string{"type": "string"},
			"text":          map[string]string{"type": "string"},
		}, "text")),
		tool("update_chart", "Edit an existing chart in place. Keep its source query, position, and size. Omitted settings stay unchanged; use color: null to remove grouping and limit: null to remove the row limit.", objectSchema(map[string]interface{}{
			"shapeId":        map[string]string{"type": "string"},
			"name":           map[string]string{"type": "string"},
			"chartType":      map[string]interface{}{"type": "string", "enum": []string{"scatter", "line", "bar"}},
			"x":              map[string]string{"type": "string"},
			"y":              map[string]string{"type": "string"},
			"color":          map[string]interface{}{"type": []string{"string", "null"}},
			"yAxisScale":     map[string]interface{}{"type": "string", "enum": []string{"default", "auto", "zero"}},
			"isStacked":      map[string]string{"type": "boolean"},
			"barAggregation": map[string]interface{}{"type": "string", "enum": []string{"none", "sum", "average", "count", "first"}},
			"limit":          map[string]interface{}{"type": []string{"integer", "null"}, "minimum": 1},
		}, "shapeId")),
		tool("update_note", "Replace the text of an existing note in place, preserving its position, size, and style. Supply the complete replacement text, up to 4000 characters.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"},
			"text":    map[string]interface{}{"type": "string", "minLength": 1, "maxLength": 4000},
		}, "shapeId", "text")),
		tool("compute_column_profiles", "Read or compute deterministic column profiles on a source or query. This updates the shape's profiles and records the operation without creating a SQL node. It is not for filtered or cross-column analysis.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"}, "columns": map[string]interface{}{"type": "array", "items": map[string]string{"type": "string"}},
		}, "shapeId")),
		tool("create_lens", "Create a persistent custom visualization, map, globe, or Lens. A focused generator supplies its React code and presentation SQL. Existing query, result, chart, or Lens shapes may be used as the source.", objectSchema(map[string]interface{}{
			"sourceShapeId": map[string]string{"type": "string"}, "visualPrompt": map[string]string{"type": "string"}, "name": map[string]string{"type": "string"}, "dataIntent": map[string]string{"type": "string"}, "w": map[string]string{"type": "number"}, "h": map[string]string{"type": "number"},
		}, "sourceShapeId", "visualPrompt")),
		tool("update_lens", "Edit or repair an existing Lens in place using its current code, data, and error. Use for visual or presentational changes. Do not create unrelated query shapes for a Lens edit.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"}, "visualPrompt": map[string]string{"type": "string"}, "dataIntent": map[string]string{"type": "string"},
		}, "shapeId")),
		tool("create_summary", "Present the analytical answer on the canvas, including findings, interpretation, and relevant assumptions or data issues. The one-sentence answer is also shown in chat before the summary link; put supporting detail in sections. Cite existing successful evidence shapes. Short answers can use empty sections.", objectSchema(map[string]interface{}{
			"question": map[string]string{"type": "string"}, "answer": map[string]string{"type": "string", "description": "One sentence stating the main result, including an essential caveat if needed. This is also the chat takeaway."}, "name": map[string]string{"type": "string"},
			"sections":  map[string]interface{}{"type": "array", "items": objectSchema(map[string]interface{}{"title": map[string]string{"type": "string"}, "body": map[string]string{"type": "string"}}, "title", "body")},
			"artifacts": map[string]interface{}{"type": "array", "maxItems": 6, "items": objectSchema(map[string]interface{}{"shapeId": map[string]string{"type": "string"}, "title": map[string]string{"type": "string"}, "note": map[string]string{"type": "string"}}, "shapeId", "title", "note")},
		}, "question", "answer", "sections", "artifacts")),
	}
}

func dynamicTools() []map[string]interface{} {
	return []map[string]interface{}{{
		"type":        "namespace",
		"name":        "kavla",
		"description": "Inspect and change the current Kavla analytics canvas. These are the only tools you may use.",
		"tools":       agentTools(),
	}}
}

func tool(name, description string, schema map[string]interface{}) CanvasTool {
	readOnly := name == "get_canvas_context" || name == "list_canvas_shapes" || name == "get_query_result"
	return CanvasTool{Type: "function", Name: name, Description: description, InputSchema: schema, ReadOnly: readOnly}
}

// Only the built-in Agent needs progress messages for its chat.
func agentTools() []CanvasTool {
	tools := canvasTools()
	for _, tool := range tools {
		switch tool.Name {
		case "get_canvas_context", "compute_column_profiles", "create_query", "update_query", "run_query", "create_chart", "update_chart", "create_lens", "update_lens", "create_knob", "update_knob":
		default:
			continue
		}
		schema := tool.InputSchema
		properties := schema["properties"].(map[string]interface{})
		properties["progress"] = map[string]interface{}{"type": "string", "minLength": 1, "maxLength": 600, "description": "Brief user-facing explanation of this step: what you are checking and why, or what the previous result changes about the next step. One or two sentences, grounded in available evidence."}
		required, _ := schema["required"].([]string)
		schema["required"] = append(required, "progress")
	}
	return tools
}

// MCP clients can page through a canvas independently of the Agent's chat
// context. Only register tools included in the editor's grant.
func MCPTools(allowEdits bool) []CanvasTool {
	offset := map[string]interface{}{"type": "integer", "minimum": 0, "maximum": int64(1<<53 - 1), "description": "Zero-based start, defaults to 0."}
	tools := []CanvasTool{
		tool("list_canvas_shapes", "List up to 50 analytics shapes and notes on the current page with IDs, labels, types and bounds. Pass nextOffset as offset for the next page. Use get_canvas_context with shapeIds for details.", map[string]interface{}{
			"type": "object", "properties": map[string]interface{}{"offset": offset}, "additionalProperties": false,
		}),
		tool("get_query_result", "Read a page of a current, loaded result without running SQL. Supply a query or a linked table, chart or Lens. Previews shorten long cells and include up to 80 columns. Use a smaller limit for wide rows.", objectSchema(map[string]interface{}{
			"shapeId": map[string]string{"type": "string"},
			"offset":  offset,
			"limit":   map[string]interface{}{"type": "integer", "minimum": 1, "maximum": 100, "description": "Rows to read, defaults to 20."},
		}, "shapeId")),
	}
	for _, def := range canvasTools() {
		if !allowEdits && !def.ReadOnly {
			continue
		}
		switch def.Name {
		case "get_canvas_context":
			def.Description += " Includes sample rows and dependencies. For large canvases, use list_canvas_shapes and supply specific shapeIds."
			properties := def.InputSchema["properties"].(map[string]interface{})
			properties["shapeIds"].(map[string]interface{})["maxItems"] = 50
		case "create_lens", "update_lens":
			def.Description += " Uses the canvas's configured Agent provider. Supply visualPrompt."
			if def.Name == "update_lens" {
				def.InputSchema["required"] = []string{"shapeId", "visualPrompt"}
			}
		case "create_summary":
			def.Description = "Add a summary with a one-sentence answer, interpretation and supporting sections. Cite successful evidence shapes. Short answers can use empty sections."
		}
		tools = append(tools, def)
	}
	if allowEdits {
		tools = append(tools, tool("move_shapes", "Move existing shapes by their top-left page coordinates. Check bounds with list_canvas_shapes and leave 30 units of clearance. Overlapping moves fail together.", objectSchema(map[string]interface{}{
			"moves": map[string]interface{}{"type": "array", "minItems": 1, "maxItems": 12, "items": objectSchema(map[string]interface{}{
				"shapeId": map[string]string{"type": "string"},
				"x":       map[string]string{"type": "number"},
				"y":       map[string]string{"type": "number"},
			}, "shapeId", "x", "y")},
		}, "moves")))
	}
	return tools
}

func knobSchema(updating bool) map[string]interface{} {
	properties := map[string]interface{}{
		"kind":         map[string]interface{}{"type": "string", "enum": []string{"numeric", "category", "timestamp", "boolean", "text"}},
		"value":        map[string]interface{}{"type": []string{"number", "string", "boolean"}, "description": "Required initial/current value: a number, an actual category string, any string for free text (including empty), a timestamp string YYYY-MM-DD HH:mm:ss (or YYYY-MM-DD for dates), or true/false."},
		"min":          map[string]interface{}{"type": []string{"number", "string"}, "description": "Required for numeric/timestamp knobs. Lower bound based on upstream data or the user's requested range."},
		"max":          map[string]interface{}{"type": []string{"number", "string"}, "description": "Required for numeric/timestamp knobs. Upper bound; min <= value <= max."},
		"step":         map[string]interface{}{"type": []string{"number", "string"}, "description": "Required for numeric/timestamp knobs: a positive number for numeric, or second/minute/hour/day/week/year for timestamp. Date-only uses day/week/year."},
		"options":      map[string]interface{}{"type": "array", "minItems": 1, "maxItems": 200, "items": map[string]string{"type": "string"}, "description": "Required for category knobs: verified distinct values; must contain value. Omit for other kinds."},
		"temporalType": map[string]interface{}{"type": "string", "enum": []string{"date", "timestamp", "timestamptz"}, "description": "For timestamp knobs, match the source column type. Defaults to timestamp. Timezone-aware values use UTC."},
	}
	if updating {
		properties["shapeId"] = map[string]string{"type": "string"}
		return objectSchema(properties, "shapeId", "kind", "value")
	}
	properties["name"] = map[string]interface{}{"type": "string", "pattern": "^[A-Za-z_][A-Za-z0-9_]*$", "description": "Unique meaningful parameter name, without braces."}
	properties["anchorShapeId"] = map[string]interface{}{"type": "string", "description": "Related source/query. SQL parameter usage creates the connection."}
	return objectSchema(properties, "name", "anchorShapeId", "kind", "value")
}

func objectSchema(properties map[string]interface{}, required ...string) map[string]interface{} {
	return map[string]interface{}{
		"type":                 "object",
		"properties":           properties,
		"required":             required,
		"additionalProperties": false,
	}
}
