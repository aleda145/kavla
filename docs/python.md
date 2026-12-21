# Python nodes

Each query node has **SQL** and **Python** tabs. Use Python to combine inputs in pandas, create a DataFrame from scratch or share Python values with other nodes on the same page.

Switch tabs to try another implementation in the same node. Kavla saves both drafts and the active tab in the `.kavla` file. Switching keeps the previous result marked stale and leaves your tables, charts and downstream links in place. Only the active draft runs when you press **Run**.

Use **Chain** to add a step that reads the current node's output. Kavla creates a separate node and fills in the reference to its input.

## Try SQL → Python → SQL

1. Create a query named `orders` and run it.

   ```sql
   SELECT *
   FROM (VALUES ('a', 10), ('a', 12), ('b', 5)) AS t(shop, amount)
   ```

2. Choose **Chain → Python transformation** on `orders` and name the new node `adjusted`. Replace the starter script and click **Run** or press Ctrl+Enter (⌘+Enter on Mac).

   ```python
   df = orders.copy()
   df["net"] = df["amount"] - 1
   print(df.head())
   return df
   ```

3. Choose **Chain → SQL query** on `adjusted` and run the following SQL.

   ```sql
   SELECT shop, sum(net) AS revenue
   FROM adjusted
   GROUP BY shop
   ORDER BY shop
   ```

The result is 20 for shop a and 4 for shop b. You can also join `adjusted` with another query or source, chart it directly, or use it as an input to another Python node.

## Use a chart selection in Python

Draw on a chart, choose **Query**, then switch the new query to **Python**. The first Python draft reads the same rows as the generated SQL. You can also type a chart input directly. For a chart named `orders_plot`, this script totals the selected orders by shop.

```python
totals = orders_plot_selected.groupby("shop", as_index=False)["amount"].sum()
return totals
```

- `orders_plot_selected` and `orders_plot_all_selected` include rows inside any selected area. The chart’s row limit applies first.
- `orders_plot_area_1` reads one drawing. Once run, it follows that drawing if other areas are renumbered. Removing the drawing gives an empty DataFrame.
- `orders_plot_clustered` includes all plotted input rows and a `cluster` column. Use `orders_plot_priority` for just the group named `priority`. For names with spaces, use `shapes["orders_plot_high priority"]`.

Moving or removing a drawing reruns the linked Python query and its downstream queries, including SQL. Ctrl+click (⌘+click on Mac) the chart reference to jump back to its chart.

## Use a knob in Python

Add a numeric knob named `minimum_amount` and use its name directly in a Python query. With the `orders` example above, a threshold of 10 keeps both orders from shop a.

```python
filtered = orders[orders.amount >= minimum_amount]
return filtered
```

Changing the knob reruns the affected queries in dependency order. A knob used inside an upstream SQL input works too. Quick edits are batched. If a node is already running, Kavla lets it finish and then runs with the latest input.

- Use the exact name on the page. For a reserved name, use `shapes["name"]`. A local assignment can shadow a knob.
- Numeric controls supply numbers, boolean controls supply `True` or `False`, and text and category controls supply strings. A category set to **All** supplies `None`, so check `if region is not None` before applying an optional filter.
- Date and timestamp controls supply Python `date` or `datetime` values. A timestamp with a time zone uses UTC.

## Share Python values

Run a node named `settings` with this code.

```python
base = 1
cool_var = base + 1
return cool_var
```

Other Python nodes on this page can now use `cool_var` directly. The variable `base` stays private. For example, run this code in a node named `scaled`.

```python
df = orders.copy()
df["amount"] = df["amount"] * cool_var
total = df["amount"].sum()
return df, total
```

- The DataFrame becomes a table named `scaled`. Use `SELECT * FROM scaled` in SQL or `scaled` in Python. Its local name `df` stays private.
- Python nodes can also use `total` by name. Open the Python panel at the top right to see the names and types each node last returned.
- End your script with one top-level `return` followed by variable names. Assign expressions to variables first. You can return one DataFrame and multiple other values, including functions and models. Inside functions, `return` works as usual.
- Give each shared Python value a unique name on the page. Avoid table names, Python built-ins, `shapes`, `result` and names starting with `__`. A successful rerun replaces the node's previous exports.
- Other Python values stay in the kernel. Treat mutable values as shared objects. Copy them before changing them, since in-place changes won't mark downstream nodes stale.
- A script without a return can still print to the console. For compatibility, scripts without a return that assign a DataFrame to `result` still publish that table.

## Inspect a variable

After a successful run, hover over a highlighted name in the Python editor, even when the node is unfocused. A green underline marks a shared value. The matching occurrences and connections light up on the canvas. Click a shared name in the preview to jump to the node that produced it.

- Hover over a scalar to read its value, or a function to see its parameters.
- Hover over a Series, NumPy array or list to inspect its distribution. Move across a histogram for bin ranges and counts. Small sets of values and categories show frequencies.
- Hover over a DataFrame and then a column to open its distribution alongside the table. You can also hover directly over `df["amount"]`. Hover over dictionary keys to follow nested values. Each level shows up to 32 columns or keys, within the preview budget.
- A preview describes the value at the end of the last successful run. If a name was reassigned, every occurrence shows its final value. Private variables stay local to their node.

Kavla summarizes up to 1,024 values per distribution within a shared budget per run. A **Sample** label means that counts, ranges and other statistics describe the sample. Empty and missing values are identified separately. Hovering never executes code or queries a database. Previews stay in memory and disappear when the run becomes stale. Rerun after reopening the canvas to restore them.

## Editing Python

Type a table name or drag the name from a source, query or result header into the Python editor. Kavla inserts a reference to the input. Press Ctrl+Space to open suggestions. Connected inputs appear first.

- Type `orders.` or `orders["` to see columns and their types. Choosing a column like `net sales` after the dot inserts `orders["net sales"]`. Suggestions also work for simple aliases and copies such as `df = orders.copy()`.
- Hover over a highlighted input while editing to inspect its last known schema. Ctrl+click (⌘+click on Mac) a highlighted reference to jump to the input, even when the editor is unfocused.
- Type a dot after a variable to see methods, including after transformations like `orders.groupby("shop").`. Hover over a method for its documentation. Open a call or press Ctrl+Shift+Space inside it for argument hints.
- Kavla flags syntax errors, undefined names and type errors as you edit. These checks use a separate language server and never run your script. Dynamic DataFrame operations can change the columns in ways the editor cannot infer.
- Ruff formats your Python draft when you leave the editor and before a run. You can also press Shift+Alt+F (Shift+Option+F on Mac). If formatting fails, Kavla keeps the original code and you can still run it.

### Editor tools

The CLI uses `uv` to fetch ty and pandas type stubs on the first language request, and Ruff the first time you format. The tools are cached under `~/.kavla/python/editor`, separately from the document packages. If `uv` is unavailable, the CLI looks for `ty` and `ruff` on its PATH.

Before a managed environment exists, ty uses pandas stubs. After the first run or package installation it reads the document's environment, including installed libraries. With `KAVLA_PYTHON`, it uses that interpreter's environment. The language server stops after five minutes of inactivity. If it is unavailable, canvas completions and local syntax highlighting still work. Check the Python panel in the top right for errors.

## Inputs and outputs

- For a standalone Python node, choose **Query** in the toolbar or press **C**, place the node, then select its **Python** tab. The **Python** button on a data source creates a linked node.
- Refer to sources and queries by their exact canvas names. Use `shapes["list"]` for a Python keyword, built-in, or name that conflicts with your script. Use a literal string inside `shapes[...]`.
- Running a script evaluates its referenced SQL inputs, including their upstream SQL and current knob values. This can query remote databases. Each input is loaded in full into memory, including any sampling you selected on the source. Filter or aggregate in SQL first for large inputs.
- Each run starts with fresh local variables. Import any libraries you need. Use unique column names. Named index levels such as group keys become columns when the name is available. To keep an unnamed index, use `reset_index()`.
- Use **Stop** to interrupt a run. Errors show the Python line when available. A failed rerun keeps the previous successful table.
- Running a downstream SQL or Python node refreshes stale Python inputs first. Opening a table or creating a chart from an edited Python node can also run it. Simply opening the document does not run scripts.

## Working on the canvas

- Query nodes grow with the code until you resize them manually. Both tabs use the same sizing rules.
- When a source is sampled, the percentage tab follows it through SQL and Python queries. Hover to see the sources and click to jump to the sampling controls. **Mixed** means the inputs use different percentages.
- A Lens can use a Python query that returns a DataFrame. Its presentation SQL reads the returned table by the query name. A script that returns only variables has no table for a Lens.

## How results reach the canvas

The DuckDB worker streams each prepared SQL input to Python as Arrow IPC batches. Python loads the input as a pandas DataFrame with Arrow-backed columns and streams the returned DataFrame back over the same local transport. The exchange uses temporary, authenticated loopback connections.

DuckDB stores each returned DataFrame as a table in a temporary database for this document session. Canvas tables fetch pages from DuckDB. Charts, exports and downstream SQL use the same result. A rerun publishes a new version, so paging an existing downstream query still reads the version it used. Kavla releases old versions once nothing references them.

Restarting either the Python kernel or the DuckDB worker keeps these tables available in the current session. Closing the document discards the temporary database.

Click a column header on a Python result to sort descending. Click again for ascending order and a third time to clear the sort. DuckDB sorts the whole result before paging. Copies and downloads use this order. The Python script, the published DataFrame and downstream queries keep their original order.

## Python kernel

Hover over the Python icon in the top right to see activity, row counts and run times. Click the icon to keep the panel open. Select a query in the panel to jump to it on the canvas.

The first run starts a Python process for the document. Later runs reuse it, so pandas, PyArrow and other imported libraries stay loaded. Each node still runs its whole script in a new namespace and a temporary working directory. Kavla supplies the tables and returned values referenced by the script.

Library settings such as `pd.options` and changes to imported modules can carry over between nodes. To clear that state, click the Python icon next to DuckDB in the top right and choose **Packages & kernel → Restart kernel**. Existing result tables stay available to SQL. The next run starts a new kernel.

Kavla also releases the kernel after five minutes of Python inactivity, when the document session closes, when you install packages, or when you stop an executing Python script. When a Python query needs a returned value that has left the kernel, Kavla runs its producer again. A failed script is not retried within the same batch.

## Local setup

Python runs with the local CLI user's access to files, environment variables, and the network. Changing a knob or running a downstream query can execute Python. Review unfamiliar scripts before interacting with a shared canvas. Only install packages you trust. Use a local connection to Kavla via localhost or a loopback address.

Make `uv` available to the Kavla CLI. On first run, Kavla uses it to set up Python 3.13, pandas, NumPy, and PyArrow. The first setup may need internet access. **Packages & kernel** manages the environment shared by all Python nodes in that document. Enter one package per line, for example `scipy>=1.14`. Packages must be available as wheels.

To use an existing environment, set `KAVLA_PYTHON` to the absolute path of its Python executable before launching Kavla. That environment needs pandas 2.2 or newer, NumPy, and PyArrow. Manage its dependencies externally.

The `.kavla` file stores scripts, links, returned names and types, and the managed package list and resolved versions. The environment stays on the computer. DataFrames, Python objects and console output are temporary, so run Python again after reopening the document.
