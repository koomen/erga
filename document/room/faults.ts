// What an agent's edit broke in a page's code (.js, .mjs, .html, .htm, .css), said in its tool's answer.
// HTML structural faults (unclosed elements, loose text beside blocks) are diffed against `before` so legacy
// files aren't blamed on unrelated edits; syntax errors in JS, CSS, and inline <script>/<style> are always reported.
// Pure.

import { checkFile, htmlCodeAndTagProblems, htmlStructureFaults, isCheckablePath, type SyntaxProblem } from "../../shared/syntax-check.ts";

/** How many faults an answer lists. */
const MOST = 5;

function diffByKey(before: readonly SyntaxProblem[], after: readonly SyntaxProblem[]): SyntaxProblem[] {
  const had = new Map<string, number>();
  for (const f of before) if (f.key) had.set(f.key, (had.get(f.key) ?? 0) + 1);
  return after.filter((f) => {
    if (!f.key) return true;
    const n = had.get(f.key) ?? 0;
    if (n) {
      had.set(f.key, n - 1);
      return false;
    }
    return true;
  });
}

/** What a change to a file broke, as lines for the tool's answer after its first; "" if nothing or not a code file. */
export function broke(path: string, before: string, after: string): string {
  if (!isCheckablePath(path)) return "";
  const isHtml = /\.html?$/i.test(path);
  const made = isHtml
    ? [
        ...diffByKey(htmlStructureFaults(before), htmlStructureFaults(after)),
        ...diffByKey(htmlCodeAndTagProblems(before), htmlCodeAndTagProblems(after)),
      ].sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0))
    : checkFile(path, after);
  if (!made.length) return "";
  const one = made.length == 1;
  const where = isHtml ? "its HTML" : path;
  return [
    `${made.length} problem${one ? "" : "s"} in ${where}:`,
    ...made.slice(0, MOST).map((f) => ` line ${f.line}: ${f.message}`),
    ...(made.length > MOST ? [` and ${made.length - MOST} more`] : []),
    `Fix ${one ? "it" : "them"} now, or restore the last version.`,
  ].join("\n");
}
