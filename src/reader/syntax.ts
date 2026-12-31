import ts from "typescript";
import type { SourceLocation } from "../findings.ts";

/** One call in a builder chain: `where({ id })` is `{ name: "where", args: [{ id }] }`. */
export type ChainStep = Readonly<{ name: string; args: readonly ts.Expression[] }>;

/** Strips parentheses, `as` casts and non-null assertions, which do not change what an expression refers to. */
export function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current))
    current = current.expression;
  return current;
}

/**
 * The calls of a chain from first to last. `db("items").where(x).first()` gives `db`, `where`, `first`.
 * The first step is named after the callee text when it is not a property access, e.g. `db`.
 */
export function callChain(call: ts.CallExpression): ChainStep[] {
  const steps: ChainStep[] = [];
  let node: ts.Expression = call;
  while (ts.isCallExpression(node)) {
    const callee = unwrapExpression(node.expression);
    if (!ts.isPropertyAccessExpression(callee)) {
      steps.unshift({ name: callee.getText(), args: node.arguments });
      break;
    }
    steps.unshift({ name: callee.name.text, args: node.arguments });
    node = unwrapExpression(callee.expression);
  }
  return steps;
}

/** The callee as written, without type arguments or call arguments: `this.db<Row>(t).first()` gives `this.db`. */
export function calleeText(call: ts.CallExpression) {
  return call.getText().split(/[<(]/)[0].trim();
}

/** True when another method is called on this call's result, so it is not the end of its chain. */
export function isContinued(call: ts.CallExpression) {
  let node: ts.Node = call;
  while (
    ts.isParenthesizedExpression(node.parent) ||
    ts.isNonNullExpression(node.parent) ||
    ts.isAsExpression(node.parent)
  )
    node = node.parent;
  const parent = node.parent;
  return ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent);
}

export function locationOf(node: ts.Node): SourceLocation {
  const file = node.getSourceFile();
  return locationAt(file, node.getStart());
}

export function locationAt(file: ts.SourceFile, position: number): SourceLocation {
  const { line, character } = file.getLineAndCharacterOfPosition(position);
  return { path: file.fileName, line: line + 1, column: character + 1 };
}

/**
 * Column or table names written literally: a string, the strings of an array, or the keys of an object.
 * Anything computed yields no names.
 */
export function staticNames(argument?: ts.Expression): string[] {
  if (!argument) return [];
  if (ts.isStringLiteralLike(argument)) return [argument.text];
  if (ts.isArrayLiteralExpression(argument)) return argument.elements.flatMap(staticNames);
  if (ts.isObjectLiteralExpression(argument))
    return argument.properties.flatMap((property) => (property.name ? [withoutQuotes(property.name.getText())] : []));
  return [];
}

function withoutQuotes(text: string) {
  return text.replace(/^['"]|['"]$/g, "");
}

export function isInlineFunction(node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression {
  return node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/** The parameter name of a `transaction(trx => ...)` callback, which becomes a client inside it. */
export function transactionCallbackClient(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  if (node.expression.name.text !== "transaction") return undefined;
  const callback = node.arguments[0];
  return isInlineFunction(callback) ? callback.parameters[0]?.name.getText() : undefined;
}

/** The last segment of a dotted name: `orders.id` gives `id`. */
export function lastSegment(name: string) {
  return name.slice(name.lastIndexOf(".") + 1);
}

export function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
