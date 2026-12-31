import type { AnalysisReport } from "./analyze.ts";
import type { SourceLocation } from "./findings.ts";

export function renderMarkdown(report: AnalysisReport) {
  const lines = [`# Knex 3 review (${report.dialect})`, "", renderCounts(report), ""];
  if (report.findings.length) lines.push("## Review candidates", "");
  for (const finding of report.findings)
    lines.push(`- **${finding.rule}** ${finding.table} at ${renderLocation(finding)} — ${finding.message}`);
  if (report.gaps.length) lines.push("", "## Coverage gaps", "");
  for (const gap of report.gaps) lines.push(`- ${renderLocation(gap)} — ${gap.reason}`);
  return lines.join("\n");
}

function renderCounts(report: AnalysisReport) {
  return [
    `${report.files} files`,
    `${report.queries.length} query sites`,
    `${report.findings.length} candidates`,
    `${report.gaps.length} coverage gaps`,
  ].join(" · ");
}

function renderLocation(location: SourceLocation) {
  return [location.path, location.line, location.column].join(":");
}
