import type { SourceLocation } from "./findings.ts";

export type Dialect = "postgres" | "mysql" | "mssql";

/** A file to analyze. `path` appears in every location reported for it. */
export type Source = { path: string; source: string };

/**
 * A Knex call chain recognized in source, and the shape of the query it builds. This is part of the published
 * JSON report (schema version 1), so fields may be added but not renamed or removed.
 *
 * Literal values in predicates are never recorded, only column names.
 */
export type QuerySite = SourceLocation & {
  /** Start offset of the enclosing function, plus one; 0 at the top level. Groups writes by function. */
  scope: number;
  /** Inside a loop or a collection callback such as `map`, a likely source of N+1 queries. */
  inLoop: boolean;
  /** Bound to a transaction: run on `trx`, inside a callback using the transaction client, or with `transacting`. */
  transaction: boolean;
  /** The schema came from an expression that could not be resolved, so catalog checks are skipped. */
  dynamicSchema: boolean;
  /** Columns named in select-like calls. */
  projections: string[];
  /** Columns named in insert or update objects. */
  writes: string[];
  /** Joined tables and the columns they are joined on. */
  lookups: { table: string; column: string }[];
  /** Every method of the chain in order, with the leading client call named `table`. */
  methods: string[];
  /** A select stored in a variable without a terminal call; it may be extended elsewhere. */
  incomplete: boolean;
  /** The first DISTINCT ON column. */
  distinct?: string;
  /** The first ORDER BY column. */
  order?: string;
  /** The table, qualified with its schema when one is known. */
  table: string;
  /** Columns of the main table used in predicates and sorts. */
  columns: string[];
  joins: string[];
  /** `select`, or the first write method of the chain, e.g. `insert`, `update` or `del`. */
  operation: string;
  /** Has at least one where clause. */
  filtered: boolean;
  /** Selects `*` or `table.*`. */
  wildcard: boolean;
  /** Limits its result rows, e.g. with `first`, `limit`, an aggregate or a stream. */
  bounded: boolean;
};

/** A schema operation that can lose data or break deployed readers, e.g. dropping or renaming a column. */
export type MigrationStep = SourceLocation & { table: string };
