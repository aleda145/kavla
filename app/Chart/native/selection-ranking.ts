import { quoteIdentifier as identifier, quoteSqlString } from "../../src/duckdb/quoting.ts";

export type Column = { name: string; type: string };
type Atom = { column: number; sql: string; axis: boolean; bits: Uint32Array };
type Rule = { atoms: Atom[]; bits: Uint32Array; score: number };
export const ordered =
  /^(U?(?:TINYINT|SMALLINT|INTEGER|INT\d*|BIGINT|HUGEINT)|FLOAT\d*|DOUBLE|REAL|DECIMAL|NUMERIC|DATE|TIMESTAMP\w*)\b/i;
const ruleKinds = ["axes", "other", "mixed"] as const;
// Each additional clause must improve intersection over union by half a percentage point.
export const clauseCost = 0.005;

function popcount(value: number) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function category(atoms: Atom[]) {
  if (atoms.every((atom) => atom.axis)) return "axes";
  return atoms.some((atom) => atom.axis) ? "mixed" : "other";
}

export function rankRules(rows: Record<string, unknown>[], columns: Column[], axes: Set<string>) {
  if (!rows.some((row) => row.hit)) return [];
  const words = Math.ceil(rows.length / 32);
  const hits = new Uint32Array(words);
  let positives = 0;
  let selectedTotal = 0;
  let outsideTotal = 0;
  rows.forEach((row, i) => {
    if (row.hit) {
      hits[i >>> 5] |= 1 << (i % 32);
      positives++;
      selectedTotal = Number(row.population);
    } else outsideTotal = Number(row.population);
  });
  const positiveWeight = selectedTotal / positives;
  const negativeWeight = outsideTotal / Math.max(1, rows.length - positives);
  function score(bits: Uint32Array) {
    let matched = 0,
      extra = 0;
    for (let i = 0; i < words; i++) {
      matched += popcount(bits[i] & hits[i]);
      extra += popcount(bits[i] & ~hits[i]);
    }
    return (matched * positiveWeight) / (selectedTotal + extra * negativeWeight);
  }
  const atoms: Atom[] = [];
  columns.forEach(({ name, type }, col) => {
    const field = identifier(name);
    const values = rows.map((row) => row[`v${col}`] as string | null);
    const single: Rule[] = [];
    function add(sql: string, matches: (index: number) => boolean) {
      const bits = new Uint32Array(words);
      for (let i = 0; i < rows.length; i++) if (matches(i)) bits[i >>> 5] |= 1 << (i % 32);
      const atom = { column: col, sql, axis: axes.has(name), bits };
      const quality = score(bits);
      if (quality > 0) single.push({ atoms: [atom], bits, score: quality });
    }
    if (values.some((v, i) => v === null && rows[i].hit)) add(`${field} IS NULL`, (i) => values[i] === null);
    if (ordered.test(type)) {
      // DuckDB ranks native values so adjacent BIGINTs and DECIMALs retain their ordering.
      const ranks = rows.map((row) => Number(row[`r${col}`]));
      const bounds = new Map<number, string>();
      values.forEach((value, i) => {
        if (value !== null && rows[i].hit && !/^(?:-?inf(?:inity)?|nan)$/i.test(value)) bounds.set(ranks[i], value);
      });
      const sorted = Array.from(bounds.keys()).sort((a, b) => a - b);
      const cuts =
        sorted.length <= 16
          ? sorted
          : Array.from({ length: 16 }, (_, i) => sorted[Math.round((i * (sorted.length - 1)) / 15)]);
      const literal = (rank: number) => {
        const value = bounds.get(rank)!;
        return /^[-+]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) ? value : quoteSqlString(value);
      };
      for (const lo of cuts) {
        add(`${field} >= ${literal(lo)}`, (i) => values[i] !== null && ranks[i] >= lo);
        add(`${field} <= ${literal(lo)}`, (i) => values[i] !== null && ranks[i] <= lo);
        for (const hi of cuts) {
          if (hi < lo) continue;
          const condition = hi === lo ? `= ${literal(lo)}` : `BETWEEN ${literal(lo)} AND ${literal(hi)}`;
          add(`${field} ${condition}`, (i) => ranks[i] >= lo && ranks[i] <= hi);
        }
      }
    } else {
      const counts = new Map<string, number>();
      values.forEach((v, i) => {
        if (rows[i].hit && v !== null && v.length <= 160 && !v.includes("\0")) counts.set(v, (counts.get(v) ?? 0) + 1);
      });
      for (const [value] of Array.from(counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 24))
        add(`${field} = ${quoteSqlString(value)}`, (i) => values[i] === value);
    }
    atoms.push(...best(single, 8).map((rule) => rule.atoms[0]));
  });

  // Reserve beam slots for rules off the axes even if the axes fit the drawing exactly.
  const finalists: Rule[] = [];
  let layer = atoms.map((atom) => ({ atoms: [atom], bits: atom.bits, score: score(atom.bits) }));
  for (let depth = 1; depth <= 3; depth++) {
    const beam = ruleKinds.flatMap((kind) =>
      best(
        layer.filter((rule) => category(rule.atoms) === kind),
        6
      )
    );
    finalists.push(...beam);
    if (depth === 3) break;
    layer = [];
    const seen = new Set<string>();
    for (const parent of beam) {
      for (const atom of atoms) {
        if (parent.atoms.some((part) => part.column === atom.column)) continue;
        const parts = [...parent.atoms, atom].sort((a, b) => a.column - b.column);
        const key = JSON.stringify(parts.map((part) => part.sql));
        if (seen.has(key)) continue;
        seen.add(key);
        const bits = parent.bits.map((word, i) => word & atom.bits[i]);
        const quality = score(bits);
        if (quality > 0 && !bits.every((word, i) => word === parent.bits[i]))
          layer.push({ atoms: parts, bits, score: quality });
      }
    }
  }
  return ruleKinds.flatMap((kind) =>
    best(
      finalists.filter((rule) => category(rule.atoms) === kind),
      6
    ).map(({ atoms }) => ({
      sql: atoms.map((atom) => atom.sql).join(" AND "),
      qualified: atoms.map((atom) => "observation." + atom.sql).join(" AND "),
      kind,
      length: atoms.length,
    }))
  );
}

function best(rules: Rule[], limit: number) {
  const quality = (rule: Rule) => rule.score - rule.atoms.length * clauseCost;
  const sqlLength = (rule: Rule) => rule.atoms.reduce((sum, atom) => sum + atom.sql.length, 0);
  rules.sort((a, b) => quality(b) - quality(a) || a.atoms.length - b.atoms.length || sqlLength(a) - sqlLength(b));
  const result: Rule[] = [];
  for (const rule of rules) {
    if (result.some((r) => r.bits.every((word, i) => word === rule.bits[i]))) continue;
    result.push(rule);
    if (result.length === limit) break;
  }
  return result;
}

export type Candidate = ReturnType<typeof rankRules>[number];
