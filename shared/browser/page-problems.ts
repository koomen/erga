// Normalizes page-reported runtime problems (page-runtime/inline/page-problems.ts) into document-relative
// `{ kind, path, line, message, page }` payloads for reporting to the document host from both editor and viewer tabs.

import type { PageProblem as RawProblem } from "../../contracts/page/messages";

export interface NormalizedPageProblem {
  kind: "script" | "resource";
  path: string;
  line: number;
  message: string;
  page: string;
}

function rootUrl(pagesUrl: string): URL {
  return typeof location != "undefined" ? new URL(pagesUrl, location.href) : new URL(pagesUrl);
}

/** Extracts a document-relative file path from a URL inside `pagesUrl` (document root), or "" if external. */
export function docRelativePath(rawUrl: string, base: string, pagesUrl: string): string {
  if (!rawUrl || /srcdoc/.test(rawUrl)) return "";
  try {
    const root = rootUrl(pagesUrl);
    const resolved = new URL(rawUrl, root.origin + base);
    if (resolved.origin != root.origin || !resolved.pathname.startsWith(root.pathname)) return "";
    return decodeURIComponent(resolved.pathname.slice(root.pathname.length)).replace(/^\/+/, "");
  } catch {
    return "";
  }
}

/** Extracts a 1-based line number from a JS stack trace referencing `rootOrigin + rootPath`. */
function lineFromStack(stack: string | undefined, pagesUrl: string): { path: string; line: number } | null {
  if (!stack) return null;
  let root: URL;
  try {
    root = rootUrl(pagesUrl);
  } catch {
    return null;
  }
  for (const m of stack.matchAll(/(https?:\/\/[^\s)]+?):(\d+)(?::\d+)?/g)) {
    try {
      const u = new URL(m[1]);
      if (u.origin == root.origin && u.pathname.startsWith(root.pathname)) {
        const path = decodeURIComponent(u.pathname.slice(root.pathname.length)).replace(/^\/+/, "");
        const line = Number(m[2]);
        if (path && Number.isFinite(line) && line > 0) return { path, line };
      }
    } catch {
      /* ignore malformed URL */
    }
  }
  return null;
}

/**
 * Normalizes a raw `erga-problem` event for reporting to DocumentObject; returns null for opaque cross-origin
 * errors, ResizeObserver notices, or errors originating in Erga's own scripts (`ownPrefix`).
 */
export function normalizePageProblem(
  raw: RawProblem,
  base: string,
  pagesUrl: string,
  pagePath: string,
  ownPrefix: string
): NormalizedPageProblem | null {
  if (raw.kind == "resource") {
    const what = raw.tag == "link" ? "stylesheet" : raw.tag == "script" ? "script" : raw.tag == "img" ? "image" : "file";
    const path = docRelativePath(raw.url, base, pagesUrl);
    return {
      kind: "resource",
      path,
      line: 0,
      message: `Failed to load ${what} "${path || raw.url}"`,
      page: pagePath,
    };
  }
  if (/^Script error\.?$/.test(raw.message) && !raw.file) return null;
  if (/^ResizeObserver loop/.test(raw.message)) return null;
  const firstFile = raw.file || raw.stack?.match(/(?:https?|file):\/\/[^\s)]+/)?.[0] || "";
  if (ownPrefix && firstFile.startsWith(ownPrefix)) return null;

  let path = docRelativePath(raw.file, base, pagesUrl);
  let line = raw.line || 0;
  if (!path || !line) {
    const fromStack = lineFromStack(raw.stack, pagesUrl);
    if (fromStack) {
      if (!path) path = fromStack.path;
      if (!line) line = fromStack.line;
    }
  }
  return {
    kind: "script",
    path: path || pagePath,
    line,
    message: raw.message,
    page: pagePath,
  };
}
