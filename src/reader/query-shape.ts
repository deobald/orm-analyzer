import ts from "typescript";
import type { QuerySite } from "../query-site.ts";
import type { FileSymbols } from "./file-symbols.ts";
import { type ChainStep, lastSegment, staticNames } from "./syntax.ts";

/** The main table of a query as written, e.g. `items as i`: its name and optional alias. */
export type TableReference = { name: string; alias?: string };

/** What the steps of a chain read and write, by column name. */
export type QueryShape = Pick<
  QuerySite,
  "projections" | "writes" | "columns" | "joins" | "lookups" | "wildcard" | "filtered"
>;

const WHERE = /^(and|or)?where/i;
const RAW = /raw$/i;
const JOIN = /join$/i;
const SIMPLE_COLUMN = /^[\w.]+$/;
const PROJECTING_METHODS = ["select", "column", "columns", "first"];
const WRITING_METHODS = ["update", "insert"];

/** Splits `name as alias` or `name alias`. SQL Server brackets and double quotes are removed first. */
export function parseTableReference(text: string): TableReference {
  const [name, alias] = text.replace(/[[\]"]/g, "").split(/\s+(?:as\s+)?/i);
  return { name, alias };
}

/**
 * Reads the column names a chain uses. Raw fragments are skipped entirely, so their contents never appear in
 * the report. `reportGap` is called for predicates, sorts and joins that cannot be read statically.
 */
export function describeShape(
  steps: readonly ChainStep[],
  table: TableReference,
  symbols: FileSymbols,
  reportGap: (reason: string) => void,
): QueryShape {
  const projections = new Set<string>();
  const writes = new Set<string>();
  const columns = new Set<string>();
  const joins: string[] = [];
  const lookups: QuerySite["lookups"] = [];
  let wildcard = false;
  let filtered = false;
  const ownPrefix = `${table.alias ?? table.name}.`;

  for (const { name: method, args } of steps) {
    const isWhere = WHERE.test(method);
    if (isWhere) filtered = true;
    if (WRITING_METHODS.includes(method) && args[0] && ts.isObjectLiteralExpression(args[0]))
      for (const key of staticNames(args[0])) writes.add(key);
    if (RAW.test(method)) continue;

    if (isWhere || method === "orderBy") {
      const keys = staticNames(args[0]).map((key) => key.replace(/[[\]"]/g, ""));
      if (!keys.length) reportGap("Dynamic predicate or sort");
      for (const key of keys) {
        if (!key.includes(".") || key.startsWith(ownPrefix) || key.startsWith(`${table.name}.`))
          columns.add(lastSegment(key));
      }
    }

    if (JOIN.test(method)) {
      const joined = symbols.literal(args[0]);
      if (!joined) {
        reportGap("Dynamic join");
      } else {
        const [other, alias] = joined.split(/\s+(?:as\s+)?/i);
        joins.push(other);
        for (const key of args.slice(1).flatMap(staticNames)) {
          if (key.startsWith(`${alias ?? other}.`)) lookups.push({ table: other, column: lastSegment(key) });
        }
      }
    }

    if (PROJECTING_METHODS.includes(method)) {
      for (const argument of args) {
        if (!ts.isStringLiteralLike(argument) && !ts.isArrayLiteralExpression(argument)) continue;
        for (const item of staticNames(argument)) {
          const column = item.split(/\s+as\s+/i)[0];
          if (lastSegment(column) === "*") wildcard = true;
          else if (SIMPLE_COLUMN.test(column) && (!column.includes(".") || column.startsWith(ownPrefix)))
            projections.add(lastSegment(column));
        }
      }
    }
  }
  return {
    projections: [...projections],
    writes: [...writes],
    columns: [...columns],
    joins,
    lookups,
    wildcard,
    filtered,
  };
}
