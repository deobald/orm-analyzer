import { Catalog, type Schema } from "./catalog.ts";
import { type Finding, findingAt, type Gap } from "./findings.ts";
import { QueryReview } from "./query-review.ts";
import type { Dialect, MigrationStep, QuerySite, Source } from "./query-site.ts";
import { readSourceFile } from "./reader/source-reader.ts";

export type AnalysisOptions = {
  dialect: Dialect;
  /** Extra names to recognize as Knex clients, besides `db`, `knex` and `trx`. */
  clients?: string[];
  /** Values for identifiers only known at runtime, e.g. `this.schema` → `store`. */
  bindings?: ReadonlyMap<string, string>;
  schema?: Schema;
};

/** The published JSON report. Consumers such as repo-evidence read schema version 1. */
export type AnalysisReport = {
  schemaVersion: 1;
  dialect: Dialect;
  files: number;
  queries: QuerySite[];
  gaps: Gap[];
  findings: Finding[];
};

/** Analyzes source files offline. Catalog findings appear first, then each file's findings in source order. */
export function analyze(files: Source[], options: AnalysisOptions): AnalysisReport {
  const review = new QueryReview(options.dialect);
  const catalog = options.schema ? new Catalog(options.schema) : undefined;
  const findings: Finding[] = catalog ? catalog.redundantIndexes() : [];
  const queries: QuerySite[] = [];
  const gaps: Gap[] = [];

  for (const file of files) {
    const analysis = readSourceFile(file, options);
    gaps.push(...analysis.gaps);
    findings.push(...analysis.migrations.map(destructiveMigration));
    for (const query of analysis.queries) {
      queries.push(query);
      findings.push(...review.inspect(query));
      if (catalog && !query.dynamicSchema) findings.push(...catalog.reviewQuery(query));
    }
  }
  return { schemaVersion: 1, dialect: options.dialect, files: files.length, queries, gaps, findings };
}

function destructiveMigration(step: MigrationStep) {
  return findingAt(
    step,
    step.table,
    "destructive-migration",
    "Check deployed readers, rollback and data preservation.",
  );
}
