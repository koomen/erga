// What Erga's service worker (client/inline/offline-sw.ts, at /erga-sw.js on the app's origin and on a document's pages
// origin) and the pages that write into its copy agree on: the copy's name, and the address an answer is kept under.

/** The browser's copy (Cache Storage) of what the editor's pages loaded. */
export const OFFLINE_CACHE = "erga-offline-v1";
/** Per-person, version-keyed document subresource cache on the app origin (unlocked only by a live page answer's ver). */
export const DOC_FILES_CACHE = "erga-doc-files-v1";
/** The pages origin's public loader cache (one credential-free HTML page for offline reloads). */
export const LOADER_CACHE = "erga-pf-loader-v1";
/** The worker's one address, on each origin. */
export const WORKER_PATH = "/erga-sw.js";
/** The page on a pages origin that deletes its offline copies, for sign-out (client/inline/offline-clear.ts). */
export const CLEAR_PATH = "/erga-clear";
/** The IndexedDB database of the replicas this origin keeps (page-runtime/room/kept.ts). */
export const KEPT_DB = "erga-replicas";
/** The "signed out" mark (an empty IndexedDB database): while it is there, nothing more goes into this origin's copies. */
export const SIGNED_OUT = "erga-signed-out";
/** Where the app's origin lists the pages origins that keep copies (localStorage): sign-out clears each. */
export const ORIGINS_KEY = "erga:offline-origins";

/** The header that asks a pages origin for a file as a page (with Erga's head), as a frame gets it: the editor's own fetch. */
export const PAGE_HEADER = "x-erga-page";
/** The header on app-origin `/d/<id>/files/*` parent-fetch requests (distinct from direct raw fetches). */
export const PF_HEADER = "x-erga-parent-fetch";
/** The header carrying the document's live version digest on parent-fetch page and subresource reads. */
export const VER_HEADER = "x-erga-ver";
/** The header that says when an answer went into the copy (ms): the worker forgets the old ones. */
export const KEPT_AT = "x-erga-kept";

/** App-origin Cache Storage key prefix for one document's versioned subresources (`DOC_FILES_CACHE`). */
export const docFileCachePrefix = (origin: string, docId: string) => `${origin}/__erga_doc_cache/${encodeURIComponent(docId)}/`;

/** App-origin Cache Storage key for one signed-in person's versioned copy of a document file (`DOC_FILES_CACHE`). */
export const docFileCacheKey = (origin: string, person: string, docId: string, ver: string, rel: string) =>
  `${docFileCachePrefix(origin, docId)}${encodeURIComponent(person)}/${encodeURIComponent(ver)}/${rel}`;

/**
 * The address a page (a navigation) is kept under: without the viewer's own marks in its query (?erga-edit, erga-keep) or
 * its hash, and with a mark of its own, so a script's fetch of the same file (the file as it is) is kept apart.
 */
export function keptAddress(url: string): string {
  const u = new URL(url);
  u.hash = "";
  for (const k of [...u.searchParams.keys()]) if (k.startsWith("erga-")) u.searchParams.delete(k);
  u.searchParams.set("erga-page", "");
  return u.href;
}

/**
 * The same page's other address, of a kept address (keptAddress): with ?edit where it has none, without it where it has.
 * The pencil changes a tab's address, never its page (client/viewer/edit-boot.ts): a tab opened in the viewer and
 * loaded again in the editor has the viewer's copy only. That copy is the page too: at ?edit it opens its editor.
 */
export function pencilAddress(kept: string): string {
  const u = new URL(kept);
  const had = u.searchParams.has("edit");
  for (const k of ["edit", "erga-page"]) u.searchParams.delete(k);
  if (!had) u.searchParams.set("edit", "");
  u.searchParams.set("erga-page", "");
  return u.href;
}

/** Vary header for pages-origin loader & direct-file responses (nav vs subresource vs rogue SW). */
export const PAGES_VARY = "Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker";

/** Builds the strict SHA-256 CSP for the public parent-fetch loader page. */
export const parentFetchLoaderCsp = (scriptSha256Base64: string, frameAncestors: string) =>
  `default-src 'none'; script-src 'sha256-${scriptSha256Base64}'; style-src 'unsafe-inline'; worker-src 'self'; frame-ancestors ${frameAncestors}`;

/** Wraps the inline parent-fetch loader script in its minimal public HTML shell (shared by Worker and AWS GatePages). */
export const parentFetchLoaderHtml = (script: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Erga</title>` +
  `<style>body{max-width:440px;margin:0 auto;padding:96px 24px;font:15px/1.5 system-ui;color-scheme:light dark}h1{margin:0 0 8px;font:600 18px/1.3 system-ui}</style>` +
  `<script>${script}</script>`;

/** Whether a document-relative file path contains traversal segments, backslashes, or control characters (raw or percent-decoded). */
export function badRel(rel: string): boolean {
  if (!rel) return false;
  if (/[\\\x00-\x1f\x7f]/.test(rel)) return true;
  const check = (s: string) => s.split("/").some((seg) => seg == ".." || seg == ".");
  if (check(rel)) return true;
  try {
    const dec = decodeURIComponent(rel);
    return /[\\\x00-\x1f\x7f]/.test(dec) || check(dec);
  } catch {
    return true;
  }
}
