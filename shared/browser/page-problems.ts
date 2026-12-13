// Normalizes page-reported runtime problems (page-runtime/inline/page-problems.ts) into document-relative
// `{ kind, path, line, message, page }` payloads for reporting to the document host from both editor and viewer tabs.

import type { PageProblem as RawProblem } from "../../contracts/page/messages";
import { ASSET_PREFIX, LIBRARIES, SHARED_PREFIX } from "../assets";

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
 * What a file that didn't load is, by its element and its name: a link is a stylesheet, or the script that it fetches
 * ahead (modulepreload), or an image (an icon).
 */
export function fileKind(tag: string, url: string): "stylesheet" | "script" | "image" | "file" {
  const named = (exts: string) => tag == "link" && new RegExp(`\\.(${exts})(?:[?#]|$)`, "i").test(url);
  if (tag == "script" || named("m?js")) return "script";
  if (tag == "img" || named("png|svg|ico|jpe?g|gif|webp|avif")) return "image";
  return tag == "link" ? "stylesheet" : "file";
}

/**
 * Whether a file that didn't load is one of Erga's release (the editor's files, named by their hash, and the libraries
 * that import them), on the page's origin (`at`: its address; the viewer relays them there): no page names one by
 * mistake. It fails as a release rolls out (the page asks one version, the file another) or after one (the release
 * before's files are gone), or the browser is offline and never kept it: the tab asks the server, and loads again
 * for another release, or on its own release once the file comes (Live.missed, client/live/live.ts). Never the page's
 * problem: the agent can't fix it. Its address, or null: resolved at the page's folder (`base`, the page's own word) on
 * the pages `origin` (the tab's own), and on that origin, whatever `base` says (oracle-layout, 2026-12-11: a base of
 * "0/" or ".evil.example/" after the origin named another server, which every reader's tab then asked, and reloaded for).
 */
export function releaseFile(url: string, origin: string, base: string): string | null {
  const at = URL.canParse(base, origin) ? new URL(base, origin) : null;
  const u = at && URL.canParse(url, at) ? new URL(url, at) : null;
  return u?.origin == new URL(origin).origin &&
    (u.pathname.startsWith(ASSET_PREFIX) || (u.pathname.startsWith(SHARED_PREFIX) && u.pathname.slice(SHARED_PREFIX.length) in LIBRARIES))
    ? u.href
    : null;
}

/**
 * Normalizes a raw `erga-problem` event for reporting to DocumentObject; returns null for opaque cross-origin
 * errors, ResizeObserver notices, errors originating in Erga's own scripts (`ownPrefix`), or a file of Erga's release.
 */
export function normalizePageProblem(
  raw: RawProblem,
  base: string,
  pagesUrl: string,
  pagePath: string,
  ownPrefix: string
): NormalizedPageProblem | null {
  if (raw.kind == "resource") {
    if (releaseFile(raw.url, rootUrl(pagesUrl).origin, base)) return null;
    const what = fileKind(raw.tag, raw.url);
    const path = docRelativePath(raw.url, base, pagesUrl);
    return {
      kind: "resource",
      path,
      line: 0,
      message: `Failed to load ${what} "${path || raw.url}"`,
      page: pagePath,
    };
  }
  // What the page says of a file that it typesets: that file's problem, when it is one of the document's. (The
  // document knows a file that didn't load, and every other problem as one at a file's line: "script".)
  if (raw.kind == "source") {
    const path = docRelativePath(raw.file, base, pagesUrl);
    return path ? { kind: "script", path, line: raw.line, message: raw.message, page: pagePath } : null;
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
