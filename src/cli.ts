#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { analyze } from "./analyze.ts";
import type { Dialect } from "./query-site.ts";
import { renderMarkdown } from "./report-markdown.ts";
import { readSources } from "./source-files.ts";

const USAGE = `orm-analyzer PATH --dialect postgres|mysql|mssql [--schema FILE] [--client NAME] [--bind NAME=VALUE] [--json] [--fail-on-findings]
Use - for TypeScript on stdin. Analyze trusted source offline. Exit 1 for invalid input, 2 for requested finding failures.`;

const DIALECTS: readonly string[] = ["postgres", "mysql", "mssql"] satisfies Dialect[];
const BOUND_IDENTIFIER = /^[\w.]+$/;

/** Exit codes: 0 for a completed analysis, even with findings or gaps; 1 for invalid input; 2 with `--fail-on-findings`. */
const EXIT_INVALID_INPUT = 1;
const EXIT_FINDINGS = 2;

function parseArguments() {
  return parseArgs({
    allowPositionals: true,
    options: {
      dialect: { type: "string" },
      schema: { type: "string" },
      bind: { type: "string", multiple: true },
      client: { type: "string", multiple: true },
      json: { type: "boolean" },
      "fail-on-findings": { type: "boolean" },
      version: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
}

function parseDialect(value?: string): Dialect {
  if (!value || !DIALECTS.includes(value)) throw Error("Choose --dialect postgres, mysql or mssql");
  return value as Dialect;
}

/** `--bind this.schema=store` gives a runtime expression a static value. Each name may be bound once. */
function parseBindings(pairs: readonly string[]) {
  const bindings = new Map<string, string>();
  for (const pair of pairs) {
    const [name, value, ...extra] = pair.split("=");
    if (!name || !value || extra.length || bindings.has(name) || !BOUND_IDENTIFIER.test(value))
      throw Error("Expected unique --bind NAME=IDENTIFIER");
    bindings.set(name, value);
  }
  return bindings;
}

function packageVersion() {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

function main() {
  const { positionals, values } = parseArguments();
  if (values.version) return console.log(packageVersion());
  if (values.help) return console.log(USAGE);

  const dialect = parseDialect(values.dialect);
  if (positionals.length !== 1) throw Error("Supply a directory, source file or -");
  const schema = values.schema ? JSON.parse(readFileSync(values.schema, "utf8")) : undefined;
  const bindings = parseBindings(values.bind ?? []);

  const report = analyze(readSources(positionals[0]), { dialect, schema, clients: values.client, bindings });
  console.log(values.json ? JSON.stringify(report, null, 2) : renderMarkdown(report));
  if (values["fail-on-findings"] && report.findings.length) process.exitCode = EXIT_FINDINGS;
}

try {
  main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = EXIT_INVALID_INPUT;
}
