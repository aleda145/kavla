import { format } from "sql-formatter";
import type { SQLDependencyShape } from "./sqlDependencies";
import { getSelectionSchema } from "./selectionOperations";
import { quoteIdentifier, quoteSqlString } from "../src/duckdb/sql";

export type ComparisonColumn = { a: string; b: string; numeric: boolean };

function comparisonType(type: string): string {
  const name = type.toUpperCase().trim();
  if (
    /^(U?(TINY|SMALL|MEDIUM|BIG|HUGE)?INT(EGER|[0-9]+)?|FLOAT[0-9]*|DOUBLE( PRECISION)?|REAL|BIGNUM|DECIMAL(\([0-9, ]+\))?|NUMERIC(\([0-9, ]+\))?|NUMBER(\([0-9, ]+\))?)$/.test(
      name
    )
  )
    return "numeric";
  if (/^(VARCHAR|CHAR|CHARACTER VARYING|CHARACTER|TEXT|STRING|UTF8)(\(\d+\))?$/.test(name)) return "text";
  if (/^(BOOL|BOOLEAN)$/.test(name)) return "boolean";
  if (name === "DATE") return "date";
  if (/^(TIMESTAMP|DATETIME|TIMESTAMP WITHOUT TIME ZONE)(\(\d+\))?$/.test(name)) return "timestamp";
  return `unsupported:${name}`;
}

export function getComparisonColumns(inputs: SQLDependencyShape[]): ComparisonColumn[] {
  if (inputs.length !== 2) throw new Error("Select exactly two datasets to compare.");
  const schemas = inputs.map((input) => {
    const schema = getSelectionSchema(input);
    if (!schema?.length) throw new Error(`Run or load ${input.props.name} first to get its columns.`);
    if (new Set(schema.map((column) => column.name.toLowerCase())).size !== schema.length) {
      throw new Error(`${input.props.name} has duplicate column names. Give them distinct aliases first.`);
    }
    return schema;
  });
  return schemas[0].flatMap((a) => {
    const b = schemas[1].find((column) => column.name === a.name);
    const type = comparisonType(a.type);
    return b && !type.startsWith("unsupported:") && type === comparisonType(b.type)
      ? [{ a: a.name, b: b.name, numeric: type === "numeric" }]
      : [];
  });
}

export function comparisonDistributionSQL(inputs: SQLDependencyShape[], knob: string): string {
  const numeric = `{${knob}:numeric}`;
  // Text conversion is only a bridge for SQL engines that cannot bind a date-to-number cast.
  // Numeric values are converted to DOUBLE before grouping, so 1 and 1.0 share a bin.
  const input = (index: number) => `SELECT ${quoteSqlString(inputs[index].props.name)} AS dataset,
          CASE WHEN ${numeric} THEN CAST(CAST({${knob}} AS VARCHAR) AS DOUBLE) END AS number,
          CASE WHEN NOT ${numeric} THEN CAST({${knob}} AS VARCHAR) END AS value,
          COUNT(*) AS n
        FROM ${quoteIdentifier(inputs[index].props.name)}
        GROUP BY 2, 3`;
  const finite = "number BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308";
  return format(
    `-- Shared numeric ranges, or shared top values for text. NULLs stay separate.
-- {${knob}:numeric} follows the selected column's type.
SELECT dataset, bin, SUM(n) AS n,
  ROUND(100.0 * SUM(n) / SUM(SUM(n)) OVER (PARTITION BY dataset), 2) AS percent
FROM (
  SELECT dataset, n, bucket,
    CASE WHEN ${numeric} THEN
      CASE WHEN number IS NULL THEN 'NULL'
        WHEN NOT (${finite}) THEN 'Non-finite'
        WHEN lo = hi THEN CAST(ROUND(lo, 2) AS VARCHAR)
        ELSE CAST(ROUND(lo * (1.0 - bucket / bins) + hi * (bucket / bins), 2) AS VARCHAR)
          || ' – ' || CAST(ROUND(lo * (1.0 - (bucket + 1) / bins) + hi * ((bucket + 1) / bins), 2) AS VARCHAR)
          || CASE WHEN (hi / 2 - lo / 2) / bins < 0.005
            THEN ' (bin ' || CAST(CAST(bucket + 1 AS INTEGER) AS VARCHAR) || ')' ELSE '' END
      END
      WHEN value IS NULL THEN 'NULL'
      WHEN category_rank <= category_bins THEN
        CASE WHEN value IN ('Other', 'NULL') OR value LIKE '"%' THEN '"' || value || '"' ELSE value END
      ELSE 'Other'
    END AS bin
  FROM (
    SELECT *,
      CASE WHEN number IS NULL OR NOT (${finite}) THEN NULL
        WHEN lo = hi THEN 0.0 ELSE LEAST(bins - 1, GREATEST(0,
        FLOOR(((number / 2) - (lo / 2)) / NULLIF((hi / 2) - (lo / 2), 0) * bins))) END AS bucket,
      DENSE_RANK() OVER (ORDER BY CASE WHEN value IS NULL THEN 1 ELSE 0 END, total_n DESC, value) AS category_rank
    FROM (
      SELECT *,
        MIN(CASE WHEN ${finite} THEN number END) OVER () AS lo,
        MAX(CASE WHEN ${finite} THEN number END) OVER () AS hi,
        10.0 - MAX(CASE WHEN number IS NULL THEN 1 ELSE 0 END) OVER ()
          - MAX(CASE WHEN NOT (${finite}) THEN 1 ELSE 0 END) OVER () AS bins,
        9 - MAX(CASE WHEN value IS NULL THEN 1 ELSE 0 END) OVER () AS category_bins,
        SUM(n) OVER (PARTITION BY value) AS total_n
      FROM (
        ${input(0)}

        UNION ALL

        ${input(1)}
      ) AS counts
    ) AS bounds
  ) AS ranked
) AS binned
GROUP BY dataset, bin
ORDER BY MIN(bucket) NULLS LAST, bin, dataset`,
    {
      language: "duckdb",
      keywordCase: "upper",
      tabWidth: 2,
      paramTypes: { custom: [{ regex: "\\{[A-Za-z_][A-Za-z0-9_]*(?::numeric)?\\}" }] },
    }
  );
}
