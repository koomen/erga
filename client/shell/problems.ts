// Problems with the page that the page itself reports (a script error, a file that didn't load: the page's problem
// watch, page-runtime/inline/page-problems.ts, tells the viewer each), in words: each is an alert (shared/browser/alerts.ts).

import type { PageProblem as RawProblem } from "../../contracts/page/messages";
import { fileKind, releaseFile } from "../../shared/browser/page-problems";
import { live } from "../live/client";

/**
 * One of Erga's release files didn't load, the page says (`raw`, in its folder `base`): Erga's problem, never the
 * page's (no alert, no agent to fix it). live.ts hears of the file on the tab's pages origin (`pagesOrigin`), whatever
 * folder the page names, and asks for it itself (pageMissed): the page's word alone never reloads the tab
 * (oracle-layout, 2026-12-11). True when it was one.
 */
export function ergaFileMissed(raw: RawProblem, base: string, pagesOrigin: string): boolean {
  const erga = raw.kind == "resource" ? releaseFile(raw.url, pagesOrigin, base) : null;
  if (erga) live((l) => l.pageMissed(`the page's editor file ${erga} didn't load`, erga));
  return !!erga;
}

/** Something wrong with the document that the user can see, and how the agent could fix it. */
export interface PageProblem {
  /** Identifies the problem across renders (the same error, the same missing file). */
  key: string;
  /** What is wrong, in a few words; then the facts. */
  title: string;
  detail: string;
  /** A prompt asking the agent to fix it. */
  fix: string;
}

/** What the page's frame says (contracts/page/messages.ts). */
export type { RawProblem };

/** Where the editor's own scripts are (this module and its chunks, in the app's /_erga/). */
const OWN = new URL(".", import.meta.url).href;

/**
 * An error thrown in the editor's own code (its file, or the first file in its stack, is one of the editor's): Erga's
 * bug, not the page's. The agent can't fix it; the page's console log keeps it for Erga's maintainers.
 */
export function isOwnError(raw: Extract<RawProblem, { kind: "script" }>): boolean {
  const file = raw.file || raw.stack?.match(/(?:https?|file):\/\/[^\s)]+/)?.[0] || "";
  return file.startsWith(OWN);
}

/**
 * A problem the page reported, in words, with a prompt for the agent to fix it: `origin` is the page's, `base` its
 * folder there, for the names of its files.
 */
export function describeProblem(raw: RawProblem, base: string, origin: string): PageProblem | null {
  const local = (u: string) => {
    try {
      const url = new URL(u, origin + base);
      return url.origin == origin && url.pathname.startsWith(base) ? decodeURIComponent(url.pathname.slice(base.length)) : u;
    } catch {
      return u;
    }
  };
  if (raw.kind == "resource") {
    // (One of Erga's release: Erga's to recover, Live.missed. Never the page's, and the agent can't fix it.)
    if (releaseFile(raw.url, origin, base)) return null;
    const what = fileKind(raw.tag, raw.url);
    const name = local(raw.url);
    return {
      key: `resource:${name}`,
      title: `The ${what} “${name}” didn't load`,
      detail: "The page may not look or work as it should.",
      fix: `The page refers to the ${what} “${name}”, but it fails to load in the browser. Find out why (a wrong path, a missing file) and fix it.`,
    };
  }
  // What the page's own script says of a file that it typesets: the page says it to the person itself, in an alert
  // of its own (templates/shared/typeset/problems.js). The document alone hears it here (main.ts).
  if (raw.kind == "source") return null;
  if (/^Script error\.?$/.test(raw.message) && !raw.file) return null; // cross-origin, nothing to go on
  // The browser's notice that a ResizeObserver's answer changed sizes again in the same frame (a page that lays itself
  // out to its width, as its window gets another size: the zoom, the agent's panel). It hears them on the next frame: no
  // fault of the page's script.
  if (/^ResizeObserver loop/.test(raw.message)) return null;
  if (isOwnError(raw)) return null;
  const where =
    raw.file && !/srcdoc/.test(raw.file)
      ? ` (${local(raw.file)}${raw.line ? `, line ${raw.line}` : ""})`
      : raw.line
        ? ` (the page's inline script, line ${raw.line})`
        : "";
  return {
    key: `script:${raw.message}`,
    title: "The page's script hit an error",
    detail: `${raw.message}${where}`,
    fix: `The page's script throws an error in the browser: “${raw.message}”${where}. Find the cause and fix it.`,
  };
}
