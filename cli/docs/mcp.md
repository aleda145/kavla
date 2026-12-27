# Connect an AI client to a Kavla canvas

Kavla can serve tools over the Model Context Protocol (MCP) while you work on a local canvas. The client sees the same unsaved work you do. You can use your own AI client without setting up a model in Kavla. Only generating or changing a Lens requires Kavla's Agent provider.

## Connect

1. Run `kavla run` or `kavla open FILE.kavla` and open the canvas in your browser. Use the default localhost binding.
2. Click **Agent** in the canvas toolbar. Under **MCP server**, choose **Read only** or **Edits and queries** and click **Enable MCP**.
3. Copy **HTTP config** or **stdio config** into your client's local MCP settings. If it already has an `mcpServers` object, add just the `kavla` entry. Clients with a setup form can use the URL and bearer token separately.
4. Reconnect your client and keep the canvas tab open. Try asking it to “List the queries on this canvas and explain where the final chart gets its data.”

Both copied configurations contain the token. Keep them private and out of shared project files. A client with the token can send canvas data to its model provider.

### Streamable HTTP

Use the URL and token shown for your canvas. The port and canvas name below are examples.

```json
{
  "mcpServers": {
    "kavla": {
      "type": "http",
      "url": "http://localhost:40743/titanic/api/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

### Stdio

For a client that starts a local process, use the `kavla mcp URL` bridge. The client must be able to find `kavla` on its PATH. You can also use the full path to the executable as `command`.

```json
{
  "mcpServers": {
    "kavla": {
      "command": "kavla",
      "args": ["mcp", "http://localhost:40743/titanic/api/mcp"],
      "env": { "KAVLA_MCP_TOKEN": "YOUR_TOKEN" }
    }
  }
}
```

## Permissions

MCP starts off. **Read only** exposes three tools.

| Tool | What it returns |
| --- | --- |
| `list_canvas_shapes` | Up to 50 analytics shapes and notes on the current page with IDs, labels, types, bounds and the current selection. |
| `get_canvas_context` | Source schemas, SQL, dependencies, samples, notes, chart settings and other context. Pass up to 50 `shapeIds` to focus on specific items. |
| `get_query_result` | Rows from an already loaded result. Supply the `shapeId` of a query, linked table, chart or Lens. The default `limit` is 20 rows and the maximum is 100. |

For paged tools, pass `nextOffset` as `offset` until it is null. Result previews can shorten long cells, omit binary values and limit rows to 80 fields. If the response says `truncated`, request fewer shapes or rows. A missing or stale result needs to be run again in the editor or with edit access.

**Edits and queries** adds 15 tools. Grant this only to a client you trust to change the document and query your connected sources. Queries can incur database costs. Edits appear immediately on the canvas and follow the usual save and undo behavior.

| Task | Tools |
| --- | --- |
| Write visible SQL steps and show results | `create_query`, `update_query`, `run_query`, `set_query_table` |
| Profile data | `compute_column_profiles` |
| Create visualizations | `create_chart`, `update_chart`, `create_lens`, `update_lens` |
| Add interactive parameters | `create_knob`, `update_knob` |
| Explain and arrange work | `create_note`, `update_note`, `create_summary`, `move_shapes` |

Try asking the client to “Group passengers by class, calculate the survival rate, and show the result as a table and bar chart.” Each query step stays visible for you to inspect.

## Stop or reconnect

- Click **Stop** in the MCP section to cancel the current tool. Only one MCP call or built-in Agent run can work on a canvas at a time. Check the canvas before retrying an interrupted edit, as some changes may already be visible.
- **Turn off MCP** cancels active work and revokes the token. Closing, reloading, disconnecting or transferring the editing tab also ends access. To change permissions or reconnect, enable MCP again and replace the old token in your client. Kavla keeps the token in memory and leaves MCP calls out of chat history.
- If you get a 401, copy the current token. For a 404, check the canvas URL and confirm MCP is still on. If a tool goes unclaimed for 30 seconds, check that the tab is connected and responsive.
- Kavla accepts MCP connections only on a loopback listener. A shared listener such as `--host 0.0.0.0` disables the feature.
