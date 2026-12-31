import ts from "typescript";
import type { QuerySite } from "../query-site.ts";
import type { FileSymbols } from "./file-symbols.ts";
import { type ChainStep, lastSegment, staticNames } from "./syntax.ts";

/** A table of a query as written, e.g. `items as i`: its name and optional alias. */
export class TableReference {
  readonly name: string;
  readonly alias?: string;

  /** Main table identifiers are unquoted. Joined table names retain their spelling in the report. */
  static main(text: string) {
    return new TableReference(unquoteIdentifier(text));
  }

  constructor(identifier: string) {
    [this.name, this.alias] = identifier.split(/\s+(?:as\s+)?/i);
  }

  qualifies(column: string) {
    return column.startsWith(`${this.alias ?? this.name}.`);
  }

  includesPredicate(column: string) {
    return !column.includes(".") || this.qualifies(column) || column.startsWith(`${this.name}.`);
  }

  includesProjection(column: string) {
    return /^[\w.]+$/.test(column) && (!column.includes(".") || this.qualifies(column));
  }
}

/**
 * Reads the column names a chain uses. Raw fragments are skipped entirely, so their contents never appear in
 * the report. `gap` is called for predicates, sorts and joins that cannot be read statically.
 */
export class QueryShape {
  private readonly table: TableReference;
  private readonly symbols: FileSymbols;
  private readonly gap: (reason: string) => void;
  readonly projections = new Set<string>();
  readonly writes = new Set<string>();
  readonly columns = new Set<string>();
  readonly joins: string[] = [];
  readonly lookups: QuerySite["lookups"] = [];
  wildcard = false;
  filtered = false;

  constructor(table: TableReference, symbols: FileSymbols, gap: (reason: string) => void) {
    this.table = table;
    this.symbols = symbols;
    this.gap = gap;
  }

  read({ name, args }: ChainStep) {
    const where = /^(and|or)?where/i.test(name);
    if (where) this.filtered = true;
    if (isRaw(name)) return;

    if (name === "update" || name === "insert") this.readWrites(args[0]);
    if (where || name === "orderBy") this.readPredicate(args[0]);
    if (/join$/i.test(name)) this.readJoin(args);
    if (["select", "column", "columns", "first"].includes(name)) this.readProjections(args);
  }

  private readWrites(argument?: ts.Expression) {
    if (!argument || !ts.isObjectLiteralExpression(argument)) return;
    for (const key of staticNames(argument)) this.writes.add(key);
  }

  private readPredicate(argument?: ts.Expression) {
    const keys = staticNames(argument).map(unquoteIdentifier);
    if (!keys.length) this.gap("Dynamic predicate or sort");
    for (const key of keys) {
      if (this.table.includesPredicate(key)) this.columns.add(lastSegment(key));
    }
  }

  private readJoin(args: readonly ts.Expression[]) {
    const joined = this.symbols.literal(args[0]);
    if (!joined) {
      this.gap("Dynamic join");
      return;
    }
    const target = new TableReference(joined);
    this.joins.push(target.name);
    for (const key of args.slice(1).flatMap(staticNames)) {
      if (target.qualifies(key)) this.lookups.push({ table: target.name, column: lastSegment(key) });
    }
  }

  private readProjections(args: readonly ts.Expression[]) {
    for (const argument of args) {
      if (!ts.isStringLiteralLike(argument) && !ts.isArrayLiteralExpression(argument)) continue;
      for (const item of staticNames(argument)) {
        const key = item.split(/\s+as\s+/i)[0];
        if (lastSegment(key) === "*") this.wildcard = true;
        else if (this.table.includesProjection(key)) this.projections.add(lastSegment(key));
      }
    }
  }
}

export function isRaw(method: string) {
  return /raw$/i.test(method);
}

function unquoteIdentifier(name: string) {
  return name.replace(/[[\]"]/g, "");
}
