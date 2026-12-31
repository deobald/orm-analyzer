import { Catalog } from "./catalog.ts";
import type { Dialect, Finding, Gap, Options, Query, Source } from "./model.ts";
import { issue } from "./model.ts";
import { SourceReader } from "./reader.ts";

type Flag = (rule: string, message: string) => void;

class Review {
  readonly findings: Finding[] = [];
  private readonly seen = new Set<string>();
  private readonly writes = new Map<string, number>();
  private readonly dialect: Dialect;

  constructor(dialect: Dialect) {
    this.dialect = dialect;
  }

  inspect(query: Query) {
    const flag = (rule: string, message: string) => this.findings.push(issue(query, query.table, rule, message));
    if (query.inLoop) flag("query-in-loop", "Check for N+1 round trips. Try fetching keys in one batch.");
    if (query.wildcard) flag("select-star", "Project only the columns consumed by the caller.");
    if (!query.bounded && !query.incomplete && query.operation === "select")
      flag("unbounded-read", "Confirm result cardinality and consider pagination or streaming.");
    if (query.joins.length >= 4) flag("many-joins", "Measure join cardinalities and inspect the plan.");
    this.reviewWrites(query, flag);
    this.reviewDialect(query, flag);
    this.reviewRepetition(query, flag);
  }

  private reviewWrites(query: Query, flag: Flag) {
    if (query.operation === "select") return;
    if (query.operation !== "insert" && !query.filtered)
      flag("unfiltered-write", "Confirm that all rows are in scope.");
    if (query.transaction || !query.scope) return;

    const key = JSON.stringify([query.path, query.scope]);
    const count = (this.writes.get(key) ?? 0) + 1;
    this.writes.set(key, count);
    if (count === 2) flag("multi-write", "Check whether these writes must commit or roll back together.");
  }

  private reviewDialect(query: Query, flag: Flag) {
    if (this.dialect === "mysql" && query.methods.includes("returning"))
      flag("unsupported-returning", "Verify generated IDs using MySQL driver results.");
    if (this.dialect === "mssql" && query.methods.includes("offset") && !query.methods.includes("orderBy"))
      flag("unordered-offset", "Use a deterministic sort for SQL Server pagination.");
    if (query.distinct && this.dialect !== "postgres")
      flag("unsupported-distinct", "Review PostgreSQL-specific distinctOn usage.");
    if (this.dialect === "postgres" && query.distinct && query.order && query.distinct !== query.order)
      flag("distinct-order", "Check that ORDER BY starts with the DISTINCT ON expressions.");
  }

  private reviewRepetition(query: Query, flag: Flag) {
    const shape = JSON.stringify([
      query.table,
      query.operation,
      query.columns,
      query.joins,
      query.projections,
      query.methods,
      query.writes,
    ]);
    if (this.seen.has(shape)) flag("repeated-shape", "Compare similar query sites for redundant work.");
    this.seen.add(shape);
  }
}

export function analyze(files: Source[], options: Options) {
  const queries: Query[] = [],
    gaps: Gap[] = [];
  const review = new Review(options.dialect);
  const catalog = options.schema ? new Catalog(options.schema) : undefined;
  if (catalog) review.findings.push(...catalog.overlaps());
  for (const file of files) {
    const reader = new SourceReader(options);
    reader.read(file);
    gaps.push(...reader.gaps);
    for (const m of reader.migrations)
      review.findings.push(
        issue(m, m.table, "destructive-migration", "Check deployed readers, rollback and data preservation."),
      );
    for (const query of reader.queries) {
      queries.push(query);
      review.inspect(query);
      if (catalog && !query.dynamicSchema) review.findings.push(...catalog.review(query));
    }
  }
  return { schemaVersion: 1, dialect: options.dialect, files: files.length, queries, gaps, findings: review.findings };
}
