import type { Finding, Index, Query, Schema } from "./model.ts";
import { issue } from "./model.ts";

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === "string" && x.length > 0);
}

function validateIndex(index: Index) {
  return typeof index?.name === "string" && names(index.columns) && index.columns.length > 0;
}

export class Catalog {
  private readonly schema: Schema;

  constructor(schema: Schema) {
    if (!schema?.tables || typeof schema.tables !== "object" || Array.isArray(schema.tables))
      throw Error("Expected schema.tables");
    for (const [name, table] of Object.entries(schema.tables)) {
      if (!names(table?.columns) || !Array.isArray(table.indexes) || !table.indexes.every(validateIndex))
        throw Error(`Invalid catalog for ${name}`);
    }
    this.schema = schema;
  }

  overlaps() {
    const results: Finding[] = [];
    for (const [table, entry] of Object.entries(this.schema.tables)) {
      for (const [position, index] of entry.indexes.entries()) {
        if (index.unique || index.partial) continue;
        const covering = entry.indexes.find(
          (other, i) =>
            !other.partial &&
            i !== position &&
            (other.columns.length > index.columns.length || i < position || other.unique) &&
            index.columns.every((c, j) => other.columns[j] === c),
        );
        if (covering)
          results.push(
            issue(
              { path: "<schema>", line: 1, column: 1 },
              table,
              "redundant-index",
              index.name +
                " overlaps " +
                covering.name +
                ". Check constraints, filters, included columns and usage before changing it.",
            ),
          );
      }
    }
    return results;
  }

  review(q: Query) {
    const results: Finding[] = [];
    const check = (table: string, keys: string[]) => {
      if (!Object.hasOwn(this.schema.tables, table)) {
        results.push(issue(q, table, "unknown-table", "Verify catalog scope and migration history."));
        return;
      }
      const entry = this.schema.tables[table];
      const checked = table === q.table ? [...keys, ...q.writes, ...q.projections] : keys;
      const missing = checked.filter((k) => !entry.columns.includes(k));
      if (missing.length) {
        results.push(
          issue(q, table, "unknown-column", `Check column names against the deployed schema: ${missing.join(", ")}`),
        );
        return;
      }
      if (!keys.length) return;
      const indexes = entry.indexes.filter((index) => !index.partial && keys.includes(index.columns[0]));
      if (indexes.some((index) => keys.every((key) => index.columns.slice(0, keys.length).includes(key)))) return;
      if (indexes.length) {
        results.push(
          issue(
            q,
            table,
            "partial-index-coverage",
            `Some keys have index coverage. Check the combined predicate and sort plan for ${keys.join(", ")}.`,
          ),
        );
        return;
      }
      results.push(
        issue(
          q,
          table,
          "missing-index",
          `No leading index key matches ${keys.join(", ")}. Check selectivity and the execution plan.`,
        ),
      );
    };
    check(q.table, q.columns);
    for (const lookup of q.lookups) check(lookup.table, [lookup.column]);
    return results;
  }
}
