/** A position in a source file. Lines and columns are one-based. */
export type SourceLocation = { path: string; line: number; column: number };

/** A review candidate: something a person should look at, not a confirmed defect. */
export type Finding = SourceLocation & { rule: string; table: string; message: string };

/** A place where static reading stopped, so a clean report says nothing about that code. */
export type Gap = SourceLocation & { reason: string };

/** Copies only the location fields, so that no other properties of a query site leak into the report. */
export function findingAt(location: SourceLocation, table: string, rule: string, message: string): Finding {
  const { path, line, column } = location;
  return { path, line, column, table, rule, message };
}

export function gapAt(location: SourceLocation, reason: string): Gap {
  return { ...location, reason };
}
