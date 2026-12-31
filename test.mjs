import assert from "node:assert/strict";
import test from "node:test";
import knex from "knex";
import { analyze } from "./src/analyze.ts";

const audit = (source, options = {}) => analyze([{ path: "example.ts", source }], { dialect: "postgres", ...options });
const rules = (report) => report.findings.map((f) => f.rule);
for (const [dialect, client] of [
  ["postgres", "pg"],
  ["mysql", "mysql2"],
  ["mssql", "mssql"],
]) {
  test(`matches Knex 3 compiled shape for ${dialect}`, () => {
    const sql = knex({ client })("products").select("sku").where("category", 42).orderBy("sku").limit(5).toSQL();
    const result = audit("db('products').select('sku').where('category',42).orderBy('sku').limit(5)", { dialect });
    assert.match(sql.sql, /products/);
    assert.deepEqual(result.queries[0].columns, ["category", "sku"]);
    assert.deepEqual(rules(result), []);
  });
}

test("reads typed class table names and loop context", () => {
  const result = audit(
    "class Store {readonly table='items'; async all(ids:number[]){for(const id of ids) await this.db<Row>(this.table).where({id}).first()}}",
  );
  assert.equal(result.queries[0].table, "items");
  assert.ok(rules(result).includes("query-in-loop"));
});

test("ignores comments and unrelated methods", () => {
  assert.equal(audit("// db('items')\n other.select('*').where('x',1)").queries.length, 0);
});

test("tracks alias, redundant projections and repeated shapes without retaining literals", () => {
  const result = audit(
    "const sql = require('knex')({client:'pg'}); await sql('items as i').where('i.name','secret').select('*'); await sql('items').where('name','private').select('*')",
  );
  assert.ok(rules(result).includes("repeated-shape"));
  assert.ok(rules(result).includes("unbounded-read"));
  assert.ok(rules(result).includes("select-star"));
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
});

test("reports opaque and dynamic queries as gaps", () => {
  assert.equal(audit("db.raw('select 1');db(tableName).first()").gaps.length, 2);
});
const schema = {
  tables: {
    items: {
      columns: ["id", "sku", "region"],
      indexes: [
        { name: "sku_key", columns: ["sku", "region"] },
        { name: "short", columns: ["sku"] },
      ],
    },
  },
};

test("leftmost index coverage and missing indexes", () => {
  const report = audit("db('items').where('region',1).first();db('items').where('sku',2).first()", { schema });
  assert.equal(rules(report).filter((r) => r === "missing-index").length, 1);
  assert.ok(rules(report).includes("redundant-index"));
});

test("reports drift for named columns and unknown tables", () => {
  const report = audit("db('items').where('old',1);db('absent').first()", { schema });
  assert.ok(rules(report).includes("unknown-column"));
  assert.ok(rules(report).includes("unknown-table"));
});

test("checks transaction boundaries and unconstrained writes", () => {
  const report = audit("async function save(){await db('items').update({a:1});await db('items').insert({a:2})}");
  assert.ok(rules(report).includes("multi-write"));
  assert.ok(rules(report).includes("unfiltered-write"));
});

test("transaction callbacks cover both writes", () => {
  const report = audit(
    "db.transaction(async tx=>{await tx('items').insert({id:1});await tx('items').where({id:2}).del()})",
  );
  assert.equal(report.queries.length, 2);
  assert.deepEqual(rules(report), []);
});

test("finds a join-heavy query and the joined lookup key", () => {
  const report = audit(
    "db('orders').join('items as i','orders.id','i.region').leftJoin('a','a.id','i.id').join('b','b.id','a.id').join('c','c.id','b.id').first()",
    { schema },
  );
  assert.ok(rules(report).includes("many-joins"));
  assert.ok(report.findings.some((f) => f.table === "items" && f.rule === "missing-index"));
});

test("detects potentially destructive migration steps", () => {
  assert.ok(
    rules(audit("export function up(db){return db.schema.alterTable('items', t=>t.dropColumn('sku'))}")).includes(
      "destructive-migration",
    ),
  );
});

test("dialect-specific checks", () => {
  assert.ok(
    rules(audit("db('items').insert({id:1}).returning('id')", { dialect: "mysql" })).includes("unsupported-returning"),
  );
  assert.ok(rules(audit("db('items').offset(10).limit(4)", { dialect: "mssql" })).includes("unordered-offset"));
  assert.ok(rules(audit("db('items').distinctOn('sku').orderBy('other')")).includes("distinct-order"));
});

test("avoids declaring absent indexes without catalog evidence", () => {
  assert.ok(!rules(audit("db('items').where({id:1})")).includes("missing-index"));
});

test("schema qualified names and partially constructed builders", () => {
  const report = audit("const q=db.withSchema('public').from('items'); await q.where({id:1}).first()");
  assert.ok(report.gaps.length > 0 || report.queries[0].bounded);
});

import { spawnSync } from "node:child_process";

function cli(args, input = "db('products').select('*')") {
  return spawnSync(process.execPath, ["src/cli.ts", ...args], { input, encoding: "utf8" });
}

test("CLI accepts stdin and routes advisory results to JSON", () => {
  const result = cli(["--dialect", "mysql", "--json", "--fail-on-findings", "-"]);
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).queries[0].table, "products");
});

test("rejects unsupported engines", () => {
  assert.match(cli(["--dialect", "sqlite", "-"]).stderr, /dialect/);
});

test("syntax failures produce visible gaps", () => {
  const result = cli(["--dialect", "postgres", "-"], "const x = (");
  assert.match(result.stdout, /Syntax error/);
});

test("resolves class-local builders without counting their declarations", () => {
  const result = audit(
    "class Store{q(){return this.db('items')} find(){return this.q().where({id:1}).first()}} class Other{q(){return this.db('stock')} save(){return this.q().insert({id:1})}}",
  );
  assert.deepEqual(
    result.queries.map((q) => [q.table, q.operation]),
    [
      ["items", "select"],
      ["stock", "insert"],
    ],
  );
  assert.deepEqual(result.findings, []);
});

test("resolves local builder chains and flags raw fragments", () => {
  const result = audit("const q=db('items');await q.whereRaw('active').first()");
  assert.ok(result.gaps.some((g) => g.reason.includes("Raw")));
  assert.equal(result.queries[0].bounded, true);
});

test("rejects invalid catalog data", () => {
  assert.throws(
    () => audit("", { schema: { tables: { items: { columns: ["a"], indexes: [{ columns: [], name: "empty" }] } } } }),
    /catalog/,
  );
});

test("avoids crossing files with the same field name", () => {
  assert.equal(audit("class Store { read(){return this.db(this.missing).first()} }").gaps.length, 1);
});

test("detects missing composite coverage", () => {
  const report = audit("db('items').where({sku:'x',id:2}).first()", { schema });
  assert.ok(rules(report).includes("partial-index-coverage"));
});

test("supports SQL Server quoted table names", () => {
  const report = audit("db('[dbo].[Orders]').where('[Id]',1).first()", { dialect: "mssql" });
  assert.equal(report.queries[0].table, "dbo.Orders");
});

test("keeps raw predicates out of output", () => {
  const report = audit("db('orders').whereRaw('id = 1234').first()");
  assert.doesNotMatch(JSON.stringify(report), /1234/);
});

test("finds the enclosing transaction across named callbacks", () => {
  const result = audit("db.transaction(async tx=>{await tx('items').update({x:1});await tx('items').insert({x:2})})");
  assert.ok(!rules(result).includes("multi-write"));
});

test("qualifies tables with the schema and checks update keys", () => {
  const report = audit("db.withSchema('shop').table('items').update({retired:true}).where('id',1)", {
    schema: { tables: { "shop.items": schema.tables.items } },
  });
  assert.ok(rules(report).includes("unknown-column"));
});

test("keeps unrecognized builder names out of results", () => {
  assert.equal(audit("const rows = client('items').select('*')").queries.length, 0);
});

test("unbound writes inside transaction callback still need review", () => {
  const result = audit("db.transaction(async tx=>{await db('items').insert({a:1});await db('items').insert({a:2})})");
  assert.ok(rules(result).includes("multi-write"));
});

test("unresolved standalone builders remain visible", () => {
  const result = audit("const query=db('items'); return query");
  assert.equal(result.gaps.length, 1);
});

test("explicit projected columns are checked without assuming an index", () => {
  const result = audit("db('items').select('old as name').first()", { schema });
  assert.ok(rules(result).includes("unknown-column"));
  assert.ok(!rules(result).includes("missing-index"));
});

test("same table with different bounds and predicates is not a repeated read", () => {
  const result = audit("db('items').first();db('items').limit(3)");
  assert.ok(!rules(result).includes("repeated-shape"));
});

test("binds runtime schema names from explicit input", () => {
  const result = cli(
    ["--dialect", "mysql", "--bind", "this.schema=store", "--json", "-"],
    "db('items').withSchema(this.schema).first()",
  );
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).queries[0].table, "store.items");
});

test("avoids catalog claims when a schema is unknown", () => {
  const report = audit("db('items').withSchema(this.tenant).where({invalid:1}).first()", { schema });
  assert.ok(!rules(report).includes("unknown-column"));
});

test("resolves static string templates in table names", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the analyzer reads this literal as source code.
  const result = audit("const name='stock'; db(`dbo.${name} as s`).first()");
  assert.equal(result.queries[0].table, "dbo.stock");
});

import { Catalog } from "./src/catalog.ts";
import { QueryReview } from "./src/query-review.ts";
import { TableReference } from "./src/reader/query-shape.ts";

test("a quoted table recognizes its alias in projections and its full name in predicates", () => {
  const table = TableReference.main('"orders" o');
  assert.equal(table.name, "orders");
  assert.ok(table.includesProjection("o.id"));
  assert.ok(table.includesPredicate("orders.id"));
  assert.ok(!table.includesProjection("other.id"));
});

test("unique indexes are never reported as redundant", () => {
  const catalog = new Catalog({
    tables: {
      items: {
        columns: ["sku"],
        indexes: [
          { name: "sku_unique", columns: ["sku"], unique: true },
          { name: "sku_region", columns: ["sku", "region"] },
        ],
      },
    },
  });
  assert.deepEqual(catalog.redundantIndexes(), []);
});

test("partial indexes do not cover general lookups", () => {
  const catalog = new Catalog({
    tables: { items: { columns: ["sku"], indexes: [{ name: "live", columns: ["sku"], partial: true }] } },
  });
  const [query] = audit("db('items').where('sku',1).first()").queries;
  assert.deepEqual(
    catalog.reviewQuery(query).map((f) => f.rule),
    ["missing-index"],
  );
});

test("only the second write of a function is flagged as a multi-write", () => {
  const { queries } = audit(
    "async function f(){await db('a').insert({x:1});await db('b').insert({x:1});await db('c').insert({x:1})}",
  );
  const review = new QueryReview("postgres");
  const flagged = queries.map((query) => review.inspect(query).some((f) => f.rule === "multi-write"));
  assert.deepEqual(flagged, [false, true, false]);
});

test("aliased joins keep foreign lookup columns separate from the main table", () => {
  const [query] = audit(
    "db('items as i').join('orders as o', 'o.id', 'i.order').select('i.sku', 'o.id').where('i.id', 1)",
  ).queries;
  assert.deepEqual(query.projections, ["sku"]);
  assert.deepEqual(query.columns, ["id"]);
  assert.deepEqual(query.lookups, [{ table: "orders", column: "id" }]);
});

test("coverage gaps follow the query reading order without exposing raw predicates", () => {
  const report = audit("const q = db('items').withSchema(schema).whereRaw('private').join(other, 'a', 'b')");
  assert.deepEqual(
    report.gaps.map((gap) => gap.reason),
    ["Dynamic schema", "Raw expression", "Dynamic join", "Stored builder may be extended elsewhere"],
  );
  assert.equal(report.queries[0].filtered, true);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});
