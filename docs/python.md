# Python nodes

Use a Python node to transform a query, combine several inputs in pandas, or create a DataFrame from scratch. Its name becomes a table name for downstream SQL.

## Try SQL → Python → SQL

1. Create a query named `orders` and run it.

   ```sql
   SELECT *
   FROM (VALUES ('a', 10), ('a', 12), ('b', 5)) AS t(shop, amount)
   ```

2. Click **Python** on the query and name the new node `adjusted`. Replace the starter script and click **Run** or press Ctrl+Enter (⌘+Enter on Mac).

   ```python
   result = orders.copy()
   result["net"] = result["amount"] - 1
   print(result.head())
   ```

3. Click **Query** on `adjusted` and run the following SQL.

   ```sql
   SELECT shop, sum(net) AS revenue
   FROM adjusted
   GROUP BY shop
   ORDER BY shop
   ```

The result is 20 for shop a and 4 for shop b. You can also join `adjusted` with another query or source, chart it directly, or use it as an input to another Python node.

## Inputs and outputs

- Use the Python toolbar button for a standalone node. The Python button on a source, SQL node, or Python node creates a linked node.
- Refer to sources and queries by their exact canvas names. Use `shapes["list"]` for a Python keyword, built-in, or name that conflicts with your script. Use a literal string inside `shapes[...]`.
- Running a script evaluates its referenced SQL inputs, including their upstream SQL and current knob values. This can query remote databases. Each input is loaded in full into memory, including any sampling you selected on the source. Filter or aggregate in SQL first for large inputs.
- Each run starts a fresh process. Import any libraries you need and assign a pandas DataFrame to `result`. Use unique column names. Named index levels such as group keys become columns when the name is available. To keep an unnamed index, use `reset_index()`.
- Use **Stop** to interrupt a run. Errors show the Python line when available. A failed rerun keeps the previous successful table.
- After changing an input, run stale Python nodes in order, then rerun the downstream SQL. Opening a document or refreshing a chart never runs Python automatically.

## Local setup

Python runs with the local CLI user's access to files, environment variables, and the network. Only run code and install packages you trust. Use a local connection to Kavla via localhost or a loopback address.

Make `uv` available to the Kavla CLI. On first run, Kavla uses it to set up Python 3.13, pandas, NumPy, and PyArrow. The first setup may need internet access. **Packages** manages the environment shared by all Python nodes in that document. Enter one package per line, for example `scipy>=1.14`. Packages must be available as wheels.

To use an existing environment, set `KAVLA_PYTHON` to the absolute path of its Python executable before launching Kavla. That environment needs pandas 2.2 or newer, NumPy, and PyArrow. Manage its dependencies externally.

The `.kavla` file stores scripts, links, and the managed package list and resolved versions. The environment stays on the computer. Python result data and console output are temporary, so run Python again after reopening the document.
