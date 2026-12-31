import ts from "typescript";
import { staticNames, transactionCallbackClient, unwrapExpression } from "./syntax.ts";

const DEFAULT_CLIENTS = ["db", "knex", "trx"];
const KNEX_TYPE = /\bKnex\b/;
const KNEX_REQUIRE = /^require\(['"]knex['"]\)$/;

/**
 * What one file says about its Knex usage: which names are Knex factories (`import knex from "knex"`), which are
 * clients (`const db = knex(config)`, `db: Knex`, transaction callback parameters), and which identifiers hold
 * string constants that can stand in for table and schema names.
 *
 * Everything is collected in a first pass over the file, so a client declared below its use is still recognized.
 */
export class FileSymbols {
  private readonly clients: Set<string>;
  private readonly factories = new Set(["knex"]);
  /** String constants by the block, file or class that declares them. Class fields are named `this.field`. */
  private readonly constants = new Map<ts.Node, Map<string, string>>();
  /** Identifiers bound with `--bind` for values only known at runtime. */
  private readonly bindings: ReadonlyMap<string, string>;

  constructor(extraClients: readonly string[], bindings: ReadonlyMap<string, string>) {
    this.clients = new Set([...DEFAULT_CLIENTS, ...extraClients]);
    this.bindings = bindings;
  }

  isClient(name: string) {
    return this.clients.has(name);
  }

  isFactory(name: string) {
    return this.factories.has(name);
  }

  register(node: ts.Node) {
    if (ts.isImportDeclaration(node)) this.registerImport(node);
    const transactionClient = transactionCallbackClient(node);
    if (transactionClient) this.clients.add(transactionClient);
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node))
      this.registerDeclaration(node);
  }

  /**
   * The static text of an expression: a string, a template whose parts are all static, a string constant in an
   * enclosing scope, or a `--bind` value. Undefined when the value is only known at runtime.
   */
  literal(expression?: ts.Expression): string | undefined {
    if (!expression) return undefined;
    if (ts.isStringLiteralLike(expression)) return expression.text;
    if (ts.isTemplateExpression(expression)) return this.templateLiteral(expression);
    return this.constantInScope(expression) ?? this.bindings.get(expression.getText());
  }

  private registerImport(node: ts.ImportDeclaration) {
    if (!ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "knex") return;
    const clause = node.importClause;
    if (clause?.name) this.factories.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements)
        if ((element.propertyName ?? element.name).text === "knex") this.factories.add(element.name.text);
    }
  }

  private registerDeclaration(node: ts.VariableDeclaration | ts.PropertyDeclaration | ts.ParameterDeclaration) {
    const name = node.name.getText();
    if (node.type && KNEX_TYPE.test(node.type.getText())) this.clients.add(name);
    if (!node.initializer) return;
    const initializer = unwrapExpression(node.initializer);
    if (ts.isStringLiteralLike(initializer)) this.registerConstant(node, name, initializer.text);
    if (ts.isCallExpression(initializer)) this.registerClientCreation(name, initializer);
  }

  private registerConstant(node: ts.Node, name: string, value: string) {
    const scope = enclosingDeclarationScope(node);
    const values = this.constants.get(scope) ?? new Map<string, string>();
    values.set(ts.isPropertyDeclaration(node) ? `this.${name}` : name, value);
    this.constants.set(scope, values);
  }

  /** `const knex = require("knex")` declares a factory; `const db = knex(config)` declares a client. */
  private registerClientCreation(name: string, call: ts.CallExpression) {
    const callee = call.expression.getText();
    if (callee === "require" && staticNames(call.arguments[0])[0] === "knex") this.factories.add(name);
    if (this.factories.has(callee) || KNEX_REQUIRE.test(callee)) this.clients.add(name);
  }

  private templateLiteral(template: ts.TemplateExpression) {
    let text = template.head.text;
    for (const span of template.templateSpans) {
      const value = this.literal(span.expression);
      if (value === undefined) return undefined;
      text += value + span.literal.text;
    }
    return text;
  }

  /** An empty constant is treated as unknown, like a dynamic value. */
  private constantInScope(expression: ts.Expression) {
    const name = expression.getText();
    for (let node = expression.parent; node; node = node.parent) {
      const value = this.constants.get(node)?.get(name);
      if (value) return value;
    }
    return undefined;
  }
}

function enclosingDeclarationScope(node: ts.Node) {
  let scope = node.parent;
  while (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isClassLike(scope)) scope = scope.parent;
  return scope;
}
