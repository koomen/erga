// What Erga's service worker (client/inline/offline-sw.ts, at /erga-sw.js on the app's origin and on a document's pages
// origin) and the pages that write into its copy agree on: the copy's name, and the address an answer is kept under.

/** The browser's copy (Cache Storage) of what the editor's pages loaded. */
export const OFFLINE_CACHE = "erga-offline-v1";
/** The worker's one address, on each origin. */
export const WORKER_PATH = "/erga-sw.js";
/** The pass-relay worker registration address on pages origins when the browser drops third-party frame cookies. */
export const PASS_WORKER_PATH = "/erga-sw.js?pass=1";
/** The Erga-only bootstrap page on a pages origin that arms the pass-relay service worker without exposing tokens to document JS. */
export const BOOT_PATH = "/erga-boot";
/** Same-origin probe on a pages origin checking whether the browser stored and sends its pass cookie (204 vs 401). */
export const COOKIE_CHECK_PATH = "/erga-cookie-check";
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
/** The header carrying a 1-hour pass token from the pages-origin pass-relay service worker (Sec-Fetch-Site: same-origin only). */
export const PASS_HEADER = "x-erga-pass";
/** The header that says when an answer went into the copy (ms): the worker forgets the old ones. */
export const KEPT_AT = "x-erga-kept";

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
