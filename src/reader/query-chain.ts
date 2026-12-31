import ts from "typescript";
import type { SourceLocation } from "../findings.ts";
import type { QuerySite } from "../query-site.ts";
import type { FileSymbols } from "./file-symbols.ts";
import { isRaw, QueryShape, TableReference } from "./query-shape.ts";
import { type ChainStep, staticNames } from "./syntax.ts";

const TABLE_METHODS = ["from", "table", "into"];
const QUERY_METHODS = ["select", "where", "insert", "update", "delete"];
const WRITE_OPERATIONS = ["insert", "update", "delete", "del", "increment", "decrement", "truncate"];
const TERMINAL_METHODS = ["first", "then", "limit", "stream"];
const BOUNDING_METHODS = ["first", "limit", "count", "countDistinct", "min", "max", "sum", "avg", "exists", "stream"];

type QueryContext = SourceLocation & Pick<QuerySite, "scope" | "inLoop" | "transaction">;
type ResolvedTable = { reference: TableReference; name: string; dynamicSchema: boolean };
type ReportGap = (reason: string) => void;

/** Interprets one expanded Knex chain, including calls inherited from a reusable builder. */
export class QueryChain {
  private readonly steps: readonly ChainStep[];
  private readonly symbols: FileSymbols;
  private readonly methods: string[];
  private readonly operation: string;

  constructor(steps: readonly ChainStep[], symbols: FileSymbols) {
    this.steps = steps;
    this.symbols = symbols;
    this.methods = steps.map((step) => step.name);
    this.operation = this.methods.find((method) => WRITE_OPERATIONS.includes(method)) ?? "select";
  }

  read(call: ts.CallExpression, context: QueryContext, reportGap: ReportGap): QuerySite | undefined {
    const table = this.resolveTable(reportGap);
    if (!table) return;
    if (this.methods.some(isRaw)) reportGap("Raw expression");

    const shape = new QueryShape(table.reference, this.symbols, reportGap);
    for (const step of this.steps) shape.read(step);
    const incomplete = this.mayBeExtended(call);
    if (incomplete) reportGap("Stored builder may be extended elsewhere");
    return this.site(context, table, shape, incomplete);
  }

  private resolveTable(reportGap: ReportGap): ResolvedTable | undefined {
    const step = this.steps.find((step) => TABLE_METHODS.includes(step.name));
    if (!step) {
      if (this.methods.includes("raw")) reportGap("Raw expression");
      else if (this.callsAny(QUERY_METHODS)) reportGap("Unresolved builder");
      return;
    }
    const text = this.symbols.literal(step.args[0]);
    if (!text) {
      reportGap("Dynamic table");
      return;
    }
    const reference = TableReference.main(text);
    const schemaStep = this.steps.find((step) => step.name === "withSchema");
    const schema = this.symbols.literal(schemaStep?.args[0]);
    const dynamicSchema = Boolean(schemaStep && !schema);
    if (dynamicSchema) reportGap("Dynamic schema");
    return { reference, name: schema ? `${schema}.${reference.name}` : reference.name, dynamicSchema };
  }

  private mayBeExtended(call: ts.CallExpression) {
    return ts.isVariableDeclaration(call.parent) && this.operation === "select" && !this.callsAny(TERMINAL_METHODS);
  }

  private callsAny(names: readonly string[]) {
    return this.methods.some((method) => names.includes(method));
  }

  private firstColumnOf(method: string) {
    return staticNames(this.steps.find((step) => step.name === method)?.args[0])[0];
  }

  /** Property order is the published JSON order. */
  private site(context: QueryContext, table: ResolvedTable, shape: QueryShape, incomplete: boolean): QuerySite {
    return {
      ...context,
      transaction: context.transaction || this.methods.includes("transacting"),
      dynamicSchema: table.dynamicSchema,
      projections: [...shape.projections],
      writes: [...shape.writes],
      lookups: shape.lookups,
      methods: this.methods,
      incomplete,
      distinct: this.firstColumnOf("distinctOn"),
      order: this.firstColumnOf("orderBy"),
      table: table.name,
      columns: [...shape.columns],
      joins: shape.joins,
      operation: this.operation,
      filtered: shape.filtered,
      wildcard: shape.wildcard,
      bounded: this.callsAny(BOUNDING_METHODS),
    };
  }
}
