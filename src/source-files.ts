import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Source } from "./query-site.ts";

/** Dependencies, build output and version control are never production query code. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build", "coverage", "vendor", ".git", ".next"]);
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const STDIN = "-";

/**
 * Reads a file, every script below a directory, or TypeScript from standard input when the path is `-`.
 * Directory entries are visited in code-point order so reports are stable across platforms. Symlinks are skipped.
 */
export function readSources(path: string): Source[] {
  if (path === STDIN) return [{ path: "stdin.ts", source: readFileSync(0, "utf8") }];
  if (statSync(path).isFile()) return [{ path, source: readFileSync(path, "utf8") }];
  const sources = scriptPathsBelow(path).map((file) => ({
    path: relative(path, file),
    source: readFileSync(file, "utf8"),
  }));
  if (!sources.length) throw Error(`No JavaScript or TypeScript files in ${path}`);
  return sources;
}

function scriptPathsBelow(directory: string): string[] {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name));
  return entries.flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : scriptPathsBelow(path);
    return entry.isFile() && isScript(path) ? [path] : [];
  });
}

function isScript(path: string) {
  return SCRIPT_FILE.test(path) && !path.endsWith(".d.ts");
}

function compareCodePoints(a: string, b: string) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
