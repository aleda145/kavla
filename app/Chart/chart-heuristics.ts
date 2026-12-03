export type HeuristicResult = {
  x: string;
  y: string;
  color: string | null;
  chartType: "scatter";
};

type ColType = "number" | "date" | "string" | "boolean" | "unknown";

function inferColType(col: string, rows: any[]): ColType {
  const lowerName = col.toLowerCase();

  if (
    ["date", "time", "timestamp", "day", "month", "year", "created_at", "updated_at"].some((k) => lowerName.includes(k))
  ) {
    return "date";
  }
  if (lowerName === "id" || lowerName.endsWith("_id")) {
    return "string";
  }

  for (let i = 0; i < Math.min(rows.length, 50); i++) {
    const val = rows[i][col];
    if (val === null || val === undefined) continue;

    if (typeof val === "number" || typeof val === "bigint") return "number";
    if (typeof val === "boolean") return "boolean";
    if (val instanceof Date) return "date";

    if (typeof val === "string") {
      if (/^\d{4}-\d{2}-\d{2}/.test(val) || /^\d{4}\/\d{2}\/\d{2}/.test(val)) return "date";
      return "string";
    }
  }

  return "unknown";
}

function getUniqueCount(col: string, rows: any[], limit = 100): number {
  const s = new Set();
  for (let i = 0; i < Math.min(rows.length, limit); i++) {
    const val = rows[i][col];
    if (val !== null && val !== undefined) {
      s.add(val);
    }
  }
  return s.size;
}

export function guessChartOptions(data: any[], columns: string[]): HeuristicResult | null {
  if (!data || data.length === 0 || columns.length === 0) return null;

  const colTypes: Record<string, ColType> = {};
  for (const col of columns) {
    colTypes[col] = inferColType(col, data);
  }

  const dateCols = columns.filter((c) => colTypes[c] === "date");
  const numCols = columns.filter((c) => colTypes[c] === "number");
  const catCols = columns.filter((c) => colTypes[c] === "string" || colTypes[c] === "boolean");

  let colorCol: string | null = null;
  for (const col of catCols) {
    const cardinality = getUniqueCount(col, data);
    if (cardinality > 1 && cardinality <= 10) {
      colorCol = col;
      break;
    }
  }

  if (!numCols.length) return null;
  let x = dateCols[0];
  let y = numCols[0];
  if (!x) {
    if (numCols.length >= 2) {
      [x, y] = numCols;
    } else {
      x = catCols.find((col) => col !== colorCol) ?? catCols[0];
    }
  }
  if (!x) return null;

  return { chartType: "scatter", x, y, color: colorCol === x ? null : colorCol };
}
