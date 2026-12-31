import ts from "typescript";
import type { Gap, Location, Options, Query, Source } from "./model.ts";

type Step = { name: string; args: readonly ts.Expression[] };

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
    node = node.expression;
  return node;
}

function chain(call: ts.CallExpression) {
  const steps: Step[] = [];
  let node: ts.Expression = call;
  while (ts.isCallExpression(node)) {
    const target: ts.Expression = unwrap(node.expression);
    if (ts.isPropertyAccessExpression(target)) {
      steps.unshift({ name: target.name.text, args: node.arguments });
      node = unwrap(target.expression);
    } else {
      steps.unshift({ name: target.getText(), args: node.arguments });
      break;
    }
  }
  return steps;
}

function location(node: ts.Node): Location {
  const file = node.getSourceFile();
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
  return { path: file.fileName, line: line + 1, column: character + 1 };
}

function context(node: ts.Node, client: string) {
  let inLoop = false,
    transaction = false,
    scope = 0;
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isIterationStatement(p, false)) inLoop = true;
    if (ts.isFunctionLike(p) && !scope) scope = p.getStart() + 1;
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression)) {
      const name = p.expression.name.text;
      if (["map", "forEach", "flatMap", "reduce"].includes(name)) inLoop = true;
      if (name === "transaction") {
        const callback = p.arguments[0];
        if (
          callback &&
          (ts.isFunctionExpression(callback) || ts.isArrowFunction(callback)) &&
          callback.parameters[0]?.name.getText() === client
        )
          transaction = true;
      }
    }
  }
  return { scope, inLoop, transaction };
}

function lastPart(name: string) {
  return name.slice(name.lastIndexOf(".") + 1);
}

function staticNames(arg?: ts.Expression): string[] {
  if (!arg) return [];
  if (ts.isStringLiteralLike(arg)) return [arg.text];
  if (ts.isArrayLiteralExpression(arg)) return arg.elements.flatMap(staticNames);
  if (ts.isObjectLiteralExpression(arg))
    return arg.properties.flatMap((p) => (p.name ? [p.name.getText().replace(/^['"]|['"]$/g, "")] : []));
  return [];
}

function hasContinuation(call: ts.CallExpression) {
  let node: ts.Node = call;
  while (
    ts.isParenthesizedExpression(node.parent) ||
    ts.isNonNullExpression(node.parent) ||
    ts.isAsExpression(node.parent)
  )
    node = node.parent;
  return (
    ts.isPropertyAccessExpression(node.parent) &&
    node.parent.expression === node &&
    ts.isCallExpression(node.parent.parent)
  );
}

export class SourceReader {
  readonly queries: Query[] = [];
  readonly migrations: (Location & { table: string })[] = [];
  readonly gaps: Gap[] = [];
  private readonly builders = new Map<ts.Node, Map<string, Step[]>>();
  private readonly unused = new Map<Step[], Location>();
  private readonly definitions = new Set<ts.CallExpression>();
  private readonly bindings: ReadonlyMap<string, string>;
  private readonly clients: Set<string>;
  private readonly factories = new Set(["knex"]);
  private readonly constants = new Map<ts.Node, Map<string, string>>();

  constructor(options: Options) {
    this.bindings = options.bindings ?? new Map();
    this.clients = new Set(["db", "knex", "trx", ...(options.clients ?? [])]);
  }

  read(input: Source) {
    const file = ts.createSourceFile(input.path, input.source, ts.ScriptTarget.Latest, true);
    const errors = (file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (errors.length) {
      for (const error of errors) {
        const { line, character } = file.getLineAndCharacterOfPosition(error.start ?? 0);
        this.gaps.push({
          path: input.path,
          line: line + 1,
          column: character + 1,
          reason: `Syntax error TS${error.code}`,
        });
      }
      return;
    }
    this.walk(file, (node) => this.register(node));
    this.walk(file, (node) => this.findBuilder(node));
    this.walk(file, (node) => {
      if (ts.isCallExpression(node) && !this.definitions.has(node) && !hasContinuation(node)) this.inspect(node);
    });
    for (const at of this.unused.values()) this.gaps.push({ ...at, reason: "Unresolved builder usage" });
  }

  private walk(node: ts.Node, visit: (n: ts.Node) => void) {
    visit(node);
    ts.forEachChild(node, (child) => this.walk(child, visit));
  }

  private register(node: ts.Node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "knex"
    ) {
      const clause = node.importClause;
      if (clause?.name) this.factories.add(clause.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const item of clause.namedBindings.elements)
          if ((item.propertyName ?? item.name).text === "knex") this.factories.add(item.name.text);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "transaction"
    ) {
      const callback = node.arguments[0];
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters[0])
        this.clients.add(callback.parameters[0].name.getText());
    }
    if (!ts.isVariableDeclaration(node) && !ts.isPropertyDeclaration(node) && !ts.isParameter(node)) return;
    const name = node.name.getText();
    if (node.type && /\bKnex\b/.test(node.type.getText())) this.clients.add(name);
    if (!node.initializer) return;
    const init = unwrap(node.initializer);
    if (ts.isStringLiteralLike(init)) {
      let scope: ts.Node = node.parent;
      while (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isClassLike(scope)) scope = scope.parent;
      const values = this.constants.get(scope) ?? new Map();
      values.set(ts.isPropertyDeclaration(node) ? `this.${name}` : name, init.text);
      this.constants.set(scope, values);
    }
    if (ts.isCallExpression(init)) {
      const target = init.expression.getText();
      if (target === "require" && staticNames(init.arguments[0])[0] === "knex") this.factories.add(name);
      if (this.factories.has(target) || /^require\(['"]knex['"]\)$/.test(target)) this.clients.add(name);
    }
  }

  private literal(arg?: ts.Expression): string | undefined {
    if (!arg) return;
    if (ts.isStringLiteralLike(arg)) return arg.text;
    if (ts.isTemplateExpression(arg)) {
      let text = arg.head.text;
      for (const span of arg.templateSpans) {
        const value = this.literal(span.expression);
        if (value === undefined) return;
        text += value + span.literal.text;
      }
      return text;
    }
    for (let node = arg.parent; node; node = node.parent) {
      const value = this.constants.get(node)?.get(arg.getText());
      if (value) return value;
    }
    return this.bindings.get(arg.getText());
  }

  private findBuilder(node: ts.Node) {
    let name: string, scope: ts.Node, init: ts.Expression | undefined;
    if (
      ts.isMethodDeclaration(node) &&
      node.body?.statements.length === 1 &&
      ts.isReturnStatement(node.body.statements[0])
    ) {
      name = `this.${node.name.getText()}`;
      scope = node.parent;
      init = node.body.statements[0].expression;
    } else if (ts.isVariableDeclaration(node)) {
      name = node.name.getText();
      scope = node.parent;
      while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
      init = node.initializer;
    } else return;
    if (!init || !ts.isCallExpression(init)) return;
    const steps = chain(init);
    if (!this.clients.has(steps[0].name) || !steps[0].args.length || !this.literal(steps[0].args[0])) return;
    if (steps.slice(1).some((s) => !["withSchema", "queryContext"].includes(s.name))) return;
    steps[0].name = "table";
    const bindings = this.builders.get(scope) ?? new Map();
    bindings.set(name, steps);
    this.builders.set(scope, bindings);
    this.definitions.add(init);
    this.unused.set(steps, location(init));
  }

  private resolveBuilder(call: ts.CallExpression, root: string, steps: Step[]) {
    for (let scope = call.parent; scope; scope = scope.parent) {
      const bindings = this.builders.get(scope);
      if (!bindings) continue;
      const method = bindings.get(root);
      if (method && root.startsWith("this.")) {
        this.unused.delete(method);
        return [...method, ...steps.slice(1)];
      }
      const local = bindings.get(root.split(".")[0]);
      if (local) {
        this.unused.delete(local);
        return [...local, ...steps];
      }
    }
  }

  private inspectMigration(call: ts.CallExpression, ddl: Step) {
    const table = this.literal(ddl.args[0]) ?? "(dynamic)";
    if (["dropTable", "dropTableIfExists", "renameTable"].includes(ddl.name))
      this.migrations.push({ ...location(call), table });
    for (const arg of ddl.args) {
      if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
        this.walk(arg, (part) => {
          if (
            ts.isCallExpression(part) &&
            ts.isPropertyAccessExpression(part.expression) &&
            ["dropColumn", "dropColumns", "renameColumn", "dropPrimary", "dropUnique", "dropIndex"].includes(
              part.expression.name.text,
            )
          )
            this.migrations.push({ ...location(part), table });
        });
    }
  }

  private inspect(call: ts.CallExpression) {
    let steps = chain(call);
    const root = call.getText().split(/[<(]/)[0].trim();
    const builder = this.resolveBuilder(call, root, steps);
    let client = steps[0].name;
    if (builder) steps = builder;
    else if (!this.clients.has(client)) {
      const parts = root.split(".");
      client = parts.at(parts.at(-2) === "schema" ? -3 : -2) ?? "";
      if (!this.clients.has(client)) return;
    } else {
      if (steps[0].args[0] && ts.isObjectLiteralExpression(steps[0].args[0]) && this.factories.has(client)) return;
      steps[0].name = "table";
    }
    if (root.includes(".schema.")) {
      this.inspectMigration(call, steps[0]);
      return;
    }
    this.inspectQuery(call, steps, client);
  }

  private inspectQuery(call: ts.CallExpression, steps: Step[], client: string) {
    const at = location(call);
    const gap = (reason: string) => this.gaps.push({ ...at, reason });
    const tableStep = steps.find((s) => ["from", "table", "into"].includes(s.name));
    if (!tableStep) {
      if (steps.some((s) => s.name === "raw")) gap("Raw expression");
      else if (steps.some((s) => ["select", "where", "insert", "update", "delete"].includes(s.name)))
        gap("Unresolved builder");
      return;
    }
    const tableName = this.literal(tableStep.args[0]);
    if (!tableName) {
      gap("Dynamic table");
      return;
    }
    const [name, alias] = tableName.replace(/[[\]"]/g, "").split(/\s+(?:as\s+)?/i);
    const schemaStep = steps.find((s) => s.name === "withSchema");
    const schema = this.literal(schemaStep?.args[0]);
    if (schemaStep && !schema) gap("Dynamic schema");
    const table = schema ? `${schema}.${name}` : name;
    const methods = steps.map((s) => s.name);
    if (methods.some((m) => /raw$/i.test(m))) gap("Raw expression");
    const operation =
      methods.find((n) => ["insert", "update", "delete", "del", "increment", "decrement", "truncate"].includes(n)) ??
      "select";
    const { projections, writes, columns, joins, lookups, wildcard, filtered } = this.describe(steps, name, alias, gap);
    const ctx = context(call, client);
    const incomplete =
      ts.isVariableDeclaration(call.parent) &&
      operation === "select" &&
      !methods.some((n) => ["first", "then", "limit", "stream"].includes(n));
    if (incomplete) gap("Stored builder may be extended elsewhere");
    const firstColumn = (method: string) => staticNames(steps.find((s) => s.name === method)?.args[0])[0];
    this.queries.push({
      ...at,
      ...ctx,
      dynamicSchema: Boolean(schemaStep && !schema),
      projections: [...projections],
      writes: [...writes],
      lookups,
      methods,
      incomplete,
      distinct: firstColumn("distinctOn"),
      order: firstColumn("orderBy"),
      table,
      columns: [...columns],
      joins,
      operation,
      filtered,
      wildcard,
      transaction: ctx.transaction || client === "trx" || methods.includes("transacting"),
      bounded: methods.some((n) =>
        ["first", "limit", "count", "countDistinct", "min", "max", "sum", "avg", "exists", "stream"].includes(n),
      ),
    });
  }

  private describe(steps: Step[], name: string, alias: string | undefined, gap: (reason: string) => void) {
    const projections = new Set<string>();
    const writes = new Set<string>();
    const columns = new Set<string>();
    const joins: string[] = [];
    const lookups: Query["lookups"] = [];
    let wildcard = false,
      filtered = false;
    for (const { name: method, args } of steps) {
      const where = /^(and|or)?where/i.test(method);
      if (where) filtered = true;
      if (["update", "insert"].includes(method) && args[0] && ts.isObjectLiteralExpression(args[0]))
        for (const key of staticNames(args[0])) writes.add(key);
      if (/raw$/i.test(method)) continue;
      if (where || method === "orderBy") {
        const keys = staticNames(args[0]).map((k) => k.replace(/[[\]"]/g, ""));
        if (!keys.length) gap("Dynamic predicate or sort");
        for (const key of keys) {
          if (!key.includes(".") || key.startsWith(`${alias ?? name}.`) || key.startsWith(`${name}.`))
            columns.add(lastPart(key));
        }
      }
      if (/join$/i.test(method)) {
        const joined = this.literal(args[0]);
        if (joined) {
          const [other, as] = joined.split(/\s+(?:as\s+)?/i);
          joins.push(other);
          for (const key of args.slice(1).flatMap(staticNames)) {
            if (key.startsWith(`${as ?? other}.`)) lookups.push({ table: other, column: lastPart(key) });
          }
        } else gap("Dynamic join");
      }
      if (["select", "column", "columns", "first"].includes(method))
        for (const arg of args) {
          if (!ts.isStringLiteralLike(arg) && !ts.isArrayLiteralExpression(arg)) continue;
          for (const item of staticNames(arg)) {
            const key = item.split(/\s+as\s+/i)[0];
            if (lastPart(key) === "*") wildcard = true;
            else if (/^[\w.]+$/.test(key) && (!key.includes(".") || key.startsWith(`${alias ?? name}.`)))
              projections.add(lastPart(key));
          }
        }
    }
    return { projections, writes, columns, joins, lookups, wildcard, filtered };
  }
}
