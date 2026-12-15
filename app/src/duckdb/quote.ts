export function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function quoteDottedIdentifier(value: string): string {
  return value.split(".").map(quoteIdentifier).join(".");
}
