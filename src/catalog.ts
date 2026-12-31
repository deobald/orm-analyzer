import { type Finding, findingAt, type SourceLocation } from "./findings.ts";
import type { QuerySite } from "./query-site.ts";

/**
 * An index in key order. `partial` marks a filtered index, which cannot serve general lookups. Primary and
 * unique keys belong here too, with `unique: true`.
 */
export type Index = { name: string; columns: string[]; unique?: boolean; partial?: boolean };

/** A reviewed schema snapshot. Table names must match the spelling used in source, including schema qualifiers. */
export type Schema = { tables: Record<string, { columns: string[]; indexes: Index[] }> };

type Table = Schema["tables"][string];

const SCHEMA_LOCATION: SourceLocation = { path: "<schema>", line: 1, column: 1 };

/**
 * Checks queries against a schema snapshot: unknown tables and columns, and whether lookups have a usable
 * leading index key. Findings are candidates for measurement, not proof of a missing index.
 */
export class Catalog {
  private readonly schema: Schema;

  constructor(schema: Schema) {
    if (!schema?.tables || typeof schema.tables !== "object" || Array.isArray(schema.tables))
      throw Error("Expected schema.tables");
    for (const [name, table] of Object.entries(schema.tables)) {
      if (!isTable(table)) throw Error(`Invalid catalog for ${name}`);
    }
    this.schema = schema;
  }

  /**
   * A non-unique, unfiltered index whose columns are a leading prefix of another usable index. Of two identical
   * indexes, the later one is reported.
   */
  redundantIndexes(): Finding[] {
    return Object.entries(this.schema.tables).flatMap(([name, table]) =>
      table.indexes.flatMap((index, position) => {
        if (index.unique || index.partial) return [];
        const covering = coveringIndex(table.indexes, index, position);
        if (!covering) return [];
        const message = `${index.name} overlaps ${covering.name}. Check constraints, filters, included columns and usage before changing it.`;
        return [findingAt(SCHEMA_LOCATION, name, "redundant-index", message)];
      }),
    );
  }

  /** The main table is checked with all its columns; each joined table with its join column. */
  reviewQuery(query: QuerySite): Finding[] {
    const mainTable = this.reviewTableAccess(query, query.table, query.columns);
    const joinedTables = query.lookups.map((lookup) => this.reviewTableAccess(query, lookup.table, [lookup.column]));
    return [mainTable, ...joinedTables].filter((finding) => finding !== undefined);
  }

  private reviewTableAccess(query: QuerySite, tableName: string, keys: string[]): Finding | undefined {
    if (!Object.hasOwn(this.schema.tables, tableName))
      return findingAt(query, tableName, "unknown-table", "Verify catalog scope and migration history.");
    const table = this.schema.tables[tableName];

    const referenced = tableName === query.table ? [...keys, ...query.writes, ...query.projections] : keys;
    const missing = referenced.filter((column) => !table.columns.includes(column));
    if (missing.length) {
      const message = `Check column names against the deployed schema: ${missing.join(", ")}`;
      return findingAt(query, tableName, "unknown-column", message);
    }
    return this.reviewIndexCoverage(query, tableName, table, keys);
  }

  /** An index covers the lookup when its leading columns include every key, in any order. */
  private reviewIndexCoverage(query: QuerySite, tableName: string, table: Table, keys: string[]) {
    if (!keys.length) return undefined;
    const candidates = table.indexes.filter((index) => !index.partial && keys.includes(index.columns[0]));
    const covered = candidates.some((index) => keys.every((key) => index.columns.slice(0, keys.length).includes(key)));
    if (covered) return undefined;
    const keyList = keys.join(", ");
    if (candidates.length) {
      const message = `Some keys have index coverage. Check the combined predicate and sort plan for ${keyList}.`;
      return findingAt(query, tableName, "partial-index-coverage", message);
    }
    const message = `No leading index key matches ${keyList}. Check selectivity and the execution plan.`;
    return findingAt(query, tableName, "missing-index", message);
  }
}

/** An index makes another redundant if it is longer, earlier in the list, or unique, and starts with its columns. */
function coveringIndex(indexes: Index[], index: Index, position: number) {
  return indexes.find(
    (other, otherPosition) =>
      !other.partial &&
      otherPosition !== position &&
      (other.columns.length > index.columns.length || otherPosition < position || other.unique) &&
      index.columns.every((column, offset) => other.columns[offset] === column),
  );
}

function isTable(table: Table) {
  return isNameList(table?.columns) && Array.isArray(table.indexes) && table.indexes.every(isIndex);
}

function isIndex(index: Index) {
  return typeof index?.name === "string" && isNameList(index.columns) && index.columns.length > 0;
}

function isNameList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string" && name.length > 0);
}
