#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { analyze } from "./analyze.ts";
import type { Source } from "./model.ts";

const ignored = new Set(["node_modules", "dist", "build", "coverage", "vendor", ".git", ".next"]);

function sources(root: string): Source[] {
  if (root === "-") return [{ path: "stdin.ts", source: readFileSync(0, "utf8") }];
  if (statSync(root).isFile()) return [{ path: root, source: readFileSync(root, "utf8") }];
  const files: Source[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name)) visit(path);
      if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(path) && !path.endsWith(".d.ts"))
        files.push({ path: relative(root, path), source: readFileSync(path, "utf8") });
    }
  }

  visit(root);
  if (!files.length) throw Error(`No JavaScript or TypeScript files in ${root}`);
  return files;
}

function markdown(result: ReturnType<typeof analyze>) {
  const lines = [
    `# Knex 3 review (${result.dialect})`,
    "",
    result.files +
      " files · " +
      result.queries.length +
      " query sites · " +
      result.findings.length +
      " candidates · " +
      result.gaps.length +
      " coverage gaps",
    "",
  ];
  const location = (item: { path: string; line: number; column: number }) =>
    [item.path, item.line, item.column].join(":");
  if (result.findings.length) lines.push("## Review candidates", "");
  for (const item of result.findings)
    lines.push(`- **${item.rule}** ${item.table} at ${location(item)} — ${item.message}`);
  if (result.gaps.length) lines.push("", "## Coverage gaps", "");
  for (const gap of result.gaps) lines.push(`- ${location(gap)} — ${gap.reason}`);
  return lines.join("\n");
}

function main() {
  const { positionals, values } = parseArgs({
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
  if (values.version)
    return console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  if (values.help)
    return console.log(
      "orm-analyzer PATH --dialect postgres|mysql|mssql [--schema FILE] [--client NAME] [--bind NAME=VALUE] [--json] [--fail-on-findings]\nUse - for TypeScript on stdin. Analyze trusted source offline. Exit 1 for invalid input, 2 for requested finding failures.",
    );
  const dialect = values.dialect;
  if (dialect !== "mysql" && dialect !== "postgres" && dialect !== "mssql")
    throw Error("Choose --dialect postgres, mysql or mssql");
  if (positionals.length !== 1) throw Error("Supply a directory, source file or -");
  const schema = values.schema ? JSON.parse(readFileSync(values.schema, "utf8")) : undefined;
  const bindings = new Map<string, string>();
  for (const pair of values.bind ?? []) {
    const [name, value, ...extra] = pair.split("=");
    if (!name || !value || extra.length || bindings.has(name) || !/^[\w.]+$/.test(value))
      throw Error("Expected unique --bind NAME=IDENTIFIER");
    bindings.set(name, value);
  }
  const report = analyze(sources(positionals[0]), { dialect, schema, clients: values.client, bindings });
  console.log(values.json ? JSON.stringify(report, null, 2) : markdown(report));
  if (values["fail-on-findings"] && report.findings.length) process.exitCode = 2;
}
try {
  main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
