import { type Finding, findingAt } from "./findings.ts";
import type { Dialect, QuerySite } from "./query-site.ts";

const MANY_JOINS = 4;

/**
 * Review rules that need only the query sites themselves, without a catalog. Repeated shapes are tracked across
 * every file of a run; write counts are tracked per function.
 */
export class QueryReview {
  private readonly dialect: Dialect;
  private readonly seenShapes = new Set<string>();
  private readonly writesByFunction = new Map<string, number>();

  constructor(dialect: Dialect) {
    this.dialect = dialect;
  }

  /** Findings appear in rule order, so reports stay stable between runs. */
  inspect(query: QuerySite): Finding[] {
    const findings: Finding[] = [];
    const flag = (rule: string, message: string) => findings.push(findingAt(query, query.table, rule, message));
    this.reviewReads(query, flag);
    this.reviewWrites(query, flag);
    this.reviewDialect(query, flag);
    this.reviewRepetition(query, flag);
    return findings;
  }

  private reviewReads(query: QuerySite, flag: Flag) {
    if (query.inLoop) flag("query-in-loop", "Check for N+1 round trips. Try fetching keys in one batch.");
    if (query.wildcard) flag("select-star", "Project only the columns consumed by the caller.");
    if (!query.bounded && !query.incomplete && query.operation === "select")
      flag("unbounded-read", "Confirm result cardinality and consider pagination or streaming.");
    if (query.joins.length >= MANY_JOINS) flag("many-joins", "Measure join cardinalities and inspect the plan.");
  }

  /** The second write in one function outside a recognized transaction is flagged once. */
  private reviewWrites(query: QuerySite, flag: Flag) {
    if (query.operation === "select") return;
    if (query.operation !== "insert" && !query.filtered)
      flag("unfiltered-write", "Confirm that all rows are in scope.");
    if (query.transaction || !query.scope) return;

    const functionKey = JSON.stringify([query.path, query.scope]);
    const count = (this.writesByFunction.get(functionKey) ?? 0) + 1;
    this.writesByFunction.set(functionKey, count);
    if (count === 2) flag("multi-write", "Check whether these writes must commit or roll back together.");
  }

  private reviewDialect(query: QuerySite, flag: Flag) {
    const uses = (method: string) => query.methods.includes(method);
    if (this.dialect === "mysql" && uses("returning"))
      flag("unsupported-returning", "Verify generated IDs using MySQL driver results.");
    if (this.dialect === "mssql" && uses("offset") && !uses("orderBy"))
      flag("unordered-offset", "Use a deterministic sort for SQL Server pagination.");
    if (query.distinct && this.dialect !== "postgres")
      flag("unsupported-distinct", "Review PostgreSQL-specific distinctOn usage.");
    if (this.dialect === "postgres" && query.distinct && query.order && query.distinct !== query.order)
      flag("distinct-order", "Check that ORDER BY starts with the DISTINCT ON expressions.");
  }

  /** The first site of a shape is not flagged; every later site with the same shape is. */
  private reviewRepetition(query: QuerySite, flag: Flag) {
    const shape = JSON.stringify([
      query.table,
      query.operation,
      query.columns,
      query.joins,
      query.projections,
      query.methods,
      query.writes,
    ]);
    if (this.seenShapes.has(shape)) flag("repeated-shape", "Compare similar query sites for redundant work.");
    this.seenShapes.add(shape);
  }
}

type Flag = (rule: string, message: string) => void;
