import ts from "typescript";
import { type Gap, gapAt } from "../findings.ts";
import type { MigrationStep, QuerySite, Source } from "../query-site.ts";
import { asTableStep, BuilderDefinitions } from "./builder-definitions.ts";
import { FileSymbols } from "./file-symbols.ts";
import { describeShape, parseTableReference } from "./query-shape.ts";
import {
  type ChainStep,
  callChain,
  calleeText,
  isContinued,
  isInlineFunction,
  locationAt,
  locationOf,
  staticNames,
  walk,
} from "./syntax.ts";

export type ReaderOptions = { clients?: readonly string[]; bindings?: ReadonlyMap<string, string> };

/** Everything recognized in one file. Gaps mark the places the reader could not follow. */
export type FileAnalysis = { queries: QuerySite[]; migrations: MigrationStep[]; gaps: Gap[] };

const TABLE_METHODS = ["from", "table", "into"];
const QUERY_METHODS = ["select", "where", "insert", "update", "delete"];
const WRITE_OPERATIONS = ["insert", "update", "delete", "del", "increment", "decrement", "truncate"];
const TERMINAL_METHODS = ["first", "then", "limit", "stream"];
const BOUNDING_METHODS = ["first", "limit", "count", "countDistinct", "min", "max", "sum", "avg", "exists", "stream"];
const COLLECTION_CALLBACKS = ["map", "forEach", "flatMap", "reduce"];
const DESTRUCTIVE_TABLE_OPERATIONS = ["dropTable", "dropTableIfExists", "renameTable"];
const DESTRUCTIVE_COLUMN_OPERATIONS = [
  "dropColumn",
  "dropColumns",
  "renameColumn",
  "dropPrimary",
  "dropUnique",
  "dropIndex",
];

/** Reads one file's syntax tree, without type checking. Symbols never carry over from one file to another. */
export function readSourceFile(input: Source, options: ReaderOptions): FileAnalysis {
  return new SourceFileReader(options).read(input);
}

class SourceFileReader {
  private readonly symbols: FileSymbols;
  private readonly builders: BuilderDefinitions;
  private readonly queries: QuerySite[] = [];
  private readonly migrations: MigrationStep[] = [];
  private readonly gaps: Gap[] = [];

  constructor(options: ReaderOptions) {
    this.symbols = new FileSymbols(options.clients ?? [], options.bindings ?? new Map());
    this.builders = new BuilderDefinitions(this.symbols);
  }

  /** Three passes: collect symbols, then builder definitions, then read every chain that ends a statement. */
  read(input: Source): FileAnalysis {
    const file = ts.createSourceFile(input.path, input.source, ts.ScriptTarget.Latest, true);
    const syntaxErrors = (file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (syntaxErrors.length) {
      const gaps = syntaxErrors.map((error) =>
        gapAt(locationAt(file, error.start ?? 0), `Syntax error TS${error.code}`),
      );
      return { queries: [], migrations: [], gaps };
    }
    walk(file, (node) => this.symbols.register(node));
    walk(file, (node) => this.builders.register(node));
    walk(file, (node) => {
      if (ts.isCallExpression(node) && !this.builders.isDefinition(node) && !isContinued(node)) this.inspect(node);
    });
    for (const location of this.builders.unusedLocations()) this.gaps.push(gapAt(location, "Unresolved builder usage"));
    return { queries: this.queries, migrations: this.migrations, gaps: this.gaps };
  }

  private inspect(call: ts.CallExpression) {
    const callee = calleeText(call);
    const chain = this.resolveKnexChain(call, callee);
    if (!chain) return;
    if (callee.includes(".schema.")) this.inspectMigration(call, chain.steps[0]);
    else this.inspectQuery(call, chain.steps, chain.client);
  }

  /**
   * The full chain of a Knex query, and the client name used to match it with a transaction callback.
   * Undefined when the call does not start from a known builder or client.
   */
  private resolveKnexChain(call: ts.CallExpression, callee: string) {
    const steps = callChain(call);
    const first = steps[0];
    const expanded = this.builders.expand(call, callee, steps);
    if (expanded) return { client: first.name, steps: expanded };

    if (this.symbols.isClient(first.name)) {
      // `knex({ client: "pg" })` creates a client; it is not a query.
      if (first.args[0] && ts.isObjectLiteralExpression(first.args[0]) && this.symbols.isFactory(first.name))
        return undefined;
      return { client: first.name, steps: asTableStep(steps) };
    }

    const receiver = receiverOf(callee);
    return this.symbols.isClient(receiver) ? { client: receiver, steps } : undefined;
  }

  private inspectMigration(call: ts.CallExpression, operation: ChainStep) {
    const table = this.symbols.literal(operation.args[0]) ?? "(dynamic)";
    if (DESTRUCTIVE_TABLE_OPERATIONS.includes(operation.name)) this.migrations.push({ ...locationOf(call), table });
    for (const callback of operation.args.filter(isInlineFunction)) {
      walk(callback, (node) => {
        if (isCallTo(node, DESTRUCTIVE_COLUMN_OPERATIONS)) this.migrations.push({ ...locationOf(node), table });
      });
    }
  }

  private inspectQuery(call: ts.CallExpression, steps: ChainStep[], client: string) {
    const at = locationOf(call);
    const reportGap = (reason: string) => this.gaps.push(gapAt(at, reason));

    const tableStep = steps.find((step) => TABLE_METHODS.includes(step.name));
    if (!tableStep) return reportUnreadable(steps, reportGap);
    const tableText = this.symbols.literal(tableStep.args[0]);
    if (!tableText) return reportGap("Dynamic table");

    const table = parseTableReference(tableText);
    const schemaStep = steps.find((step) => step.name === "withSchema");
    const schema = this.symbols.literal(schemaStep?.args[0]);
    const dynamicSchema = Boolean(schemaStep && !schema);
    if (dynamicSchema) reportGap("Dynamic schema");
    const methods = steps.map((step) => step.name);
    if (methods.some((method) => /raw$/i.test(method))) reportGap("Raw expression");

    const operation = methods.find((method) => WRITE_OPERATIONS.includes(method)) ?? "select";
    const shape = describeShape(steps, table, this.symbols, reportGap);
    const context = enclosingContext(call, client);
    const incomplete =
      ts.isVariableDeclaration(call.parent) &&
      operation === "select" &&
      !methods.some((method) => TERMINAL_METHODS.includes(method));
    if (incomplete) reportGap("Stored builder may be extended elsewhere");
    const firstColumnOf = (method: string) => staticNames(steps.find((step) => step.name === method)?.args[0])[0];

    // Property order is the published JSON order.
    this.queries.push({
      ...at,
      scope: context.scope,
      inLoop: context.inLoop,
      transaction: context.transaction || client === "trx" || methods.includes("transacting"),
      dynamicSchema,
      projections: shape.projections,
      writes: shape.writes,
      lookups: shape.lookups,
      methods,
      incomplete,
      distinct: firstColumnOf("distinctOn"),
      order: firstColumnOf("orderBy"),
      table: schema ? `${schema}.${table.name}` : table.name,
      columns: shape.columns,
      joins: shape.joins,
      operation,
      filtered: shape.filtered,
      wildcard: shape.wildcard,
      bounded: methods.some((method) => BOUNDING_METHODS.includes(method)),
    });
  }
}

/** A chain without a table step is either raw SQL or a builder the reader cannot trace. */
function reportUnreadable(steps: ChainStep[], reportGap: (reason: string) => void) {
  if (steps.some((step) => step.name === "raw")) reportGap("Raw expression");
  else if (steps.some((step) => QUERY_METHODS.includes(step.name))) reportGap("Unresolved builder");
}

/**
 * The object a method is called on: `db.raw` gives `db`. For schema calls the receiver of `schema` counts, so
 * `db.schema.alterTable` gives `db`.
 */
function receiverOf(callee: string) {
  const parts = callee.split(".");
  return parts.at(parts.at(-2) === "schema" ? -3 : -2) ?? "";
}

function isCallTo(node: ts.Node, methods: readonly string[]) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    methods.includes(node.expression.name.text)
  );
}

/** Where a query runs: in which function, whether inside a loop, and whether inside a transaction for its client. */
function enclosingContext(node: ts.Node, client: string) {
  let inLoop = false;
  let transaction = false;
  let scope = 0;
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ts.isIterationStatement(ancestor, false)) inLoop = true;
    if (ts.isFunctionLike(ancestor) && !scope) scope = ancestor.getStart() + 1;
    if (isCallTo(ancestor, COLLECTION_CALLBACKS)) inLoop = true;
    if (isTransactionFor(ancestor, client)) transaction = true;
  }
  return { scope, inLoop, transaction };
}

function isTransactionFor(node: ts.Node, client: string) {
  if (!isCallTo(node, ["transaction"])) return false;
  const callback = (node as ts.CallExpression).arguments[0];
  return isInlineFunction(callback) && callback.parameters[0]?.name.getText() === client;
}
