# orm-analyzer

Review Knex 3 queries in JavaScript and TypeScript without running the application or connecting to a database. Supports PostgreSQL, MySQL and SQL Server. Requires Node 24 or later.

```sh
npm install -g orm-analyzer
orm-analyzer src --dialect postgres
orm-analyzer src --dialect mysql --schema catalog.json --json > review.json
orm-analyzer repositories --dialect mssql --client warehouse
echo "db('items').where({sku: code}).select('*')" | orm-analyzer - --dialect postgres
```

The last example reports an explicit wildcard and a potentially unbounded read. Check whether the caller uses all columns and whether the SKU is unique. The source location leads to the query. The JSON report includes query shapes, findings and coverage gaps. Treat findings as review candidates. Measure representative execution plans and write costs before changing indexes.

## Command reference

- Pass a file, a directory, or `-` for TypeScript on stdin. Directory scans skip symlinks, .git, node_modules, build, dist, coverage, vendor, .next and .d.ts files. Point at a specific subtree to separate production, test and migration scopes.
- Choose `--dialect postgres`, `mysql` or `mssql` per run. Use separate runs for different connections. Repeat `--client NAME` to recognize additional client names. Defaults include db, knex and trx. The reader also recognizes common Knex factory imports, typed fields, transaction callbacks and simple class-local builder methods.
- Use `--bind this.schema=store` for a known runtime identifier. Bindings apply across the scan, so narrow the input directory when one expression has different meanings. Static string values take precedence. Unknown schema names suppress catalog checks for that query.
- Markdown goes to stdout by default. `--json` emits schema version 1 with file count, dialect, query sites, findings and gaps. Locations have one-based lines and columns. Store the analysis version alongside a baseline. Review output before sharing, since it includes paths, identifiers and schema names.
- Exit 0 indicates a completed analysis, including advisory findings or gaps. Invalid arguments and unreadable inputs exit 1. `--fail-on-findings` exits 2 when candidates are present. Check gaps separately in automation. Use `--help` and `--version` for usage and release details.

## Optional catalog

Supply a reviewed snapshot from the appropriate environment. Include primary and unique keys as indexes in column order. Match the table spelling used by the source, including literal schema qualifiers.

```json
{
  "tables": {
    "items": {
      "columns": ["id", "sku", "region"],
      "indexes": [
        {"name": "items_pk", "columns": ["id"], "unique": true},
        {"name": "items_lookup", "columns": ["region", "sku"]}
      ]
    }
  }
}
```

With this catalog a lookup by SKU alone has no matching leading key. A lookup by region and SKU has a candidate index. The catalog review checks column references, join keys, partial composite coverage and overlapping prefixes. Mark filtered indexes with `partial: true` to exclude them from general coverage. Unique indexes are protected from redundant-index suggestions. Validate ordering, predicates, collation, included columns, data distribution and constraints independently. Omit the catalog to skip these checks.

## Reading the findings

| Area | What to inspect |
| --- | --- |
| Reads | Explicit wildcards, missing row bounds, four or more joins, similar shapes and possible N+1 queries inside loops or collection callbacks |
| Writes | Updates and deletes without visible filters, multiple writes in a function without recognized transaction binding, destructive schema operations including down migrations |
| PostgreSQL | First DISTINCT ON and ORDER BY expressions |
| MySQL | Use of returning for generated values |
| SQL Server | Offsets without an explicit order |

The TypeScript syntax tree provides local evidence. A query site can be a builder definition. A repeated shape can serve different requests. Aliases, dynamic names, conditional composition, helpers in other files and raw SQL limit coverage. The reader flags recognized opaque expressions and syntax errors. Unrecognized clients and indirect calls can escape detection. A clean report alone cannot establish correctness or performance.

## Development

Run `mise install` for Node 24, then `npm ci`, `npm run check`, and `npm run build`. Use `node src/cli.ts --help` during development. Tests compile representative statements with Knex 3 for all three dialects offline. TypeScript is the sole runtime dependency. Use `npm run lint` for diagnostics and `npm run format` to format source and tests. The prepack check verifies formatting, imports, lint, types, and tests.

[Publishing to npm](PUBLISHING.md)
