import ts from "typescript";
import type { SourceLocation } from "../findings.ts";
import type { FileSymbols } from "./file-symbols.ts";
import { type ChainStep, callChain, locationOf } from "./syntax.ts";

/** Calls allowed in a reusable builder besides the table itself. Anything else makes it a query in its own right. */
const BUILDER_SETUP_METHODS = ["withSchema", "queryContext"];

/** A partial query kept for reuse: `const items = db("items")` or `q() { return this.db("items") }`. */
type BuilderDefinition = { steps: readonly ChainStep[]; location: SourceLocation; used: boolean };

/**
 * Reusable builders declared in one file, so that `items.where(...).first()` can be read as a query on `items`.
 * A builder that is never used in a recognized way is reported as a gap, since its queries are invisible.
 */
export class BuilderDefinitions {
  private readonly symbols: FileSymbols;
  /** Builders by the class, block or file that declares them. Class methods are named `this.method`. */
  private readonly byScope = new Map<ts.Node, Map<string, BuilderDefinition>>();
  private readonly definitions: BuilderDefinition[] = [];
  private readonly definitionCalls = new Set<ts.CallExpression>();

  constructor(symbols: FileSymbols) {
    this.symbols = symbols;
  }

  register(node: ts.Node) {
    const declaration = builderDeclaration(node);
    if (!declaration?.initializer || !ts.isCallExpression(declaration.initializer)) return;
    const steps = callChain(declaration.initializer);
    if (!this.isBuilder(steps)) return;

    const definition = { steps: asTableStep(steps), location: locationOf(declaration.initializer), used: false };
    const builders = this.byScope.get(declaration.scope) ?? new Map<string, BuilderDefinition>();
    builders.set(declaration.name, definition);
    this.byScope.set(declaration.scope, builders);
    this.definitions.push(definition);
    this.definitionCalls.add(declaration.initializer);
  }

  /** The call that declares a builder is not itself a query. */
  isDefinition(call: ts.CallExpression) {
    return this.definitionCalls.has(call);
  }

  /** The full chain of a call that starts from a known builder, or undefined if it does not. */
  expand(call: ts.CallExpression, callee: string, steps: readonly ChainStep[]): ChainStep[] | undefined {
    for (let scope = call.parent; scope; scope = scope.parent) {
      const builders = this.byScope.get(scope);
      if (!builders) continue;
      const method = builders.get(callee);
      // `this.q()` is replaced by the method's chain, so its own call step is dropped.
      if (method && callee.startsWith("this.")) return this.use(method, steps.slice(1));
      const variable = builders.get(callee.split(".")[0]);
      if (variable) return this.use(variable, steps);
    }
    return undefined;
  }

  unusedLocations() {
    return this.definitions.filter((definition) => !definition.used).map((definition) => definition.location);
  }

  private use(definition: BuilderDefinition, rest: readonly ChainStep[]) {
    definition.used = true;
    return [...definition.steps, ...rest];
  }

  private isBuilder(steps: ChainStep[]) {
    const [client, ...setup] = steps;
    if (!this.symbols.isClient(client.name) || !client.args.length || !this.symbols.literal(client.args[0]))
      return false;
    return setup.every((step) => BUILDER_SETUP_METHODS.includes(step.name));
  }
}

/** Renames the leading client call, e.g. `db("items")`, to `table("items")`, the step that names the table. */
export function asTableStep(steps: readonly ChainStep[]): ChainStep[] {
  const [client, ...rest] = steps;
  return [{ ...client, name: "table" }, ...rest];
}

/** A method whose body is a single return, or a variable declaration, with the scope its name is visible in. */
function builderDeclaration(node: ts.Node) {
  if (ts.isMethodDeclaration(node)) {
    const statements = node.body?.statements;
    if (statements?.length !== 1 || !ts.isReturnStatement(statements[0])) return undefined;
    return { name: `this.${node.name.getText()}`, scope: node.parent, initializer: statements[0].expression };
  }
  if (ts.isVariableDeclaration(node)) {
    return { name: node.name.getText(), scope: enclosingBlock(node), initializer: node.initializer };
  }
  return undefined;
}

function enclosingBlock(node: ts.Node) {
  let scope = node.parent;
  while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  return scope;
}
