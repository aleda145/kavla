import { format } from "sql-formatter";

export function formatSQL(sql: string) {
  return format(sql, {
    language: "duckdb", // Always specify a dialect for best results
    paramTypes: { custom: [{ regex: "\\{[A-Za-z_][A-Za-z0-9_]*\\}" }] },
    keywordCase: "upper", // Forces "SELECT", "FROM"
    tabWidth: 2, // Indentation size
  });
}
